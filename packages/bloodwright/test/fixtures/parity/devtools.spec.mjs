import { errors, expect, test } from '@playwright/test';
import { createServer } from 'node:http';

let origin, server;
const pages = {
  '/': '<title>t</title><link rel=stylesheet href=/a.css><script src=/a.js></script><p class=used>x</p><iframe src=about:blank></iframe>',
  '/a.css': '.used { color: red } .unused { color: blue }',
  '/a.js': 'function used() { return 1 } function unused() { return 2 } used();',
};
test.beforeAll(async () => {
  server = createServer((request, response) => {
    const type = request.url.endsWith('.css') ? 'text/css' : request.url.endsWith('.js') ? 'text/javascript' : 'text/html';
    response.writeHead(200, { 'content-type': type }).end(pages[request.url] ?? '');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
});
test.afterAll(() => server.close());

test('page sessions send commands, emit events and close', async ({ page, context }) => {
  const session = await context.newCDPSession(page);
  const all = [];
  const requests = [];
  let closed = 0;
  session.on('event', ({ method }) => all.push(method));
  session.on('Network.requestWillBeSent', ({ request }) => requests.push(request.url));
  session.on('close', value => { expect(value).toBe(session); closed++; });
  await session.send('Network.enable');
  await page.goto(origin + '/');
  expect(requests).toContain(origin + '/a.js');
  expect(all).toContain('Network.requestWillBeSent');
  await expect(session.send('Nope.nope')).rejects.toThrow(/Protocol error \(Nope\.nope\): .*wasn't found/);
  await expect(session.send('Runtime.evaluate', { expression: 'new Promise(() => {})', awaitPromise: true }, { timeout: 50 }))
    .rejects.toThrow(errors.TimeoutError);
  await session.detach();
  await expect.poll(() => closed).toBe(1);
  await expect(session.send('Runtime.evaluate', { expression: '1' })).rejects.toThrow('Target page, context or browser has been closed');
  expect(await page.title()).toBe('t');
});

test('a session ends with its page, and only some frames have one', async ({ page, context }) => {
  await page.goto(origin + '/');
  const main = await context.newCDPSession(page.mainFrame());
  expect((await main.send('Runtime.evaluate', { expression: 'document.title' })).result.value).toBe('t');
  await expect(context.newCDPSession(page.frames()[1])).rejects.toThrow('This frame does not have a separate CDP session');
  await expect(context.newCDPSession({})).rejects.toThrow('page: expected Page or Frame');
  const ended = new Promise(resolve => main.on('close', resolve));
  await page.close();
  await ended;
});

test('the browser describes itself and its contexts', async ({ browser, context }) => {
  expect(browser.contexts()).toEqual([context]);
  expect(context.browser()).toBe(browser);
  expect(browser.isConnected()).toBe(true);
  expect(browser.browserType().name()).toBe('chromium');
  const session = await browser.newBrowserCDPSession();
  expect((await session.send('Browser.getVersion')).product).toContain(browser.version());
  await session.detach();
  const opened = [];
  browser.on('context', value => opened.push(value));
  const second = await browser.newContext();
  expect(opened).toEqual([second]);
  expect(browser.contexts()).toEqual([context, second]);
  await second.close();
  expect(browser.contexts()).toEqual([context]);
  await browser.removeAllListeners('context');
  expect(context.backgroundPages()).toEqual([]);
});

test('each test sees one context', async ({ browser, page }) => {
  await page.goto(origin + '/');
  expect(browser.contexts()).toEqual([page.context()]);
});

test('web storage ignores the page overrides', async ({ page }) => {
  await page.goto(origin + '/');
  await page.evaluate(() => { localStorage.setItem('a', '1'); Storage.prototype.getItem = () => 'fake'; });
  expect(await page.localStorage.getItem('a')).toBe('1');
  expect(await page.localStorage.getItem('b')).toBeNull();
  await page.sessionStorage.setItem('k', 'v');
  expect(await page.sessionStorage.items()).toEqual([{ name: 'k', value: 'v' }]);
  await page.localStorage.removeItem('a');
  expect(await page.evaluate(() => localStorage.length)).toBe(0);
  await page.sessionStorage.clear();
  expect(await page.sessionStorage.items()).toEqual([]);
});

test('coverage reports used code', async ({ page }) => {
  await Promise.all([page.coverage.startJSCoverage(), page.coverage.startCSSCoverage()]);
  await expect(page.coverage.startJSCoverage()).rejects.toThrow('JSCoverage is already enabled');
  await page.goto(origin + '/');
  await page.evaluate(() => 1);
  const scripts = await page.coverage.stopJSCoverage();
  expect(scripts.map(({ url, source }) => [url, source])).toEqual([[origin + '/a.js', pages['/a.js']]]);
  expect(scripts[0].functions.find(({ functionName }) => functionName === 'unused').ranges[0].count).toBe(0);
  const styles = await page.coverage.stopCSSCoverage();
  expect(styles).toEqual([{ url: origin + '/a.css', text: pages['/a.css'], ranges: [{ start: 0, end: 20 }] }]);
  expect(await page.coverage.stopJSCoverage()).toEqual([]);
  await page.requestGC();
});

test('a wait that runs out throws the exported TimeoutError', async ({ page }) => {
  const error = await page.locator('z').click({ timeout: 50 }).catch(value => value);
  expect(error).toBeInstanceOf(errors.TimeoutError);
  expect(error.name).toBe('TimeoutError');
  await expect(page.goto('http://127.0.0.1:' + server.address().port + '/', { timeout: 1 })).rejects.toThrow();
});
