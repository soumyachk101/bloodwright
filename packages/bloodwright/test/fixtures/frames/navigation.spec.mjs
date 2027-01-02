import { createServer } from 'node:http';
import { expect, test } from '@playwright/test';

let server, local, other;
test.beforeAll(async () => {
  server = createServer((request, response) => {
    const { pathname } = new URL(request.url, 'http://localhost');
    if (pathname === '/slow.png') return void setTimeout(() => response.end(), 400);
    response.setHeader('content-type', pathname === '/s.js' ? 'text/javascript' : 'text/html');
    if (pathname === '/csp') response.setHeader('content-security-policy', "script-src 'self'");
    if (pathname === '/top') return void response.end('<iframe name=kid src="/a"></iframe>');
    if (pathname === '/s.js') return void response.end('window.fromUrl = 1');
    response.statusCode = pathname === '/missing' ? 404 : 200;
    response.end(`<title>${pathname}</title><p>${request.headers.referer ?? ''}</p>` + (pathname === '/slow' ? '<img src="/slow.png">' : ''));
  });
  await new Promise(resolve => server.listen(0, resolve));
  local = 'http://127.0.0.1:' + server.address().port;
  other = 'http://localhost:' + server.address().port;
});
test.afterAll(() => server.close());

async function kid(page) {
  await page.goto(local + '/top');
  return page.mainFrame().childFrames()[0];
}
const failure = promise => promise.then(() => { throw new Error('Expected a failure'); }, error => error);

test('a child frame navigates within and across sites', async ({ page }) => {
  const frame = await kid(page);
  for (const url of [local + '/b', other + '/b', other + '/c']) {
    const response = await frame.goto(url);
    expect(response.status()).toBe(200);
    expect(response.url()).toBe(url);
    expect(await response.text()).toContain('<title>');
    expect(frame.url()).toBe(url);
    expect(await frame.title()).toBe(new URL(url).pathname);
  }
  expect((await frame.goto(other + '/missing')).status()).toBe(404);
  expect(await frame.goto(other + '/missing#part')).toBeNull();
  expect(page.url()).toBe(local + '/top');
  expect(page.mainFrame().childFrames()).toEqual([frame]);
});

test('a frame waits for the state that was asked for', async ({ page }) => {
  const frame = await kid(page);
  for (const target of [frame, page.mainFrame()]) {
    const complete = () => target.evaluate(() => document.readyState === 'complete');
    await target.goto(local + '/slow', { waitUntil: 'domcontentloaded' });
    expect(await complete()).toBe(false);
    await target.waitForLoadState();
    expect(await complete()).toBe(true);
    await target.waitForLoadState('networkidle');
    if (target === frame) continue;
    await target.goto(local + '/a', { referer: local + '/from' });
    expect(await target.textContent('p')).toBe(local + '/from');
  }
  expect((await failure(page.mainFrame().goto(local + '/a', { waitUntil: 'never' }))).message).toMatch(/waitUntil: expected one of/);
});

test('a frame waits for navigations and URLs', async ({ page }) => {
  const frame = await kid(page);
  for (const origin of [local, other]) {
    const waiting = frame.waitForNavigation({ url: '**/b' });
    await frame.evaluate(url => { location.href = url; }, origin + '/b');
    expect((await waiting).url()).toBe(origin + '/b');
    await frame.evaluate(url => { setTimeout(() => { location.href = url; }, 50); }, origin + '/c');
    await frame.waitForURL('**/c');
    await frame.waitForURL(/c$/);
    await frame.waitForURL(url => url.pathname === '/c');
    const moved = frame.waitForNavigation();
    await frame.evaluate(() => history.pushState({}, '', '/pushed'));
    expect(await moved).toBeNull();
    expect(frame.url()).toBe(origin + '/pushed');
  }
  expect((await failure(frame.waitForURL('**/never', { timeout: 200 }))).name).toBe('TimeoutError');
});

test('a wait ends when the frame is removed', async ({ page }) => {
  const frame = await kid(page);
  const waiting = failure(frame.waitForNavigation());
  await page.evaluate(() => document.querySelector('iframe').remove());
  expect((await waiting).message).toMatch(/frame was detached/);
});

test('content, scripts and styles', async ({ page }) => {
  const frame = await kid(page);
  for (const target of [page.mainFrame(), page.mainFrame().childFrames()[0]].reverse()) {
    await target.addScriptTag({ url: local + '/s.js' });
    await target.addScriptTag({ content: 'window.inline = 2' });
    expect(await target.evaluate(() => [window.fromUrl, window.inline])).toEqual([1, 2]);
    await target.addStyleTag({ content: 'body { color: rgb(1, 2, 3) }' });
    expect(await target.evaluate(() => getComputedStyle(document.body).color)).toBe('rgb(1, 2, 3)');
    await target.setContent('<!doctype html><p>new</p>');
    expect(await target.content()).toBe('<!DOCTYPE html><html><head></head><body><p>new</p></body></html>');
    expect((await failure(target.addScriptTag({}))).message).toMatch(/Provide an object with/);
  }
  await page.goto(local + '/csp');
  expect((await failure(page.mainFrame().addScriptTag({ content: 'window.inline = 3' }))).message).toMatch(/Content Security Policy/);
});

test('selector queries and waits', async ({ page }) => {
  const frame = await kid(page);
  for (const target of [frame, page.mainFrame()]) {
    await target.setContent('<p>1</p><p>2</p><b hidden>3</b>');
    expect(await (await target.$('p')).evaluate(node => node.textContent)).toBe('1');
    expect(await target.$('i')).toBeNull();
    expect((await failure(target.$('p', { strict: true }))).message).toMatch(/strict mode violation/);
    expect(await target.$$('p')).toHaveLength(2);
    expect(await target.$eval('p', (node, more) => node.textContent + more, 'x')).toBe('1x');
    expect(await target.$$eval('p', nodes => nodes.length)).toBe(2);
    expect((await failure(target.$eval('i', () => 1))).message).toMatch(/Failed to find element matching selector "i"/);
    expect(await target.waitForSelector('b', { state: 'hidden' })).toBeNull();
    expect(await target.waitForSelector('i', { state: 'detached' })).toBeNull();
    expect(await (await target.waitForSelector('b', { state: 'attached' })).evaluate(node => node.textContent)).toBe('3');
    expect((await failure(target.waitForSelector('b', { timeout: 200 }))).name).toBe('TimeoutError');
    expect((await failure(target.waitForSelector('b', { state: 'gone' }))).message).toMatch(/state: expected one of/);
  }
});
