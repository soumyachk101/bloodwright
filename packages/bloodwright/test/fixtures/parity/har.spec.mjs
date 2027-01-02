import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { test as base } from '@playwright/test';

const test = base.extend({
  url: [async ({}, use) => {
    const server = createServer((request, response) => {
      const send = (type, body, headers) => response.writeHead(200, { 'content-type': type, ...headers }).end(body);
      const { pathname } = new URL(request.url, 'http://localhost');
      if (pathname === '/') send('text/html', '<title>Home</title><link rel="stylesheet" href="/style.css"><img src="/pixel.png">', { 'set-cookie': ['a=1; Path=/; HttpOnly', 'b=2; SameSite=Lax'] });
      else if (pathname === '/style.css') send('text/css', gzipSync('body { color: red; }'.repeat(50)), { 'content-encoding': 'gzip' });
      else if (pathname === '/pixel.png') send('image/png', Buffer.from('iVBORw0KGgo=', 'base64'));
      else if (pathname === '/from') response.writeHead(302, { location: '/api?x=1&y=a%20b' }).end();
      else if (pathname === '/broken') request.socket.destroy();
      else if (pathname === '/empty') response.writeHead(204).end();
      else send('application/json', JSON.stringify({ path: request.url }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await use('http://127.0.0.1:' + server.address().port);
    server.close();
    server.closeAllConnections();
  }, { scope: 'worker' }],
});

async function record(browser, url, recordHar) {
  const directory = mkdtempSync(join(tmpdir(), 'parity-har-'));
  const path = join(directory, 'nested', recordHar.name ?? 'out.har');
  const context = await browser.newContext({ recordHar: { ...recordHar, path } });
  const page = await context.newPage();
  await page.route('**/fulfilled', route => route.fulfill({ status: 201, contentType: 'text/plain', body: 'made up' }));
  await page.route('**/aborted', route => route.abort());
  await page.route('**/continued', route => route.continue({ method: 'POST', postData: 'changed' }));
  await page.goto(url + '/');
  await page.evaluate(async () => {
    const quiet = (...args) => fetch(...args).then(response => response.text()).catch(() => {});
    await quiet('/from');
    await quiet('/form', { method: 'POST', body: new URLSearchParams({ q: 'a b' }) });
    await quiet('/json', { method: 'PUT', body: '{"a":1}', headers: { 'content-type': 'application/json' } });
    for (const path of ['/fulfilled', '/aborted', '/continued', '/empty', '/broken']) await quiet(path);
  });
  await context.request.get(url + '/not-recorded');
  await context.close();
  return path;
}

test('recordHar', async ({ browser, url }) => {
  const full = JSON.parse(readFileSync(await record(browser, url, {})));
  if (process.env.PARITY_HAR) writeFileSync(process.env.PARITY_HAR, JSON.stringify(full));
  const { pages, entries } = full.log;
  const entry = path => entries.find(({ request }) => request.url === url + path);
  assert.deepEqual(entries.map(({ request }) => request.method + ' ' + request.url.slice(url.length)).sort(), ['GET /', 'GET /aborted', 'GET /api?x=1&y=a%20b',
    'GET /broken', 'GET /empty', 'GET /from', 'GET /fulfilled', 'GET /pixel.png', 'GET /style.css', 'POST /continued', 'POST /form', 'PUT /json']);
  assert.equal(pages.length, 1);
  assert.equal(pages[0].title, 'Home');
  assert(pages[0].pageTimings.onLoad > 0 && pages[0].pageTimings.onContentLoad > 0);
  assert(entries.every(({ pageref }) => pageref === pages[0].id));
  assert.deepEqual(entry('/').response.cookies, [{ name: 'a', value: '1', path: '/', httpOnly: true }, { name: 'b', value: '2', sameSite: 'Lax' }]);
  assert.deepEqual(entry('/style.css').request.cookies, [{ name: 'a', value: '1' }, { name: 'b', value: '2' }]);
  assert.equal(entry('/style.css').response.content.size, 1000);
  assert(entry('/style.css').response.bodySize < 100 && entry('/style.css').response.content.compression > 900);
  assert.equal(entry('/pixel.png').response.content.encoding, 'base64');
  assert.equal(entry('/from').response.redirectURL, url + '/api?x=1&y=a%20b');
  assert.deepEqual(entry('/api?x=1&y=a%20b').request.queryString, [{ name: 'x', value: '1' }, { name: 'y', value: 'a b' }]);
  assert.equal(entry('/form').request.postData.text, 'q=a+b');
  assert.equal(entry('/json').request.postData.text, '{"a":1}');
  assert.equal(entry('/fulfilled').response.content.text, 'made up');
  assert.equal(entry('/fulfilled')._wasFulfilled, true);
  assert.equal(entry('/aborted')._wasAborted, true);
  assert.match(entry('/broken').response._failureText, /ERR_EMPTY_RESPONSE/);
  assert(entry('/').time > 0 && entry('/').serverIPAddress === '127.0.0.1');
});

test('recordHar content, mode and urlFilter', async ({ browser, url }) => {
  const minimal = JSON.parse(readFileSync(await record(browser, url, { mode: 'minimal', content: 'attach', urlFilter: /style|pixel/ })));
  assert.equal(minimal.log.pages, undefined);
  assert.equal(minimal.log.entries.length, 2);
  for (const { request, response } of minimal.log.entries) {
    assert.match(response.content._file, /^[0-9a-f]{40}\.(css|png)$/);
    assert.deepEqual([request.cookies, response.bodySize, response.content.size], [[], -1, -1]);
  }
  const omitted = JSON.parse(readFileSync(await record(browser, url, { omitContent: true, urlFilter: '**/*.css' })));
  assert.equal(omitted.log.entries.length, 1);
  assert.equal(omitted.log.entries[0].response.content.text, undefined);
  const archive = await record(browser, url, { name: 'out.zip', urlFilter: '**/*.png' });
  assert.deepEqual(readdirSync(join(archive, '..')), ['out.zip']);
  const names = JSON.parse(execFileSync('python3', ['-c', 'import json,sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print(json.dumps(sorted(z.namelist())))', archive]));
  assert.equal(names.length, 2);
  assert(names.includes('har.har'));
});

test('recordHar includes popups', async ({ browser, url }) => {
  const path = join(mkdtempSync(join(tmpdir(), 'parity-har-')), 'popup.har');
  const context = await browser.newContext({ recordHar: { path } });
  const page = await context.newPage();
  await page.goto(url + '/');
  const [popup] = await Promise.all([page.waitForEvent('popup'), page.evaluate(() => { window.open('/style.css?popup'); })]);
  await popup.waitForURL(/popup$/);
  await context.close();
  const { pages, entries } = JSON.parse(readFileSync(path)).log;
  assert.equal(pages.length, 2);
  assert.equal(entries.find(({ request }) => request.url.endsWith('?popup')).pageref, pages[1].id);
});
