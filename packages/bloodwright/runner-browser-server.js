import { randomUUID } from 'node:crypto';
import { serverWebSocketTransport, webSocketAccept } from './cdp-transport.js';
import { lazy } from './runner-lazy.js';
import { serveBrowser } from './shared-browser.js';

/** Lets other clients drive a browser over a WebSocket. Each client keeps its own contexts, which close with its connection. */
export async function listenForClients(client, { port = 0, host, path = '/' + randomUUID() } = {}) {
  const transports = new Set();
  const server = lazy.http.createServer((_request, response) => response.end('Running'));
  server.on('upgrade', (request, socket, head) => {
    socket.on('error', () => {});
    const key = request.headers['sec-websocket-key'];
    // A web page sends an Origin header, and it must not reach the browser.
    if (new URL(request.url, 'http://localhost').pathname !== path || request.headers.origin || !key) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '
      + webSocketAccept(key) + '\r\n\r\n');
    const transport = serverWebSocketTransport(socket, head);
    transports.add(transport);
    const channel = serveBrowser(async () => client, {
      reply: data => { if (transport.isOpen()) transport.send(data); },
      closed: () => transport.close(),
    });
    const ended = () => {
      transports.delete(transport);
      channel.end();
    };
    transport.listen({ message: data => void channel.forward(data), error: ended, close: ended });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host ?? '127.0.0.1', resolve);
  });
  const address = server.address();
  const name = host ?? 'localhost';
  let closing;
  const close = () => closing ??= new Promise(resolve => {
    client.off('disconnect', close);
    for (const transport of transports) transport.close();
    server.close(() => resolve());
    server.closeAllConnections();
  });
  client.once('disconnect', close);
  return { endpoint: 'ws://' + (name.includes(':') ? '[' + name + ']' : name) + ':' + address.port + path, close };
}
