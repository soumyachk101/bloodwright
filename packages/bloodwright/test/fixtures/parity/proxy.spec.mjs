import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { test as base } from './server.mjs';

const credentials = 'Basic ' + Buffer.from('user:pass').toString('base64');
const seen = [];
// Answers every host itself, so a page that loads proves the request went through the proxy.
const proxy = createServer((request, response) => {
  if (request.url.includes('locked') && request.headers['proxy-authorization'] !== credentials) {
    response.writeHead(407, { 'proxy-authenticate': 'Basic realm="proxy"' }).end();
    return;
  }
  if (!request.url.endsWith('/favicon.ico')) seen.push(request.url);
  response.writeHead(200, { 'content-type': 'text/html' }).end('<title>proxied</title>');
});
proxy.on('connect', (request, socket, head) => {
  seen.push('CONNECT ' + request.url);
  const upstream = connect(proxy.address().port, '127.0.0.1', () => {
    socket.write('HTTP/1.1 200 OK\r\n\r\n');
    upstream.write(head);
    upstream.pipe(socket).pipe(upstream);
  });
  socket.on('error', () => upstream.destroy());
  upstream.on('error', () => socket.destroy());
});
await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
proxy.unref();
const server = '127.0.0.1:' + proxy.address().port;

const test = base;
test.beforeEach(() => { seen.length = 0; });

test.describe('context proxy', () => {
  test.use({ proxy: { server } });
  test('carries pages, loopback and API requests', async ({ page, context, url }) => {
    await page.goto('http://nowhere.test/a');
    assert.equal(await page.title(), 'proxied');
    await page.goto(url + '/a');
    assert.equal(await page.title(), 'proxied');
    const response = await context.request.get('http://nowhere.test/b');
    assert.match(await response.text(), /proxied/);
    assert.equal((await response.serverAddr()).port, proxy.address().port);
    assert.equal(response.timing().connectStart, -1);
    assert(seen.includes('CONNECT nowhere.test:80'));
  });
});

test.describe('credentials', () => {
  test.use({ proxy: { server: 'http://' + server, username: 'user', password: 'pass' } });
  test('are sent when the proxy asks', async ({ page }) => {
    const response = await page.goto('http://nowhere.test/locked');
    assert.equal(response.status(), 200);
    assert.equal(await page.title(), 'proxied');
  });
});

test.describe('bypass', () => {
  test.use({ proxy: { server, bypass: 'localhost, .direct.test' } });
  test('goes direct', async ({ page, context, url }) => {
    await page.goto(url + '/a');
    assert.equal((await context.request.get(url + '/a')).status(), 200);
    assert.deepEqual(seen, []);
  });
});

test('a context made by hand takes its own proxy', async ({ browser, page, url }) => {
  await page.goto(url + '/a');
  assert.deepEqual(seen, []);
  const context = await browser.newContext({ proxy: { server } });
  const other = await context.newPage();
  await other.goto('http://nowhere.test/c');
  assert.equal(await other.title(), 'proxied');
  await context.close();
  await assert.rejects(browser.newContext({ proxy: { server: 'socks5://127.0.0.1:1', username: 'a' } }), /socks5 proxy authentication/);
});
