import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test as base } from '@playwright/test';

// Pages for specs that must behave the same under Bloodwright and Playwright Test.
const html = body => response => response.writeHead(200, { 'content-type': 'text/html' }).end(body);
const routes = {
  '/a': html('<title>A</title><h1>A</h1><a href="/b">go</a>'),
  '/b': html('<title>B</title><h1>B</h1>'),
  '/favicon.ico': response => response.writeHead(204).end(),
  '/frame': html('<title>Frame</title><iframe id="kid" name="kid" src="/a"></iframe>'),
  '/script.js': response => response.writeHead(200, { 'content-type': 'text/javascript' }).end('window.fromUrl = 1'),
  '/download': response => response.writeHead(200, { 'content-disposition': 'attachment; filename=f.txt' }).end('data'),
  '/stream': response => response.writeHead(200, { 'content-disposition': 'attachment; filename=big.bin' }).write('x'.repeat(4096)),
  '/redirect': response => response.writeHead(302, { location: '/a' }).end(),
  '/cors': response => response.writeHead(200, { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }).end('ok'),
  '/echo': (response, request) => response.writeHead(200, { 'content-type': 'application/json' })
    .end(JSON.stringify(request.headers)),
  '/slow': (response, request) => setTimeout(() => html('slow')(response), Number(/ms=(\d+)/.exec(request.url)?.[1] ?? 3_000)).unref(),
  '/csp': response => response.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "script-src 'none'" }).end('csp'),
  '/csp-frame': html('<iframe src="/csp"></iframe>'),
  '/download': response => response.writeHead(200, { 'content-disposition': 'attachment; filename=file.txt' }).end('data'),
  '/sw.js': response => response.writeHead(200, { 'content-type': 'text/javascript' }).end('self.onfetch = () => {};'),
  '/auth': (response, request) => {
    if (request.headers.authorization === 'Basic ' + btoa('user:pass')) return html('<title>In</title>')(response);
    response.writeHead(401, { 'www-authenticate': 'Basic realm="test"' }).end('denied');
  },
};

// Answers a message with "hi", and a close frame with a close.
function acceptWebSocket(request, socket) {
  const key = createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.on('error', () => {});
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${key}\r\n\r\n`);
  socket.on('data', data => { 
    if ((data[0] & 15) === 8) socket.end(Buffer.from([0x88, 0]));
    else socket.write(Buffer.from([0x81, 2, ...Buffer.from('hi')]));
  });
}

export const test = base.extend({
  url: [async ({}, use) => {
    const server = createServer((request, response) => {
      const route = routes[new URL(request.url, 'http://localhost').pathname];
      if (route) route(response, request);
      else response.writeHead(404).end();
    });
    server.on('upgrade', acceptWebSocket);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await use('http://localhost:' + server.address().port);
    server.close();
    server.closeAllConnections();
  }, { scope: 'worker' }],
});
