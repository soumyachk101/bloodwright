import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { performServerHandshake } from 'node:http2';
import { createServer, isIP } from 'node:net';
import { connect as tlsConnect, createSecureContext, createServer as createTlsServer } from 'node:tls';
import { contextProxyParams, openTunnel, readBytes } from './runner-proxy.js';

const originOf = value => { try { return new URL(value).origin; } catch { return value; } };

function verify(entry) {
  if (!entry.origin) throw new Error('clientCertificates.origin is required');
  const { cert, key, passphrase, pfx } = entry;
  if (!cert && !key && !passphrase && !pfx) throw new Error('None of cert, key, passphrase or pfx is specified');
  if (cert && !key) throw new Error('cert is specified without key');
  if (!cert && key) throw new Error('key is specified without cert');
  if (pfx && (cert || key)) throw new Error('pfx is specified together with cert, key or passphrase');
}

/** Reads the clientCertificates option into one TLS secure context per origin. */
export async function loadCertificates(entries) {
  if (!entries?.length) return;
  const origins = new Map();
  for (const entry of entries) {
    const [cert, key, pfx] = await Promise.all(['cert', 'key', 'pfx'].map(name =>
      entry[name] ?? (entry[name + 'Path'] ? readFile(entry[name + 'Path']) : undefined)));
    const loaded = { origin: entry.origin, passphrase: entry.passphrase, cert, key, pfx };
    verify(loaded);
    const origin = originOf(entry.origin);
    origins.set(origin, [...origins.get(origin) ?? [], loaded]);
  }
  return new Map([...origins].map(([origin, certs]) => {
    try {
      return [origin, createSecureContext({
        cert: certs.filter(({ cert }) => cert).map(({ cert }) => cert),
        key: certs.filter(({ key }) => key).map(({ key, passphrase }) => ({ pem: key, passphrase })),
        pfx: certs.filter(({ pfx }) => pfx).map(({ pfx, passphrase }) => ({ buf: pfx, passphrase })),
      })];
    } catch (error) {
      throw new Error('Failed to load client certificate: ' + error.message, { cause: error });
    }
  }));
}

function der(tag, ...parts) {
  const body = Buffer.concat(parts);
  const size = body.length < 128 ? [body.length]
    : body.length < 256 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 255];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
}

let identity;
/** A throwaway certificate for the browser side of the tunnel. The context ignores certificate errors. */
function selfSigned() {
  if (identity) return identity;
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const algorithm = der(0x30, der(0x06, Buffer.from('2a8648ce3d040302', 'hex')));
  const name = der(0x30, der(0x31, der(0x30, der(0x06, Buffer.from('550403', 'hex')), der(0x0c, Buffer.from('localhost')))));
  const day = 86_400_000;
  const time = offset => der(0x17, Buffer.from(new Date(Date.now() + offset).toISOString().replace(/^..|[-:T]|\.\d+/g, '')));
  const body = der(0x30, der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, Buffer.from([1])), algorithm, name,
    der(0x30, time(-day), time(365 * day)), name, publicKey.export({ type: 'spki', format: 'der' }));
  const certificate = der(0x30, body, algorithm, der(0x03, Buffer.from([0]), sign('sha256', body, privateKey)));
  return identity = {
    key: createPrivateKey(privateKey.export({ type: 'pkcs8', format: 'pem' })).export({ type: 'pkcs8', format: 'pem' }),
    cert: '-----BEGIN CERTIFICATE-----\n' + certificate.toString('base64').replace(/.{64}/g, '$&\n') + '\n-----END CERTIFICATE-----\n',
  };
}

/** The protocols a TLS ClientHello offers. */
function offeredProtocols(hello) {
  try {
    let at = 43;
    at += 1 + hello[at];
    at += 2 + hello.readUInt16BE(at);
    at += 1 + hello[at];
    const end = at + 2 + hello.readUInt16BE(at);
    for (at += 2; at < end;) {
      const type = hello.readUInt16BE(at), size = hello.readUInt16BE(at + 2);
      at += 4;
      if (type === 16) {
        const protocols = [];
        for (let item = at + 2; item < at + size; item += 1 + hello[item]) {
          protocols.push(hello.toString('latin1', item + 1, item + 1 + hello[item]));
        }
        return protocols;
      }
      at += size;
    }
  } catch { /* Truncated hello. */ }
  return ['http/1.1'];
}

function acceptTls(socket, protocol) {
  return new Promise((resolve, reject) => {
    const server = createTlsServer({ ...selfSigned(), ALPNProtocols: [protocol || 'http/1.1'] });
    server.once('secureConnection', resolve);
    server.once('tlsClientError', reject);
    server.emit('connection', socket);
  });
}

const escapeHtml = text => text.replace(/[&<>"']/g, char => '&#' + char.charCodeAt(0) + ';');

async function refuse(browser, protocol, error) {
  const socket = await acceptTls(browser, protocol);
  socket.on('error', () => {});
  const body = escapeHtml('Playwright client-certificate error: ' + error.message).replaceAll('\n', ' <br>');
  if (socket.alpnProtocol !== 'h2') {
    // Chrome drops a connection that closes before it has sent its request.
    await new Promise(resolve => socket.once('data', resolve).once('close', resolve));
    socket.end(['HTTP/1.1 503 Internal Server Error', 'Content-Type: text/html; charset=utf-8',
      'Content-Length: ' + Buffer.byteLength(body), '', body].join('\r\n'));
    return;
  }
  const session = performServerHandshake(socket);
  session.on('error', () => browser.destroy());
  session.once('stream', stream => {
    // The browser can cancel its request before it is read.
    if (stream.destroyed) return session.close();
    stream.on('error', () => {});
    stream.once('close', () => session.close());
    stream.respond({ ':status': 503, 'content-type': 'text/html' });
    stream.end(body);
  });
}

async function serve(browser, { contexts, ignoreHTTPSErrors, proxy }) {
  const [, methods] = await readBytes(browser, 2);
  await readBytes(browser, methods);
  browser.write(Buffer.from([5, 0]));
  const [, , , type] = await readBytes(browser, 4);
  const size = type === 1 ? 4 : type === 4 ? 16 : (await readBytes(browser, 1))[0];
  const address = await readBytes(browser, size);
  const host = type === 1 ? address.join('.') : type === 3 ? address.toString()
    : address.toString('hex').replace(/.{4}(?=.)/g, '$&:');
  const port = (await readBytes(browser, 2)).readUInt16BE();
  const url = new URL('https://' + (type === 4 ? '[' + host + ']' : host) + ':' + port);
  let server;
  try { server = await openTunnel(proxy, url); }
  catch (error) {
    browser.end(Buffer.from([5, error.code === 'ECONNREFUSED' ? 5 : 4, 0, 1, 0, 0, 0, 0, 0, 0]));
    return;
  }
  const close = () => { browser.destroy(); server.destroy(); };
  // The browser can leave while the tunnel opens, before anything listens for it.
  if (browser.destroyed) return close();
  server.on('error', close);
  browser.on('error', close).on('close', close);
  browser.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
  const [hello] = await new Promise(resolve => {
    browser.once('data', data => { browser.pause(); resolve([data]); });
    browser.once('close', () => resolve([]));
  });
  if (!hello) return;
  browser.unshift(hello);
  if (hello[0] !== 22) {
    server.on('close', close);
    browser.pipe(server).pipe(browser);
    return;
  }
  let connected = false;
  const upstream = tlsConnect({ socket: server, host, servername: isIP(host) ? undefined : host, rejectUnauthorized: !ignoreHTTPSErrors,
    ALPNProtocols: offeredProtocols(hello), secureContext: contexts.get(url.origin) });
  const fail = error => {
    server.destroy();
    void refuse(browser, upstream.alpnProtocol, error).catch(() => browser.destroy());
  };
  server.off('error', close).on('error', () => {});
  upstream.on('error', error => { if (connected) close(); else fail(error); });
  upstream.once('secureConnect', async () => {
    const page = await acceptTls(browser, upstream.alpnProtocol).catch(close);
    if (!page) return;
    // TLS 1.3 servers reject a missing certificate only after the handshake.
    let answered = false;
    upstream.once('data', () => { answered = true; });
    connected = true;
    page.on('error', close);
    upstream.on('close', () => { if (answered) page.end(); else close(); });
    page.pipe(upstream).pipe(page);
  });
}

/** A local proxy that opens the context's TLS connections itself, so it can present client certificates. */
export async function certificateProxy(options) {
  const sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => {}).once('close', () => sockets.delete(socket));
    void serve(socket, options).catch(() => socket.destroy());
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  // A test may leave its context open.
  server.unref();
  return {
    params: contextProxyParams({ server: 'socks5://127.0.0.1:' + server.address().port }),
    close() {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}
