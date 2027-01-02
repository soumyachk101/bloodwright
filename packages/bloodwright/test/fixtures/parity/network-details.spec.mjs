import { mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { expect } from '@playwright/test';
import { test as base } from './server.mjs';

const test = base.extend({
  // Another origin that records what reaches it.
  api: async ({}, use) => {
    const seen = [];
    const server = createServer(async (request, response) => {
      let body = '';
      for await (const chunk of request) body += chunk;
      seen.push({ method: request.method, url: request.url, headers: request.headers, body });
      if (request.url === '/hop') return response.writeHead(302, { location: '/end', 'set-cookie': ['a=1', 'b=2'], 'x-hop': 'yes' }).end();
      if (request.url === '/gzip') {
        const packed = gzipSync('unpacked text');
        return response.writeHead(202, { 'content-encoding': 'gzip', 'content-length': packed.length, 'x-kept': 'yes', 'set-cookie': ['e=5', 'f=6'] }).end(packed);
      }
      if (request.url === '/drop') return request.socket.destroy();
      response.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*', 'X-Many': ['1', '2'],
        'set-cookie': ['c=3', 'd=4'], 'cache-control': request.url === '/cached' ? 'max-age=600' : 'no-store' }).end('body of ' + request.url);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await use({ url: 'http://localhost:' + server.address().port, seen });
    server.close();
    server.closeAllConnections();
  },
});
const sorted = list => list.map(({ name }) => name.toLowerCase()).sort();

test('headers as sent and received', async ({ page, context, api }) => {
  await context.addCookies([{ name: 'z', value: '9', url: api.url }]);
  const response = await page.goto(api.url + '/one#part');
  const request = response.request();
  expect(request.url()).toBe(api.url + '/one');
  expect(response.url()).toBe(api.url + '/one');
  expect(request.headers().cookie).toBeUndefined();
  expect((await request.allHeaders()).cookie).toBe('z=9');
  expect(await request.headerValue('COOKIE')).toBe('z=9');
  expect(await request.headerValue('missing')).toBe(null);
  expect(sorted(await request.headersArray())).toEqual(Object.keys(api.seen[0].headers).sort());
  expect(response.headers()['set-cookie']).toBeUndefined();
  expect((await response.allHeaders())['set-cookie']).toBe('c=3\nd=4');
  expect(await response.headerValue('set-cookie')).toBe('c=3\nd=4');
  expect(await response.headerValues('Set-Cookie')).toEqual(['c=3', 'd=4']);
  expect(await response.headerValue('x-many')).toBe('1, 2');
  expect(await response.headerValues('x-many')).toEqual(['1', '2']);
  expect(await response.headerValues('missing')).toEqual([]);
  expect((await response.headersArray()).filter(({ name }) => name === 'X-Many')).toEqual([{ name: 'X-Many', value: '1' }, { name: 'X-Many', value: '2' }]);
});

test('address, protocol, security and sizes', async ({ page, api }) => {
  const response = await page.goto(api.url + '/one');
  expect(await response.serverAddr()).toEqual({ ipAddress: '127.0.0.1', port: Number(new URL(api.url).port) });
  expect(await response.securityDetails()).toEqual({});
  expect(await response.httpVersion()).toBe('HTTP/1.1');
  const sizes = await response.request().sizes();
  expect(sizes.requestBodySize).toBe(0);
  expect(sizes.responseBodySize).toBe((await response.body()).length + 10); // The chunk's size line and the end of the chunked body.
  expect(sizes.responseHeadersSize).toBeGreaterThan(200);
  expect(Object.keys(sizes).sort()).toEqual(['requestBodySize', 'requestHeadersSize', 'responseBodySize', 'responseHeadersSize']);
  const headers = await response.request().headersArray();
  expect(sizes.requestHeadersSize).toBe(headers.reduce((size, { name, value }) => size + name.length + value.length + 4, 'GET /one HTTP/1.1'.length + 2));
  const posted = page.waitForEvent('requestfinished');
  await page.evaluate(() => fetch('/two', { method: 'POST', body: 'héllo' }).then(response => response.text()));
  const request = await posted;
  expect((await request.sizes()).requestBodySize).toBe(6);
  expect(request.postDataBuffer().equals(Buffer.from('héllo'))).toBe(true);
});

test('timing', async ({ page, api }) => {
  const before = Date.now();
  const response = await page.goto(api.url + '/one');
  await response.finished();
  const timing = response.request().timing();
  expect(Object.keys(timing).sort()).toEqual(['connectEnd', 'connectStart', 'domainLookupEnd', 'domainLookupStart', 'requestStart', 'responseEnd', 'responseStart', 'secureConnectionStart', 'startTime']);
  expect(timing.startTime).toBeGreaterThan(before - 1000);
  expect(timing.secureConnectionStart).toBe(-1);
  expect(timing.responseStart).toBeGreaterThan(timing.requestStart);
  expect(timing.responseEnd).toBeGreaterThanOrEqual(timing.responseStart);
  const failing = page.waitForEvent('requestfailed');
  await page.evaluate(() => fetch('/drop').catch(() => {}));
  const failed = await failing;
  expect(failed.timing()).toEqual({ startTime: 0, domainLookupStart: -1, domainLookupEnd: -1, connectStart: -1, secureConnectionStart: -1, connectEnd: -1, requestStart: -1, responseStart: -1, responseEnd: -1 });
  await expect(failed.sizes()).rejects.toThrow('Unable to fetch sizes for failed request');
  expect((await failed.allHeaders()).referer).toBeDefined();
});

test('each redirect has its own headers', async ({ page, api }) => {
  const response = await page.goto(api.url + '/hop');
  const first = response.request().redirectedFrom();
  const hop = await first.response();
  expect(hop.status()).toBe(302);
  expect(await hop.headerValues('set-cookie')).toEqual(['a=1', 'b=2']);
  expect(await hop.headerValue('x-hop')).toBe('yes');
  await expect(hop.body()).rejects.toThrow('Response body is unavailable for redirect responses');
  expect((await first.allHeaders()).cookie).toBeUndefined();
  expect((await response.request().allHeaders()).cookie).toBe('a=1; b=2');
  expect((await first.sizes()).responseBodySize).toBe(0);
});

test('a response from the cache', async ({ page, api }) => {
  await page.goto(api.url + '/one');
  await page.evaluate(() => fetch('/cached').then(response => response.text()));
  const finished = page.waitForEvent('requestfinished');
  await page.evaluate(() => fetch('/cached').then(response => response.text()));
  const request = await finished;
  const response = await request.response();
  expect(api.seen.filter(({ url }) => url === '/cached')).toHaveLength(1);
  expect(await response.headerValue('content-type')).toBe('text/plain');
  expect(await response.text()).toBe('body of /cached');
  expect(Object.keys(await request.allHeaders())).toContain('user-agent');
});

test('pending reads end when the page closes', async ({ page, url }) => {
  await page.goto(url + '/a');
  const started = page.waitForEvent('request');
  await page.evaluate(() => void fetch('/slow'));
  const request = await started;
  const reads = [request.response(), request.allHeaders()].map(read => read.then(() => 'settled', error => error.message));
  await page.close();
  for (const message of await Promise.all(reads)) expect(message).toContain('closed');
});

test('a route shares its request with the page', async ({ page, api }) => {
  const requests = [];
  page.on('request', request => requests.push(request));
  let routed;
  await page.route('**/one', route => { routed = route.request(); return route.continue({ headers: { ...routed.headers(), 'x-added': 'yes', cookie: 'no=1' } }); });
  const response = await page.goto(api.url + '/one');
  expect(requests[0] === routed).toBe(true);
  expect(response.request() === routed).toBe(true);
  expect(routed.frame() === page.mainFrame()).toBe(true);
  expect(routed.headers()['x-added']).toBe('yes');
  expect(api.seen[0].headers['x-added']).toBe('yes');
  expect(api.seen[0].headers.cookie).toBeUndefined();
});

test('continue with another url, method and body', async ({ page, api }) => {
  await page.goto(api.url + '/one');
  await page.route('**/from', route => route.continue({ url: api.url + '/to', method: 'POST', postData: { a: 1 } }));
  const finished = page.waitForEvent('requestfinished');
  expect(await page.evaluate(() => fetch('/from').then(response => response.text()))).toBe('body of /to');
  const request = await finished;
  expect([request.url(), request.method(), request.postData()]).toEqual([api.url + '/to', 'POST', '{"a":1}']);
  expect((await request.response()).url()).toBe(api.url + '/to');
  expect(api.seen.at(-1)).toMatchObject({ url: '/to', method: 'POST', body: '{"a":1}' });
});

test('fallback overrides reach the next handlers', async ({ page, api }) => {
  await page.goto(api.url + '/one');
  const seen = [];
  await page.route('**/second', route => { seen.push(route.request().postDataJSON()); return route.fulfill({ body: 'second' }); });
  await page.route('**/first', route => { seen.push('first'); return route.fulfill({ body: 'first' }); });
  await page.route('**/first', route => route.fallback({ url: api.url + '/second', postData: '{"b":2}' }));
  expect(await page.evaluate(() => fetch('/first').then(response => response.text()))).toBe('second');
  expect(seen).toEqual([{ b: 2 }]);
});

test('a redirect is routed once and keeps added headers', async ({ page, api }) => {
  const routed = [];
  await page.route('**/*', route => { routed.push(new URL(route.request().url()).pathname); return route.continue({ headers: { ...route.request().headers(), 'x-added': 'yes' } }); });
  await page.goto(api.url + '/hop');
  expect(routed).toEqual(['/hop']);
  expect(api.seen.map(({ url, headers }) => [url, headers['x-added'], headers.cookie])).toEqual([['/hop', 'yes', undefined], ['/end', 'yes', 'a=1; b=2']]);
});

test('routes answer the CORS preflight', async ({ page, url, api }) => {
  await page.goto(url + '/a');
  const methods = [];
  await page.route(api.url + '/**', route => { methods.push(route.request().method()); return route.fulfill({ json: { mocked: true } }); });
  const result = await page.evaluate(async url => (await fetch(url, { method: 'PUT', headers: { 'x-custom': '1' }, body: 'b' })).json(), api.url + '/data');
  expect(result).toEqual({ mocked: true });
  expect(methods).toEqual(['PUT']);
  expect(api.seen).toEqual([]);
});

test('fulfill from a file, a response and with an error status', async ({ page, url }) => {
  const directory = await mkdtemp(join(tmpdir(), 'fulfill-'));
  for (const name of ['page.html', 'data.json', 'icon.svg', 'unknown.zzz', 'plain']) await writeFile(join(directory, name), 'file');
  await page.goto(url + '/a');
  await page.route('**/file/*', route => route.fulfill({ path: join(directory, route.request().url().split('/').at(-1)), headers: { 'content-type': 'x/y' } }));
  const types = [];
  for (const name of ['page.html', 'data.json', 'icon.svg', 'unknown.zzz', 'plain']) {
    types.push(await page.evaluate(name => fetch('/file/' + name).then(response => response.headers.get('content-type')), name));
  }
  expect(types).toEqual(['text/html', 'application/json', 'image/svg+xml', 'application/octet-stream', 'application/octet-stream']);

  await page.route('**/echo', async route => route.fulfill({ response: await route.fetch(), headers: { 'x-only': 'this' } }));
  expect(await page.evaluate(() => fetch('/echo').then(response => [...response.headers.keys()]))).toEqual(['x-only']);

  await page.route('**/broken', route => route.fulfill({ status: 500, body: 'oops' }));
  const response = await page.goto(url + '/broken');
  expect([response.status(), response.statusText(), await response.text()]).toEqual([500, 'Internal Server Error', 'oops']);
  let error;
  await page.route('**/both', async route => {
    await route.fulfill({ body: 'a', json: {} }).catch(reason => { error = reason.message; });
    await route.abort();
  });
  await page.goto(url + '/both').catch(() => {});
  expect(error).toContain('Can specify either body or json parameters');
});

test('a route reads the raw headers of its own request', async ({ page, api }) => {
  let headers;
  await page.route('**/one', async route => { headers = await route.request().allHeaders(); await route.continue(); });
  await page.goto(api.url + '/one');
  expect(headers['user-agent']).toContain('Chrome');
});

test('replaying a compressed response keeps its headers', async ({ page, api }) => {
  await page.goto(api.url + '/one');
  const read = () => page.evaluate(async () => {
    const response = await fetch('/gzip');
    const header = name => response.headers.get(name);
    return [response.status, header('content-encoding'), header('content-length') === null, header('x-kept'), header('content-type'), await response.text()];
  });
  await page.route('**/gzip', async route => route.fulfill({ response: await route.fetch() }));
  expect(await read()).toEqual([202, 'gzip', false, 'yes', null, 'unpacked text']);
  expect(await page.evaluate(() => document.cookie)).toContain('e=5; f=6');
  await page.route('**/gzip', async route => route.fulfill({ response: await route.fetch(), json: { a: 1 }, headers: { 'X-Kept': 'changed' } }));
  expect(await read()).toEqual([202, null, false, 'changed', 'application/json', '{"a":1}']);
  await page.route('**/gzip', async route => route.fulfill({ response: await route.fetch(), status: 203, body: '', contentType: 'text/plain' }));
  expect(await read()).toEqual([203, 'gzip', false, 'yes', 'text/plain', '']);
});

test('a WebSocket that cannot connect reports its error after the page event', async ({ page, url }) => {
  await page.goto(url + '/a');
  const [socket] = await Promise.all([
    page.waitForEvent('websocket'),
    page.evaluate(() => { new WebSocket('ws://localhost:1'); }),
  ]);
  const closed = new Promise(resolve => socket.on('close', resolve));
  expect(await new Promise(resolve => socket.on('socketerror', resolve))).toContain('net::ERR_UNSAFE_PORT');
  await closed;
  expect(socket.isClosed()).toBe(true);
});
