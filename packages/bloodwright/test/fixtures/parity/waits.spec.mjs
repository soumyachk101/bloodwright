import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { test } from './server.mjs';

const message = promise => promise.then(() => 'no error', error => error.name + ': ' + error.message);

test('waitForSelector returns the element in the asked state', async ({ page }) => {
  await page.setContent('<p id=now>a</p><p id=now2 hidden>b</p>');
  expect(await (await page.waitForSelector('p')).evaluate(el => el.textContent)).toBe('a');
  expect(await (await page.waitForSelector('#now2', { state: 'attached' })).evaluate(el => el.id)).toBe('now2');
  expect(await page.waitForSelector('#now2', { state: 'hidden' })).toBe(null);
  expect(await page.waitForSelector('#none', { state: 'detached' })).toBe(null);
  await page.evaluate(() => { setTimeout(() => { document.body.innerHTML = '<b id=late>late</b>'; }, 100); });
  expect(await (await page.waitForSelector('#late')).evaluate(el => el.textContent)).toBe('late');
  expect(await message(page.waitForSelector('#none', { timeout: 100 }))).toContain('TimeoutError');
  expect(await message(page.waitForSelector('b', { state: 'gone' }))).toContain('state: expected one of (attached|detached|visible|hidden)');
});

test('waitForSelector follows a navigation and can be strict', async ({ page, url }) => {
  await page.goto(url + '/a');
  const waiting = page.waitForSelector('h1:has-text("B")');
  await page.goto(url + '/b');
  expect(await (await waiting).evaluate(el => el.textContent)).toBe('B');
  await page.setContent('<i>1</i><i>2</i>');
  expect(await message(page.waitForSelector('i', { strict: true }))).toContain('strict mode violation');
});

test('waitForRequest matches a glob, a RegExp and a predicate', async ({ page, url }) => {
  await page.goto(url + '/a');
  for (const match of ['**/echo?x=1', /x=1/, request => request.method() === 'GET' && request.url().includes('echo'), async request => request.url().includes('echo')]) {
    const [request] = await Promise.all([page.waitForRequest(match), page.evaluate(() => { void fetch('/echo?x=1'); })]);
    expect(request.url()).toBe(url + '/echo?x=1');
  }
  expect(await message(page.waitForRequest('**/never', { timeout: 50 }))).toContain('TimeoutError');
});

test('waitForNavigation returns the response of the new document', async ({ page, url }) => {
  await page.goto(url + '/a');
  const [response] = await Promise.all([page.waitForNavigation(), page.click('a')]);
  expect([response.url(), response.status()]).toEqual([url + '/b', 200]);
  const [redirected] = await Promise.all([page.waitForNavigation({ url: '**/a' }), page.evaluate(() => { location.href = '/redirect'; })]);
  expect(redirected.url()).toBe(url + '/a');
});

test('waitForNavigation resolves with null for a move within the document', async ({ page, url }) => {
  await page.goto(url + '/a');
  const [anchor] = await Promise.all([page.waitForNavigation(), page.evaluate(() => { location.hash = 'x'; })]);
  expect(anchor).toBe(null);
  const [pushed] = await Promise.all([page.waitForNavigation({ url: /pushed$/ }), page.evaluate(() => { history.pushState({}, '', '/pushed'); })]);
  expect(pushed).toBe(null);
});

test('waitForNavigation fails when the navigation fails', async ({ page, url }) => {
  await page.goto(url + '/a');
  const waiting = message(page.waitForNavigation());
  await page.evaluate(() => { location.href = 'http://localhost:1/'; });
  expect(await waiting).toContain('net::ERR_');
});

test('waitForNavigation times out and checks its options', async ({ page, url }) => {
  await page.goto(url + '/a');
  expect(await message(page.waitForNavigation({ timeout: 50 }))).toContain('TimeoutError');
  expect(await message(page.waitForNavigation({ waitUntil: 'never' }))).toContain('waitUntil: expected one of (load|domcontentloaded|networkidle|commit)');
});

test('goBack and goForward return the response, or null when there is none', async ({ page, url }) => {
  await page.goto(url + '/a');
  await page.goto(url + '/b');
  const back = await page.goBack();
  expect([back.url(), back.status()]).toEqual([url + '/a', 200]);
  const forward = await page.goForward({ waitUntil: 'commit' });
  expect([forward.url(), forward.status()]).toEqual([url + '/b', 200]);
  // Playwright can fail to read the history while Chrome still changes pages after a commit.
  await page.waitForLoadState();
  expect(await page.goForward()).toBe(null);
  await page.goto(url + '/b#x');
  expect(await page.goBack()).toBe(null);
  expect(await message(page.goBack({ waitUntil: 'never' }))).toContain('waitUntil: expected one of (load|domcontentloaded|networkidle|commit)');
});

test('goto waits until the asked state', async ({ page, url }) => {
  await page.route('**/with-slow-image', route => route.fulfill({ contentType: 'text/html', body: '<h1>x</h1><img src="/slow?ms=1500">' }));
  for (const waitUntil of ['commit', 'domcontentloaded']) {
    const started = Date.now();
    const response = await page.goto(url + '/with-slow-image', { waitUntil });
    expect(response.status()).toBe(200);
    expect(Date.now() - started).toBeLessThan(1_200);
  }
  await page.goto(url + '/with-slow-image', { waitUntil: 'networkidle' });
  expect(await page.evaluate(() => document.readyState)).toBe('complete');
  expect(await message(page.goto(url + '/a', { waitUntil: 'never' }))).toContain('waitUntil: expected one of');
});

test('goto sends the referer', async ({ page, url }) => {
  await page.goto(url + '/echo', { referer: 'http://from.test/x' });
  expect(JSON.parse(await page.textContent('body')).referer).toBe('http://from.test/x');
  await page.goto(url + '/a', { referer: 'http://from.test/x' });
  expect(await page.evaluate(() => document.referrer)).toBe('http://from.test/x');
  await page.setExtraHTTPHeaders({ Referer: 'http://header.test/' });
  await page.goto(url + '/a');
  expect(await page.evaluate(() => document.referrer)).toBe('http://header.test/');
  expect(await message(page.goto(url + '/a', { referer: 'http://from.test/x' }))).toContain('"referer" is already specified as extra HTTP header');
});

test('addScriptTag adds a script from a URL, a file or text', async ({ page, url }) => {
  await page.goto(url + '/a');
  const element = await page.addScriptTag({ url: url + '/script.js' });
  expect(await element.evaluate(script => script.tagName)).toBe('SCRIPT');
  expect(await page.evaluate(() => window.fromUrl)).toBe(1);
  await page.addScriptTag({ content: 'window.fromText = 2' });
  const path = join(await mkdtemp(join(tmpdir(), 'script-tag-')), 'file.js');
  await writeFile(path, 'window.fromPath = 3; window.trace = new Error().stack');
  await page.addScriptTag({ path });
  expect(await page.evaluate(() => [window.fromText, window.fromPath, window.trace.includes('file.js')])).toEqual([2, 3, true]);
  await page.addScriptTag({ content: 'window.isModule = true', type: 'module' });
  await page.waitForFunction(() => window.isModule);
  expect(await message(page.addScriptTag({ url: url + '/missing.js' }))).toContain('Failed to load script at ' + url + '/missing.js');
  expect(await message(page.addScriptTag())).toContain('Provide an object with a `url`, `path` or `content` property');
});

test('addScriptTag reports a Content Security Policy error', async ({ page, url }) => {
  await page.route('**/csp', route => route.fulfill({ contentType: 'text/html', headers: { 'content-security-policy': "script-src 'self'" }, body: 'x' }));
  await page.goto(url + '/csp');
  expect(await message(page.addScriptTag({ content: 'window.x = 1' }))).toContain('Content Security Policy');
  expect(await message(page.addScriptTag({ url: url.replace('localhost', '127.0.0.1') + '/script.js' }))).toContain('Content Security Policy');
});

test('an exposed function works in every frame and after navigation', async ({ page, url }) => {
  await page.goto(url + '/frame');
  await page.exposeFunction('add', async (a, b) => a + b);
  expect(await page.evaluate(() => window.add(1, 2))).toBe(3);
  const kid = page.frames()[1];
  expect(await kid.evaluate(() => window.add(3, 4))).toBe(7);
  await page.goto(url + '/b');
  expect(await page.evaluate(() => window.add(5, 6))).toBe(11);
  expect(await message(page.exposeFunction('add', () => {}))).toContain('Function "add" has been already registered');
});

test('an exposed function copies rich values and errors', async ({ page, url }) => {
  await page.goto(url + '/a');
  const seen = [];
  await page.exposeFunction('swap', (...args) => { seen.push(...args); return { at: new Date(5), map: [undefined, NaN] }; });
  await page.exposeFunction('fail', () => { throw new TypeError('nope'); });
  await page.exposeFunction('failNull', () => { throw null; });
  const result = await page.evaluate(async () => {
    const value = await window.swap(new Date(9), /a/g, undefined, -0);
    return [value.at instanceof Date && value.at.getTime(), value.map];
  });
  expect(result).toEqual([5, [undefined, NaN]]);
  expect([seen[0].getTime(), String(seen[1]), seen[2], Object.is(seen[3], -0)]).toEqual([9, '/a/g', undefined, true]);
  expect(await page.evaluate(() => window.fail().catch(error => [error.name, error.message, error instanceof Error]))).toEqual(['TypeError', 'nope', true]);
  expect(await page.evaluate(() => window.failNull().then(() => 'no', error => error))).toBe(null);
});

test('exposeBinding gives the source, also in a frame from another site', async ({ page, context, url }) => {
  const sources = [];
  await page.goto(url + '/a');
  await page.exposeBinding('who', source => { sources.push(source); return source.frame.url(); });
  const other = url.replace('localhost', '127.0.0.1') + '/b';
  await page.setContent(`<iframe src="${other}"></iframe>`);
  await page.frameLocator('iframe').locator('h1').waitFor();
  const kid = page.frames()[1];
  expect(await kid.evaluate(() => window.who())).toBe(other);
  expect([sources[0].page === page, sources[0].context === context, sources[0].frame === kid]).toEqual([true, true, true]);
});

test('an init script runs in a frame from another site', async ({ page, url }) => {
  await page.addInitScript(() => { window.early = location.pathname; });
  await page.goto(url + '/a');
  await page.setContent(`<iframe src="${url.replace('localhost', '127.0.0.1')}/b"></iframe>`);
  await page.frameLocator('iframe').locator('h1').waitFor();
  expect(await page.frames()[1].evaluate(() => window.early)).toBe('/b');
});

test('a context exposes functions to its pages and popups', async ({ page, context, url }) => {
  await page.goto(url + '/a');
  await context.exposeFunction('twice', value => value * 2);
  await context.exposeBinding('where', ({ page }) => page.url());
  expect(await page.evaluate(() => window.twice(4))).toBe(8);
  const second = await context.newPage();
  await second.goto(url + '/b');
  expect(await second.evaluate(() => window.where())).toBe(url + '/b');
  const [popup] = await Promise.all([page.waitForEvent('popup'), page.evaluate(() => { window.open('/b'); })]);
  expect(await popup.evaluate(() => window.twice(5))).toBe(10);
  expect(await message(page.exposeFunction('twice', () => {}))).toContain('Function "twice" has been already registered in the browser context');
  await page.exposeFunction('mine', () => {});
  expect(await message(context.exposeFunction('mine', () => {}))).toContain('Function "mine" has been already registered in one of the pages');
});

test('an exposed function and an init script can be removed', async ({ page, context, url }) => {
  await page.goto(url + '/a');
  const removals = [await page.exposeFunction('one', () => 1), await context.exposeFunction('two', () => 2),
    await page.addInitScript(() => { window.three = 3; }), await context.addInitScript(() => { window.four = 4; })];
  await page.reload();
  expect(await page.evaluate(() => [typeof one, typeof two, typeof three, typeof four])).toEqual(['function', 'function', 'number', 'number']);
  for (const removal of removals) await removal.dispose();
  await page.reload();
  expect(await page.evaluate(() => [typeof one, typeof two, typeof three, typeof four])).toEqual(['undefined', 'undefined', 'undefined', 'undefined']);
});

const overlay = '<button onclick="window.clicked = true">go</button><div id=veil style="position:fixed;inset:0;background:#fff"><b onclick="veil.remove()">close</b></div>';

test('a locator handler clears what blocks an action', async ({ page }) => {
  await page.setContent(overlay);
  let calls = 0;
  await page.addLocatorHandler(page.locator('#veil'), async locator => { calls++; await locator.locator('b').click(); });
  await page.locator('button').click();
  expect([calls, await page.evaluate(() => window.clicked)]).toEqual([1, true]);
  await page.locator('button').click();
  expect(calls).toBe(1);
});

test('a locator handler runs for assertions, and can be limited or removed', async ({ page }) => {
  await page.setContent(overlay);
  let calls = 0;
  const hide = async () => { calls++; await page.evaluate(() => { document.querySelector('#veil').style.display = 'none'; }); };
  const show = () => page.evaluate(() => { document.querySelector('#veil').style.display = ''; });
  await page.addLocatorHandler(page.locator('#veil'), hide, { times: 2 });
  await expect(page.locator('button')).toBeVisible();
  expect(calls).toBe(1);
  await show();
  await page.locator('button').waitFor();
  expect(calls).toBe(2);
  await show();
  await expect(page.locator('button')).toBeVisible();
  expect(calls).toBe(2);
  await page.addLocatorHandler(page.locator('#veil'), hide);
  await page.removeLocatorHandler(page.locator('#veil'));
  expect(await message(page.locator('button').click({ timeout: 300 }))).toContain('TimeoutError');
  expect(calls).toBe(2);
});

test('a forced action does not run locator handlers', async ({ page }) => {
  await page.setContent(overlay);
  let calls = 0;
  await page.addLocatorHandler(page.locator('#veil'), async () => { calls++; });
  await page.locator('button').click({ force: true, timeout: 2_000 });
  expect(calls).toBe(0);
});

test('a locator handler waits for its locator to hide unless told not to', async ({ page }) => {
  await page.setContent(overlay);
  let calls = 0;
  await page.addLocatorHandler(page.locator('#veil'), async () => {
    calls++;
    await page.evaluate(() => { setTimeout(() => { document.querySelector('#veil').style.display = 'none'; }, 300); });
  });
  await page.locator('button').click();
  expect(calls).toBe(1);
  await page.removeLocatorHandler(page.locator('#veil'));
  await page.evaluate(() => { document.querySelector('#veil').style.display = ''; });
  await page.addLocatorHandler(page.locator('#veil'), async () => { calls++; }, { noWaitAfter: true, times: 1 });
  await expect(page.locator('button')).toBeVisible();
  expect(calls).toBe(2);
});

test('physical keys follow the US layout', async ({ page }) => {
  await page.setContent('<input><script>seen = []; addEventListener("keydown", e => seen.push([e.key, e.code, e.location, e.keyCode, e.shiftKey]))</script>');
  await page.focus('input');
  for (const key of ['KeyA', 'Digit1', 'Shift+KeyB', 'Shift+Digit2', 'NumpadAdd', 'Numpad4', 'Shift+Numpad4', 'NumpadEnter', 'Backquote', 'ContextMenu', 'CapsLock']) await page.keyboard.press(key);
  await page.keyboard.down('ShiftRight');
  await page.keyboard.press('KeyC');
  await page.keyboard.up('ShiftRight');
  await page.keyboard.press('KeyD');
  expect(await page.inputValue('input')).toBe('a1B@4`Cd+');
  const seen = (await page.evaluate(() => window.seen)).filter(([key]) => key !== 'Shift').map(entry => entry.join(' '));
  expect(seen).toEqual(['a KeyA 0 65 false', '1 Digit1 0 49 false', 'B KeyB 0 66 true', '@ Digit2 0 50 true', '+ NumpadAdd 3 107 false',
    'ArrowLeft Numpad4 3 37 false', '4 Numpad4 3 100 true', 'Enter NumpadEnter 3 13 false', '` Backquote 0 192 false',
    'ContextMenu ContextMenu 0 93 false', 'CapsLock CapsLock 0 20 false', 'C KeyC 0 67 true', 'd KeyD 0 68 false']);
});

test('emulateMedia sets forced colors and contrast', async ({ page }) => {
  const matches = query => page.evaluate(query => matchMedia(query).matches, query);
  await page.emulateMedia({ forcedColors: 'active', contrast: 'more' });
  expect([await matches('(forced-colors: active)'), await matches('(prefers-contrast: more)')]).toEqual([true, true]);
  await page.emulateMedia({ forcedColors: 'none' });
  expect([await matches('(forced-colors: active)'), await matches('(prefers-contrast: more)')]).toEqual([false, true]);
  await page.emulateMedia({ contrast: null });
  expect(await matches('(prefers-contrast: more)')).toBe(false);
});
