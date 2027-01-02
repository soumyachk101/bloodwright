import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { request } from '../runner.js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const chrome = process.env.BLOODWRIGHT_TEST_CHROME;
const live = { skip: !chrome && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 40_000 };

async function serve(t) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/redirect') {
      res.writeHead(302, { location: '/echo', 'set-cookie': ['session=updated; Path=/; HttpOnly', 'filtered=1; Path=/echo'] });
    } else if (url.pathname === '/loop') {
      res.writeHead(302, { location: '/loop' });
    } else if (url.pathname === '/missing') {
      res.writeHead(404, { 'content-type': 'text/html' });
      return res.end('Not found');
    } else if (url.pathname === '/navigate') {
      res.writeHead(302, { location: '/document' });
    } else if (url.pathname === '/document') {
      res.writeHead(201, { 'content-type': 'text/html', 'x-test-header': 'document' });
      return res.end('{"document":true}');
    } else if (url.pathname === '/deferred-document') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<script defer src="/defer.js"></script>');
    } else if (url.pathname === '/defer.js') {
      await delay(750);
      res.writeHead(200, { 'content-type': 'application/javascript' });
      return res.end('window.deferredComplete = true;');
    } else if (url.pathname === '/delayed') {
      await delay(200);
      return res.end('done');
    } else if (url.pathname === '/delayed.css') {
      await delay(200);
      res.writeHead(200, { 'content-type': 'text/css' });
      return res.end('#target { color: rgb(7, 8, 9); }');
    } else {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
      return res.end(gzipSync(JSON.stringify({
        method: req.method, params: [...url.searchParams], headers: req.headers, body: Buffer.concat(chunks).toString(),
      })));
    }
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.close(); server.closeAllConnections(); await once(server, 'close'); });
  return 'http://127.0.0.1:' + server.address().port;
}

async function spec(t, source, baseURL = '', args = []) {
  const dir = await mkdtemp(join(tmpdir(), 'bloodwright-runner-compat-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'compat.spec.mjs');
  await writeFile(file, source.replaceAll('TEST_SERVER_URL', baseURL));
  return exec(process.execPath, [cli, 'test', '--reporter', 'summary', file, '--workers', '1',
    ...(chrome ? ['--executable-path', chrome] : []), ...args], { timeout: 30_000 });
}

test('standalone request sends payloads, follows redirects, persists cookies, and releases bodies', async t => {
  const baseURL = await serve(t);
  const ctx = await request.newContext({ baseURL, extraHTTPHeaders: { 'X-Client': 'default' } });
  t.after(() => ctx.dispose());
  assert.deepEqual(await ctx.storageState(), { cookies: [], origins: [] });
  const redirect = await ctx.get('/redirect', { maxRedirects: 0 });
  assert.equal(redirect.ok(), false);
  assert.equal(redirect.status(), 302);
  assert.equal(redirect.statusText(), 'Found');
  assert.equal(redirect.headers().location, '/echo');
  assert.equal(redirect.headersArray().filter(({ name }) => name.toLowerCase() === 'set-cookie').length, 2);
  const followed = await ctx.get('/redirect');
  assert.equal(followed.url(), baseURL + '/echo');
  assert.equal(followed.ok(), true);
  assert.match((await followed.json()).headers.cookie, /filtered=1; session=updated/);
  const json = await ctx.post('/echo?key=start', { headers: { 'x-client': 'override' },
    params: new URLSearchParams('key=one&key=two'), data: { active: true } });
  const echo = await json.json();
  assert.deepEqual(echo.params, [['key', 'start'], ['key', 'one'], ['key', 'two']]);
  assert.equal(echo.headers['x-client'], 'override');
  assert.equal(echo.headers['content-type'], 'application/json');
  assert.equal(echo.body, '{"active":true}');
  assert.equal((await ctx.put('/echo', { data: Buffer.from('buffer') }).then(r => r.json())).body, 'buffer');
  assert.equal((await ctx.delete('/echo', { data: 'string' }).then(r => r.json())).body, 'string');
  const form = await ctx.patch('/echo', { form: { search: 'a b' } }).then(r => r.json());
  assert.equal(form.headers['content-type'], 'application/x-www-form-urlencoded');
  assert.equal(form.body, 'search=a+b');
  const multi = await ctx.post('/echo', { multipart: { attachment: {
    name: 'file.txt', mimeType: 'text/plain', buffer: Buffer.from('contents'),
  } } }).then(r => r.json());
  assert.match(multi.headers['content-type'], /multipart\/form-data; boundary=/);
  assert.match(multi.body, /name="attachment"; filename="file\.txt"\r\nContent-Type: text\/plain\r\n\r\ncontents/);
  assert.equal(await (await ctx.head('/echo')).text(), '');
  assert.equal((await ctx.fetch('/echo', { method: 'OPTIONS' }).then(r => r.json())).method, 'OPTIONS');
  assert.equal((await ctx.get('/missing')).status(), 404);
  await assert.rejects(ctx.get('/missing', { failOnStatusCode: true }), /404/);
  await assert.rejects(ctx.get('/loop', { maxRedirects: 1 }), /redirect count/i);
  await assert.rejects(ctx.get('/delayed', { timeout: 10 }), { name: 'TimeoutError' });
  await assert.rejects(ctx.post('/echo', { data: '', form: {} }), /only one/);
  const dir = await mkdtemp(join(tmpdir(), 'bloodwright-request-state-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.json');
  const state = await ctx.storageState({ path });
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), state);
  const restored = await request.newContext({ baseURL, storageState: path });
  t.after(() => restored.dispose());
  assert.equal((await restored.get('/other').then(r => r.json())).headers.cookie, 'session=updated');
  await json.dispose();
  await assert.rejects(json.body(), /disposed/);
  await ctx.dispose();
  await assert.rejects(followed.text(), /disposed/);
  await assert.rejects(ctx.get('/echo'), /disposed/);
});

test('request is an import and an isolated, browser-free fixture', async t => {
  const { stdout } = await spec(t, `
    import assert from 'node:assert/strict';
    import { request, test, expect } from '@playwright/test';
    test.use({ baseURL: 'TEST_SERVER_URL', extraHTTPHeaders: { 'X-Scoped': 'yes' } });
    let previous;
    test.beforeEach(({ request }) => { previous ??= request; });
    test('standalone and fixture', async ({ request: fixture }) => {
      expect(fixture).toBe(previous);
      const independent = await request.newContext({ baseURL: 'TEST_SERVER_URL' });
      await fixture.get('/redirect', { maxRedirects: 0 });
      const { headers } = await fixture.get('/echo').then(r => r.json());
      expect(headers.cookie).toMatch(/session=updated/);
      expect(headers['x-scoped']).toBe('yes');
      expect((await independent.storageState()).cookies).toEqual([]);
      await independent.dispose();
    });
    test('fresh fixture', async ({ request }) => {
      await assert.rejects(previous.get('/echo'), /disposed/);
      expect((await request.storageState()).cookies).toEqual([]);
    });
  `, await serve(t));
  assert.match(stdout, /2 passed, 0 failed, 0 skipped/);
});

test('browser context request shares live cookies and supports selective clearing', live, async t => {
  const { stdout } = await spec(t, `
    import assert from 'node:assert/strict';
    import { expect, test } from '@playwright/test';
    const baseURL = 'TEST_SERVER_URL';
    const storageState = { cookies: [{ name: 'session', value: 'initial', domain: '127.0.0.1',
      path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' }] };
    test.use({ baseURL, storageState });
    test('shares cookies', async ({ browser, request }) => {
      expect((await request.get('/echo').then(r => r.json())).headers.cookie).toBe('session=initial');
      const context = await browser.newContext({ baseURL, storageState, extraHTTPHeaders: { 'X-Browser': 'shared' } });
      const tab = await context.newPage();
      await tab.goto('/document');
      await tab.evaluate(() => { document.cookie = 'browser=1; Path=/'; });
      const headers = (await context.request.get('/echo').then(r => r.json())).headers;
      expect(headers['x-browser']).toBe('shared');
      expect(headers.cookie).toMatch(/session=initial/);
      expect(headers.cookie).toMatch(/browser=1/);
      expect((await context.request.get('/redirect', { maxRedirects: 0 })).status()).toBe(302);
      expect((await context.storageState()).cookies.find(c => c.name === 'session').value).toBe('updated');
      expect((await request.storageState()).cookies[0].value).toBe('initial');
      await context.clearCookies({ name: /session/g, domain: '127.0.0.1', path: '/wrong' });
      expect((await context.storageState()).cookies).toHaveLength(3);
      await context.clearCookies({ name: /session/g, domain: '127.0.0.1', path: '/' });
      expect((await context.request.storageState()).cookies.map(c => c.name).sort()).toEqual(['browser', 'filtered']);
      await context.clearCookies();
      expect((await context.storageState()).cookies).toEqual([]);
      const bound = context.request;
      await context.close();
      await assert.rejects(bound.get('/echo'), /disposed/);
    });
  `, await serve(t));
  assert.match(stdout, /1 passed, 0 failed, 0 skipped/);
});

test('navigation responses, load states, locators, page actions, and matchers', live, async t => {
  const { stdout } = await spec(t, `
    import assert from 'node:assert/strict';
    import { once } from 'node:events';
    import { test, expect } from '@playwright/test';
    const baseURL = 'TEST_SERVER_URL';
    test('navigation and locators', async ({ page, context }) => {
      const response = await page.goto(baseURL + '/navigate');
      expect(response.url()).toBe(baseURL + '/document');
      expect(response.status()).toBe(201);
      expect(response.statusText()).toBe('Created');
      expect(response.ok()).toBeTruthy();
      expect(response.headers()['x-test-header']).toBe('document');
      expect((await response.allHeaders())['content-type']).toContain('text/html');
      expect(await response.headerValue('X-Test-Header')).toBe('document');
      expect(await response.headerValue('missing')).toBeNull();
      expect(await response.text()).toBe('{"document":true}');
      expect(await response.body()).toStrictEqual(Buffer.from('{"document":true}'));
      expect(await response.json()).toStrictEqual({ document: true });
      expect((await page.reload()).status()).toBe(201);
      expect(await page.goto(baseURL + '/document#anchor')).toBeNull();
      const frame = once(page, 'framenavigated');
      await page.send('Page.navigate', { url: baseURL + '/deferred-document' });
      await frame;
      await page.waitForLoadState('domcontentloaded');
      expect(await page.evaluate(() => window.deferredComplete)).toBeTruthy();
      expect((await page.goto(baseURL + '/missing')).ok()).toBeFalsy();
      await page.waitForLoadState();
      await page.waitForLoadState('domcontentloaded');
      await page.evaluate(() => { void fetch('/delayed'); });
      await assert.rejects(page.waitForLoadState('networkidle', { timeout: 30 }), /load state: networkidle/);
      await page.waitForLoadState('networkidle', { timeout: 4_000 });
      await page.waitForLoadState('networkidle', { timeout: 150 });
      await assert.rejects(page.waitForLoadState('invalid'), /Unknown load state/);
      await page.setContent('<input id="active"><textarea readonly></textarea><div style="height:3000px"></div><button onclick="this.textContent = document.querySelector(\\'#active\\').value">Go</button>');
      const input = page.locator('#active');
      const field = page.locator('textarea').or(input).or(input);
      expect(await field.count()).toBeLessThanOrEqual(2);
      expect(await field.evaluateAll(async (els, suffix) => els.map(el => el.tagName + suffix), '!')).toEqual(['INPUT!', 'TEXTAREA!']);
      expect(await page.locator('aside').evaluateAll(els => els.length)).toBe(0);
      await assert.rejects(field.evaluateAll(() => { throw new Error('browser error'); }), /browser error/);
      const other = await context.newPage();
      expect(() => input.or(other.locator('input'))).toThrow(/same frame/);
      await other.close();
      await expect(field.first()).toBeEditable();
      await expect(field.last()).not.toBeEditable();
      await expect(field.last()).toBeEditable({ editable: false });
      await assert.rejects(expect(field).toBeEditable(), /strict mode violation/);
      await assert.rejects(expect(page.locator('aside')).toBeEditable({ timeout: 30 }), /toBeEditable/);
      await page.fill('#active', 'done');
      const button = page.locator('button');
      await button.scrollIntoViewIfNeeded();
      expect(await page.evaluate(() => scrollY)).toBeGreaterThan(0);
      await assert.rejects(page.locator('aside').scrollIntoViewIfNeeded({ timeout: 30 }), /element not found/);
      await page.click('button');
      await expect(button).toHaveText('done');
      expect(null).toBeDefined();
      expect(undefined).toBeUndefined();
      expect(NaN).toBeNaN();
      expect(new TypeError()).toBeInstanceOf(Error);
      expect({ a: undefined }).not.toStrictEqual({});
      expect(() => { throw new TypeError('mismatch'); }).toThrow(TypeError);
      expect(() => { throw new Error('text'); }).toThrow(new Error('text'));
      expect(() => 5).not.toThrow();
      expect(() => expect(3).toBeLessThanOrEqual(2)).toThrow(/toBeLessThanOrEqual/);
    });
  `, await serve(t));
  assert.match(stdout, /1 passed, 0 failed, 0 skipped/);
});

test('page.addStyleTag loads inline, local, and remote styles and returns the inserted element', live, async t => {
  const { stdout } = await spec(t, `
    import assert from 'node:assert/strict';
    import { writeFile } from 'node:fs/promises';
    import { join } from 'node:path';
    import { test, expect } from '@playwright/test';
    test('styles', async ({ page }) => {
      await page.goto('TEST_SERVER_URL/missing');
      await page.setContent('<div id="target">Styled</div>');
      const color = () => page.locator('#target').evaluate(element => getComputedStyle(element).color);
      const style = await page.addStyleTag({ content: '#target { color: rgb(1, 2, 3); }' });
      expect(await color()).toBe('rgb(1, 2, 3)');
      expect(await style.evaluate(element => element.localName)).toBe('style');
      await style.dispose();
      await assert.rejects(style.evaluate(element => element.localName), /disposed/);
      expect(await color()).toBe('rgb(1, 2, 3)');

      const path = join(import.meta.dirname, 'local.css');
      await writeFile(path, '#target { color: rgb(4, 5, 6); }');
      const local = await page.addStyleTag({ path });
      expect(await color()).toBe('rgb(4, 5, 6)');
      expect(await local.evaluate(element => element.textContent)).toContain('sourceURL=' + path);

      const link = await page.addStyleTag({ url: '/delayed.css' });
      expect(await color()).toBe('rgb(7, 8, 9)');
      expect(await link.evaluate(element => [element.localName, element.rel])).toEqual(['link', 'stylesheet']);
      await assert.rejects(page.addStyleTag({ content: '' }), /url.*path.*content/);
      await assert.rejects(page.addStyleTag({ path: path + '.missing' }), /ENOENT/);
      await assert.rejects(page.addStyleTag({ url: '/missing' }), /Failed to load stylesheet/);
    });
  `, await serve(t));
  assert.match(stdout, /1 passed, 0 failed, 0 skipped/);
});

test('locator.innerHTML waits for one attached element and returns unmodified markup', live, async t => {
  const { stdout } = await spec(t, `
    import assert from 'node:assert/strict';
    import { test, expect } from '@playwright/test';
    test('innerHTML', async ({ page }) => {
      await page.setContent('<div class="empty"></div>');
      await page.evaluate(() => {
        setTimeout(() => document.body.insertAdjacentHTML('beforeend', '<div class="later"><b>raw</b> &amp; text</div>'), 50);
      });
      expect(await page.locator('.later').innerHTML({ timeout: 1000 })).toBe('<b>raw</b> &amp; text');
      expect(await page.locator('.empty').innerHTML()).toBe('');
      await assert.rejects(page.locator('div').innerHTML(), /strict mode violation/);
      await assert.rejects(page.locator('aside').innerHTML({ timeout: 30 }), /element not found/);
    });
  `);
  assert.match(stdout, /1 passed, 0 failed, 0 skipped/);
});

test('page and locator evaluation serialize nested DOMRect and DOMRectReadOnly values', live, async t => {
  const { stdout } = await spec(t, `
    import assert from 'node:assert/strict';
    import { test } from '@playwright/test';
    test('rectangles', async ({ page }) => {
      await page.setContent('<div style="position:absolute;left:10px;top:20px;width:30px;height:40px"></div>');
      const locator = page.locator('div');
      const rect = { x: 10, y: 20, width: 30, height: 40, top: 20, right: 40, bottom: 60, left: 10 };
      assert.deepEqual(await page.evaluate(async () => {
        const box = document.querySelector('div').getBoundingClientRect();
        return { boxes: [box, DOMRectReadOnly.fromRect(box)], empty: [] };
      }), { boxes: [rect, rect], empty: [] });
      assert.deepEqual(await locator.evaluate(async element => ({
        box: DOMRectReadOnly.fromRect(element.getBoundingClientRect()),
      })), { box: rect });
      assert.deepEqual(await locator.evaluateAll(elements => elements.map(element => element.getBoundingClientRect())), [rect]);
      assert.deepEqual(await page.evaluate('document.querySelector("div").getBoundingClientRect()'), rect);
      assert.equal(await page.evaluate(() => undefined), undefined);
      await assert.rejects(page.evaluate(async () => { throw new Error('evaluation failed'); }), /evaluation failed/);
    });
  `);
  assert.match(stdout, /1 passed, 0 failed, 0 skipped/);
});

test('setTimeout replaces the active deadline and updates only the active test info', async t => {
  await assert.rejects(spec(t, `
    import { test, expect } from '@playwright/test';
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    test('extended', async ({}, info) => {
      test.setTimeout(0);
      expect(info.timeout).toBe(0);
      await delay(180);
      test.setTimeout(1_000);
      expect(info.timeout).toBe(1_000);
      await delay(30);
    });
    test('shortened', async ({}, info) => {
      expect(info.timeout).toBe(150);
      test.setTimeout(20);
      expect(info.timeout).toBe(20);
      await delay(300);
    });
    test('next', ({}, info) => expect(info.timeout).toBe(150));
  `, '', ['--timeout', '150']), error => {
    assert.match(error.stderr, /Test timeout of 20ms exceeded/);
    assert.match(error.stdout, /2 passed, 1 failed, 0 skipped/);
    return true;
  });
});
