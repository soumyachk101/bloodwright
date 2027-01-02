import { connect } from 'node:net';
import { lazy } from './runner-lazy.js';

const loopback = ['localhost', '127.0.0.1', '::1', '[::]', '[::1]', '<loopback>', '<-loopback>'];
const defaultPorts = { 'http:': 80, 'https:': 443, 'socks4:': 1080, 'socks5:': 1080 };

function proxyUrl(proxy) {
  if (typeof proxy?.server !== 'string' || !proxy.server.trim()) throw new TypeError('proxy.server: expected a non-empty string');
  const server = proxy.server.trim();
  let url;
  try { url = new URL(server); } catch { /* A bare host and port. */ }
  if (!url?.host) url = new URL('http://' + server);
  if (url.protocol === 'socks4:' && (proxy.username || proxy.password)) throw new Error('Socks4 proxy protocol does not support authentication');
  if (url.protocol === 'socks5:' && (proxy.username || proxy.password)) throw new Error('Browser does not support socks5 proxy authentication');
  return url;
}

/** Target.createBrowserContext parameters. Loopback goes through the proxy unless `bypass` names it, as in Playwright. */
export function contextProxyParams(proxy) {
  if (!proxy) return {};
  const url = proxyUrl(proxy);
  const hosts = (proxy.bypass ?? '').split(',').map(host => host.trim()).filter(Boolean);
  if (!hosts.some(host => loopback.includes(host))) hosts.unshift('<-loopback>');
  return { proxyServer: url.protocol + '//' + url.host, proxyBypassList: hosts.join(',') };
}

function bypasses(url, bypass = '') {
  return bypass.split(',').map(host => host.trim()).filter(Boolean)
    .some(host => ('.' + url.hostname).endsWith(host.startsWith('.') ? host : '.' + host));
}

export function readBytes(socket, count) {
  return new Promise((resolve, reject) => {
    const done = (error, data) => {
      socket.off('readable', read);
      socket.off('error', done);
      socket.off('end', ended);
      if (error) reject(error); else resolve(data);
    };
    const ended = () => done(new Error('Proxy closed the connection'));
    const read = () => {
      const data = socket.read(count);
      if (data) done(undefined, data);
    };
    socket.on('readable', read);
    socket.once('error', done);
    socket.once('end', ended);
    read();
  });
}

async function socksTunnel(proxy, host, port) {
  const socket = connect(Number(proxy.port || defaultPorts[proxy.protocol]), proxy.hostname.replace(/^\[|\]$/g, ''));
  try {
    const name = Buffer.from(host);
    const portBytes = Buffer.from([port >> 8, port & 255]);
    if (proxy.protocol === 'socks4:') {
      socket.write(Buffer.concat([Buffer.from([4, 1]), portBytes, Buffer.from([0, 0, 0, 1, 0]), name, Buffer.from([0])]));
      if ((await readBytes(socket, 8))[1] !== 90) throw new Error('SOCKS proxy refused the connection');
      return socket;
    }
    socket.write(Buffer.from([5, 1, 0]));
    if ((await readBytes(socket, 2))[1] !== 0) throw new Error('SOCKS proxy requires authentication');
    socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, portBytes]));
    const [, status, , type] = await readBytes(socket, 4);
    if (status) throw new Error('SOCKS proxy refused the connection');
    await readBytes(socket, (type === 1 ? 4 : type === 4 ? 16 : (await readBytes(socket, 1))[0]) + 2);
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

function httpTunnel(proxy, { username, password = '' }, host, port) {
  return new Promise((resolve, reject) => {
    const authority = (host.includes(':') ? '[' + host + ']' : host) + ':' + port;
    const req = (proxy.protocol === 'https:' ? lazy.https : lazy.http).request({
      host: proxy.hostname.replace(/^\[|\]$/g, ''), port: proxy.port || defaultPorts[proxy.protocol], method: 'CONNECT', path: authority, agent: false,
      headers: { host: authority,
        ...(username && { 'proxy-authorization': 'Basic ' + Buffer.from(username + ':' + password).toString('base64') }) },
    });
    req.once('connect', (res, socket) => {
      if (res.statusCode === 200) return resolve(socket);
      socket.destroy();
      reject(new Error('Proxy refused the connection: ' + res.statusCode + ' ' + res.statusMessage));
    });
    req.once('response', res => {
      res.destroy();
      reject(new Error('Proxy refused the connection: ' + res.statusCode + ' ' + res.statusMessage));
    });
    req.once('error', reject);
    req.end();
  });
}

/** A TCP connection to the host of `url`, through the proxy unless it is bypassed. */
export function openTunnel(proxy, url) {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port || defaultPorts[url.protocol]);
  if (!proxy || bypasses(url, proxy.bypass)) {
    return new Promise((resolve, reject) => {
      const socket = connect(port, host, () => { socket.off('error', reject); resolve(socket); });
      socket.once('error', reject);
    });
  }
  const server = proxyUrl(proxy);
  return server.protocol.startsWith('socks') ? socksTunnel(server, host, port) : httpTunnel(server, proxy, host, port);
}

/** An agent that tunnels one request through the proxy, or undefined when the request goes direct. */
export function proxyAgent(proxy, url) {
  if (!proxy || bypasses(url, proxy.bypass)) return;
  const secure = url.protocol === 'https:';
  const agent = new (secure ? lazy.https : lazy.http).Agent({ keepAlive: false });
  agent.createConnection = (options, callback) => {
    openTunnel(proxy, url).then(socket => callback(null, secure ? lazy.tls.connect({ ...options, socket }) : socket), callback);
  };
  return agent;
}
