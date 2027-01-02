import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { PageRoutes } from '../runner-route.js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const chrome = process.env.BLOODWRIGHT_TEST_CHROME;
const live = { skip: !chrome && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 40_000 };

async function run(t, source) {
  const dir = await mkdtemp(join(tmpdir(), 'bloodwright-route-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'route.spec.mjs');
  await writeFile(path, "import { test, expect } from '@playwright/test';\n" + source);
  return exec(process.execPath, [cli, 'test', '--reporter', 'summary', path, '--timeout', '5000', '--executable-path', chrome], { timeout: 30_000 });
}

test('a stale interception retires the route without hiding other failures', async () => {
  const page = Object.assign(new EventEmitter(), { options: {}, isClosed: () => false, networkRequest: () => undefined, holdRequests() {} });
  const actions = [];
  const stale = new Error('Invalid InterceptionId.');
  const rejection = new Error('Unexpected protocol error');
  let nextError = stale;
  const routes = new PageRoutes(page, undefined, async (method, params) => {
    if (method.startsWith('Fetch.') && params?.requestId) {
      actions.push(method);
      if (method === 'Fetch.fulfillRequest') throw nextError;
    }
  });
  const request = { requestId: 'paused', request: { url: 'http://example.test/data' } };
  const handler = route => route.fulfill({ body: 'late' });
  await routes.routes.route('**/*', handler);
  await routes.dispatch(request);
  assert.deepEqual(actions, ['Fetch.fulfillRequest']);
  assert.deepEqual(routes.errors, []);

  nextError = rejection;
  await routes.dispatch(request);
  assert.deepEqual(actions, ['Fetch.fulfillRequest', 'Fetch.fulfillRequest', 'Fetch.failRequest']);
  assert.deepEqual(routes.errors, [rejection]);

  await routes.routes.route('**/*', () => { throw stale; });
  await routes.dispatch(request);
  assert.deepEqual(routes.errors, [rejection, stale]);
  routes.dispose();
});

test('routes use page-before-context LIFO, fallbacks, matchers, overrides and removal', live, async t => {
  const server = createServer(async (req, res) => {
    if (req.url === '/echo') {
      let body = '';
      for await (const chunk of req) body += chunk;
      res.end(JSON.stringify([req.method, req.headers['x-routed'], body]));
    } else res.end('network');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const baseURL = 'http://127.0.0.1:' + server.address().port;
  const payload = JSON.stringify({ served: 'file' });
  const { stdout } = await run(t, `
    import { writeFile } from 'node:fs/promises';
    import { fileURLToPath } from 'node:url';
    const fixture = fileURLToPath(new URL('fixture.json', import.meta.url));
    test.use({ baseURL: ${JSON.stringify(baseURL)} });
    test('routing', async ({ context, page }) => {
      await page.goto('/');
      expect(await page.locator('body').textContent()).toBe('network');
      const calls = [];
      const contextHandler = async (route, request) => {
        calls.push('context');
        expect(request.url()).toBe(${JSON.stringify(baseURL + '/api/two')});
        expect(request.method()).toBe('POST');
        expect(request.resourceType()).toBe('fetch');
        expect(request.isNavigationRequest()).toBe(false);
        expect(request.postData()).toBe('{"answer":42}');
        expect(request.postDataJSON()).toEqual({ answer: 42 });
        expect(request.headers()['x-routed']).toBe('yes');
        await route.fulfill({ status: 201, json: request.postDataJSON() });
      };
      await context.route(/\\/api\\//, route => route.fulfill({ body: 'older' }));
      await context.route(url => url.pathname === '/api/two', contextHandler);
      await page.route('**/api/*', route => { calls.push('older page'); return route.fallback(); });
      await page.route('/api/{o?e,two}', route => {
        calls.push('newer page');
        return route.fallback({ headers: { 'x-routed': 'yes', 'content-type': 'application/json' } });
      }, { times: 1 });
      const fetchText = path => page.evaluate(async path => {
        const options = path === '/api/two' ? { method: 'POST', body: '{"answer":42}' } : undefined;
        const response = await fetch(path, options);
        return [response.status, await response.text()];
      }, path);
      expect(await fetchText('/api/two')).toEqual([201, '{"answer":42}']);
      expect(calls).toEqual(['newer page', 'older page', 'context']);
      expect(await fetchText('/api/one')).toEqual([200, 'older']);
      expect(calls).toEqual(['newer page', 'older page', 'context', 'older page']);
      await context.unroute(/\\/api\\//);
      await page.unrouteAll();
      await page.route('/api/o?e', route => route.fulfill({ body: 'wildcard' }));
      expect(await fetchText('/api/one')).toEqual([200, 'wildcard']);
      await page.unroute('/api/o?e');
      expect(await fetchText('/api/one')).toEqual([200, 'network']);
      await context.unrouteAll();
      await writeFile(fixture, ${JSON.stringify(payload)});
      await context.route('**/file', route => {
        expect(route.request().isNavigationRequest()).toBe(true);
        return route.fulfill({ path: fixture, contentType: 'text/plain' });
      });
      const next = await context.newPage();
      await next.goto('/file');
      expect(await next.locator('body').textContent()).toBe(${JSON.stringify(payload)});
      await page.route('**/continue', route => route.continue({
        url: new URL('/echo', ${JSON.stringify(baseURL)}).href, method: 'POST', headers: { 'x-routed': 'continue' }, postData: 'body',
      }));
      expect(await fetchText('/continue')).toEqual([200, '["POST","continue","body"]']);
      const abort = route => route.abort('blockedbyclient');
      await page.route('**/abort', abort);
      await page.route('**/abort', route => route.fallback());
      expect(await page.evaluate(() => fetch('/abort').then(() => false, () => true))).toBe(true);
      await page.unroute('**/abort', abort);
      expect(await fetchText('/abort')).toEqual([200, 'network']);
    });
  `);
  assert.match(stdout, /1 passed, 0 failed, 0 skipped/);
});

test('fulfilled cross-origin fetches get default CORS headers without overriding supplied headers', live, async t => {
  const server = createServer((req, res) => res.end('document'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  const { stdout } = await run(t, `
    test('synthetic responses', async ({ page }) => {
      await page.goto('http://127.0.0.1:${port}/');
      await page.route('**/rates', route => route.fulfill({ json: { rate: 0.9 } }));
      const rates = await page.evaluate(() => fetch('http://localhost:${port}/rates', {
        credentials: 'include',
      }).then(response => response.json()));
      expect(rates).toEqual({ rate: 0.9 });
      await page.route('**/rates', route => route.fulfill({
        headers: { 'Access-Control-Allow-Origin': 'http://different.test' }, json: { rate: 1 },
      }));
      expect(await page.evaluate(() => fetch('http://localhost:${port}/rates').then(() => true, () => false))).toBe(false);
    });
  `);
  assert.match(stdout, /1 passed, 0 failed, 0 skipped/);
});

test('route.fetch replays a request and fulfills with decoded or modified responses', live, async t => {
  const payload = JSON.stringify({ upstream: true });
  const compressed = gzipSync(payload);
  let resetAttempts = 0;
  const server = createServer(async (req, res) => {
    if (req.url === '/document') {
      res.setHeader('set-cookie', 'session=from-browser; Path=/');
      return res.end('document');
    }
    if (req.url === '/echo') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      return res.end(JSON.stringify({
        method: req.method, body: Buffer.concat(chunks).toString('hex'), length: req.headers['content-length'],
        cookie: req.headers.cookie, context: req.headers['x-context'], custom: req.headers['x-custom'],
      }));
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/upstream' });
      return res.end();
    }
    if (req.url === '/reset' && ++resetAttempts <= 2) {
      req.socket.destroy();
      return;
    }
    if (req.url === '/stall') return;
    res.writeHead(202, {
      'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Content-Length': compressed.length,
      'X-Upstream': 'original', 'X-Preserved': 'yes',
      'Set-Cookie': ['first=1; Path=/', 'second=2; Path=/'],
    });
    return res.end(compressed);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const baseURL = 'http://127.0.0.1:' + server.address().port;
  const { stdout } = await run(t, `
    import assert from 'node:assert/strict';
    test.use({ baseURL: ${JSON.stringify(baseURL)}, extraHTTPHeaders: { 'X-Context': 'shared' } });
    test('response replay', async ({ page, context }) => {
      await page.goto('/document');
      assert.equal(page.request, context.request);
      await page.route('/upstream', async route => {
        const response = await route.fetch();
        expect(await response.json()).toEqual({ upstream: true });
        await route.fulfill({ response });
        await assert.rejects(route.fetch(), { message: 'Route is already handled!' });
      }, { times: 1 });
      const fetchResponse = path => page.evaluate(async path => {
        const response = await fetch(path);
        return [response.status, response.headers.get('x-upstream'), response.headers.get('x-preserved'),
          response.headers.get('content-encoding'), response.headers.get('content-length'),
          response.headers.get('content-type'), await response.text()];
      }, path);
      expect(await fetchResponse('/upstream')).toEqual([
        202, 'original', 'yes', 'gzip', '${compressed.length}', 'application/json', ${JSON.stringify(payload)},
      ]);
      const cookies = await page.evaluate(() => document.cookie);
      expect(cookies).toContain('first=1');
      expect(cookies).toContain('second=2');
      await page.route('/upstream', async route => {
        const response = await route.fetch();
        const json = { ...await response.json(), modified: true };
        await response.dispose();
        await route.fulfill({ response, status: 201, headers: { 'X-UPSTREAM': 'changed' }, json });
      }, { times: 1 });
      expect(await fetchResponse('/upstream')).toEqual([
        201, 'changed', null, null, '33', 'application/json', '{"upstream":true,"modified":true}',
      ]);
      await page.route('/upstream', async route => {
        const response = await route.fetch();
        await route.fulfill({ response, status: 203, body: '', contentType: 'text/plain' });
      }, { times: 1 });
      expect(await fetchResponse('/upstream')).toEqual([203, 'original', 'yes', 'gzip', '${compressed.length}', 'text/plain', '']);
    });
    test('request overrides, retries and nonterminal fetch', async ({ page }) => {
      await page.goto('/document');
      await page.route('/fetch', async route => {
        const response = await route.fetch({ url: '/echo', method: 'PUT', headers: {
          'X-Custom': 'override', 'Content-Length': '999', ':authority': 'ignored',
        }, postData: new Uint8Array([0, 255, 128]) });
        const { cookie, ...echo } = await response.json();
        expect(cookie).toMatch(/(?:^|; )session=from-browser(?:;|$)/);
        expect(echo).toEqual({
          method: 'PUT', body: '00ff80', length: '3', context: 'shared', custom: 'override',
        });
        await route.fulfill({ response });
      });
      expect(await page.evaluate(async () => (await fetch('/fetch')).json().then(body => body.body))).toBe('00ff80');
      await page.route('/echo', async route => route.fulfill({ response: await route.fetch() }));
      await page.route('/echo', route => route.fallback({ postData: new Uint8Array([254, 253]) }), { times: 1 });
      const replay = await page.evaluate(async () => {
        const send = async () => (await fetch('/echo', { method: 'POST', body: new Uint8Array([255, 0, 128]) })).json();
        return [await send(), await send()];
      });
      expect(replay.map(({ body, method, length }) => [body, method, length])).toEqual([
        ['fefd', 'POST', '2'], ['ff0080', 'POST', '3'],
      ]);
      await page.route('/upstream', async route => {
        const redirect = await route.fetch({ url: '/redirect', maxRedirects: 0 });
        expect(redirect.status()).toBe(302);
        await assert.rejects(route.fetch({ url: '/reset', maxRetries: 0 }), { code: 'ECONNRESET' });
        await assert.rejects(route.fetch({ url: '/stall', timeout: 50 }), { name: 'TimeoutError' });
        await route.continue();
      });
      expect(await page.evaluate(async () => (await fetch('/upstream')).json())).toEqual({ upstream: true });
      await page.route('/retry', async route => {
        await route.fulfill({ response: await route.fetch({ url: '/reset', maxRetries: 1 }) });
      });
      expect(await page.evaluate(async () => (await fetch('/retry')).json())).toEqual({ upstream: true });
    });
  `);
  assert.match(stdout, /2 passed, 0 failed, 0 skipped/);
  assert.equal(resetAttempts, 3);
});

test('route validation rejects invalid arguments and reports handler errors during teardown', live, async t => {
  await assert.rejects(run(t, `
    import assert from 'node:assert/strict';
    test('error', async ({ page }) => {
      await assert.rejects(page.route('**/*', () => {}, { times: 0 }), /positive integer/);
      await page.route('**/*', route => route.abort('bad-code'));
      await assert.rejects(page.goto('http://example.invalid'));
    });
  `), error => error.code === 1 && /Unknown error code: bad-code/.test(error.stderr));
});
