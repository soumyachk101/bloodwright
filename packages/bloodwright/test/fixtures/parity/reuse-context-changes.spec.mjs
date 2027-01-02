import assert from 'node:assert/strict';
import { test } from './server.mjs';

// Whatever a test changes, the next one gets the same page without the change. Playwright leaves permissions, offline mode
// and the context's headers in place, so those tests undo them.
const changes = {
  'an init script': ({ context }) => context.addInitScript(() => { window.changed = true; }),
  'a page init script': ({ page }) => page.addInitScript(() => { window.changed = true; }),
  'an exposed function': ({ context }) => context.exposeFunction('changed', () => 1),
  'a page binding': ({ page }) => page.exposeBinding('changed', () => 1),
  'a second page': ({ context }) => context.newPage(),
  'a popup': async ({ page }) => { await Promise.all([page.waitForEvent('popup'), page.evaluate(() => { window.open('about:blank'); })]); },
  'a permission': async ({ context }) => { await context.grantPermissions(['geolocation']); await context.clearPermissions(); },
  'a location': ({ context }) => context.setGeolocation({ latitude: 1, longitude: 1 }),
  'offline': async ({ context }) => { await context.setOffline(true); await context.setOffline(false); },
  'a route': ({ context }) => context.route('**/*', route => route.fulfill({ body: 'routed' })),
  'a page route': ({ page }) => page.route('**/*', route => route.fulfill({ body: 'routed' })),
  'a stuck route': async ({ page, url }) => {
    const { promise, resolve } = Promise.withResolvers();
    await page.route('**/*', () => resolve());
    await page.evaluate(url => { void fetch(url).catch(() => {}); }, url);
    await promise;
  },
  'headers': async ({ context }) => { await context.setExtraHTTPHeaders({ 'x-changed': '1' }); await context.setExtraHTTPHeaders({}); },
  'media': ({ page }) => page.emulateMedia({ colorScheme: 'dark', media: 'print' }),
  'a viewport': ({ page }) => page.setViewportSize({ width: 300, height: 300 }),
  'an iframe': ({ page, url }) => page.setContent('<iframe src="' + url + '/a"></iframe>'),
  'a data URL': ({ page }) => page.goto('data:text/html,a'),
  'an API request': ({ context, url }) => context.request.get(url),
  'a clock': ({ page }) => page.clock.install({ time: 0 }),
  'a pressed key and button': async ({ page }) => { await page.keyboard.down('Shift'); await page.mouse.down(); },
  'a dialog before leaving': async ({ page, url }) => {
    await page.goto(url + '/a');
    await page.evaluate(() => { onbeforeunload = event => event.preventDefault(); });
    await page.mouse.click(5, 5);
  },
  'nothing': () => {},
};

test.use({ reuseContext: true });
let kept, before = 'the start';
for (const [name, change] of Object.entries({ ...changes, 'the end': () => {} })) {
  test('reuses the page after ' + before + ', then changes ' + name, async ({ context, page, url }) => {
    assert.deepEqual(context.pages(), [page]);
    const session = await context.newCDPSession(page);
    const { targetInfo: { targetId, browserContextId } } = await session.send('Target.getTargetInfo');
    await session.detach();
    assert.deepEqual({ targetId, browserContextId }, kept ??= { targetId, browserContextId });
    assert.equal(page.url(), 'about:blank');

    const response = await page.goto(url + '/a');
    assert.equal((await response.request().allHeaders())['x-changed'], undefined);
    assert.notEqual(await response.text(), 'routed');
    assert.deepEqual(await page.evaluate(async () => ({
      changed: typeof window.changed, size: [innerWidth, innerHeight], dark: matchMedia('(prefers-color-scheme: dark)').matches,
      print: matchMedia('print').matches, online: navigator.onLine, past: Date.now() < 1e12, storage: localStorage.length,
      geolocation: (await navigator.permissions.query({ name: 'geolocation' })).state,
    })), { changed: 'undefined', size: [1280, 720], dark: false, print: false, online: true, past: false, storage: 0, geolocation: 'prompt' });
    assert.deepEqual(await context.cookies(), []);
    await page.evaluate(() => { localStorage.setItem('a', '1'); document.cookie = 'a=1'; });
    await change({ context, page, url });
  });
  before = name;
}

test('keeps the page when only the viewport changes', () => {});
test.describe('another viewport', () => {
  test.use({ viewport: { width: 400, height: 300 } });
  test('has the page and the new viewport', async ({ context, page }) => {
    const session = await context.newCDPSession(page);
    assert.equal((await session.send('Target.getTargetInfo')).targetInfo.targetId, kept.targetId);
    assert.deepEqual(await page.evaluate(() => [innerWidth, innerHeight]), [400, 300]);
  });
});
test.describe('another locale', () => {
  test.use({ locale: 'de-DE' });
  test('gets a new page', async ({ context, page }) => {
    const session = await context.newCDPSession(page);
    assert.notEqual((await session.send('Target.getTargetInfo')).targetInfo.targetId, kept.targetId);
    assert.equal(await page.evaluate(() => navigator.language), 'de-DE');
  });
});
