// @ts-nocheck: the checks that use these helpers are untyped.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

/** Requests received so far. Probes read it to prove what the browser sent. */
export const seen = [];
function handler(req, res) {
  const u = new URL(req.url, 'http://x');
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    seen.push({ url: req.url, method: req.method, headers: req.headers, body });
    const html = (s, h = {}) => {
      res.writeHead(200, { 'content-type': 'text/html', ...h });
      res.end(s);
    };
    switch (u.pathname) {
      case '/a':
        return html('<title>A</title><h1>A</h1><a href="/b">go</a>');
      case '/b':
        return html('<title>B</title><h1>B</h1>');
      case '/frame':
        return html('<title>F</title><iframe name="kid" id="kid" src="/inner"></iframe>');
      case '/inner':
        return html(
          '<title>Inner</title><p id=p>inner</p><button onclick="this.textContent=\'ok\'">b</button><input id=i>',
        );
      case '/json':
        res.writeHead(200, { 'content-type': 'application/json', 'x-a': '1', 'set-cookie': ['s1=1', 's2=2'] });
        return res.end('{"a":1}');
      case '/echo':
        res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
        return res.end(JSON.stringify({ method: req.method, headers: req.headers, body, url: req.url }));
      case '/slow':
        return setTimeout(() => html('slow'), +(u.searchParams.get('ms') ?? 700));
      case '/redirect':
        res.writeHead(302, { location: '/b' });
        return res.end();
      case '/auth':
        if (req.headers.authorization === 'Basic ' + btoa('u:p')) return html('<title>authed</title>');
        res.writeHead(401, { 'www-authenticate': 'Basic realm="x"' });
        return res.end('no');
      case '/download':
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-disposition': 'attachment; filename=f.txt',
        });
        return res.end('data');
      case '/worker.js':
        res.writeHead(200, { 'content-type': 'text/javascript' });
        return res.end('self.x=5;self.onmessage=()=>{console.log("from worker")};');
      case '/sw.js':
        res.writeHead(200, { 'content-type': 'text/javascript' });
        return res.end(
          'self.oninstall=()=>self.skipWaiting();self.onactivate=e=>e.waitUntil(clients.claim());self.onfetch=()=>{};',
        );
      case '/sw':
        return html(
          '<script>window.ready=navigator.serviceWorker.register("/sw.js").then(()=>navigator.serviceWorker.ready).then(()=>1)</script>',
        );
      case '/s.js':
        res.writeHead(200, { 'content-type': 'text/javascript' });
        return res.end('window.fromUrl=1;function cov(){return 1}');
      case '/s.css':
        res.writeHead(200, { 'content-type': 'text/css' });
        return res.end('body{color:rgb(1,2,3)}');
      case '/cov':
        return html('<link rel=stylesheet href="/s.css"><script src="/s.js"></script>');
      case '/certificate':
        return html(req.socket.getPeerCertificate().subject ? 'client' : 'none');
      case '/csp':
        return html('<title>csp</title>', { 'content-security-policy': "default-src 'none'" });
      case '/fail':
        req.socket.destroy();
        return;
      case '/500':
        res.writeHead(500);
        return res.end('err');
      case '/404':
        res.writeHead(404);
        return res.end('nf');
      default:
        return html('<title>E</title>');
    }
  });
}
function upgrade(req, s) {
  const k = crypto
    .createHash('sha1')
    .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
  s.on('error', () => {});
  s.on('data', (d) => {
    if ((d[0] & 15) === 8) s.end(Buffer.from([0x88, 0]));
  });
  s.write('HTTP/1.1 101 x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + k + '\r\n\r\n');
  setTimeout(() => s.write(Buffer.from([0x81, 2, 104, 105])), 50);
}
const listen = async (s) => {
  s.on('upgrade', upgrade);
  s.on('connect', (q, c) => {
    c.write('HTTP/1.1 200 OK\r\n\r\n');
    c.on('error', () => {});
    const o = net.connect(s.address().port, '127.0.0.1');
    o.on('error', () => {});
    c.pipe(o).pipe(c);
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  s.unref();
  return s.address().port;
};

/** Starts the HTTP and HTTPS fixture servers. MTLS also asks for a client certificate. `certificates` is a directory with key.pem and cert.pem. */
export async function startServers(certificates) {
  const tls = { key: fs.readFileSync(`${certificates}/key.pem`), cert: fs.readFileSync(`${certificates}/cert.pem`) };
  return {
    MTLS:
      'https://localhost:' +
      (await listen(https.createServer({ ...tls, requestCert: true, rejectUnauthorized: false }, handler))),
    S: 'http://localhost:' + (await listen(http.createServer(handler))),
    TLS: 'https://localhost:' + (await listen(https.createServer(tls, handler))),
  };
}
