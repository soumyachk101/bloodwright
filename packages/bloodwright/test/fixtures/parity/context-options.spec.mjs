import assert from 'node:assert/strict';
import { test } from './server.mjs';

const media = () => ['(prefers-contrast: more)', '(forced-colors: active)', '(prefers-color-scheme: dark)', '(prefers-reduced-motion: reduce)']
  .map(query => matchMedia(query).matches);

test.describe('media', () => {
  test.use({ contrast: 'more', forcedColors: 'active', colorScheme: 'dark', reducedMotion: 'reduce' });
  for (const n of [1, 2]) {
    test('contrast and forced colors apply to every page ' + n, async ({ context, page }) => {
      assert.deepEqual(await page.evaluate(media), [true, true, true, true]);
      assert.deepEqual(await (await context.newPage()).evaluate(media), [true, true, true, true]);
    });
  }
  test.describe('inner', () => {
    test.use({ contrast: 'no-preference', forcedColors: null, colorScheme: 'light', reducedMotion: undefined });
    test('can be overridden', async ({ page }) => assert.deepEqual(await page.evaluate(media), [false, false, false, false]));
  });
});

test('media options work in a context made by hand, and unknown values are refused', async ({ browser, page }) => {
  assert.deepEqual(await page.evaluate(media), [false, false, false, false]);
  const other = await browser.newContext({ contrast: 'more', forcedColors: 'active' });
  assert.deepEqual(await (await other.newPage()).evaluate(media), [true, true, false, false]);
  await other.close();
  await assert.rejects(browser.newContext({ contrast: 'some' }), /contrast/);
  await assert.rejects(browser.newContext({ forcedColors: 'on' }), /forcedColors/);
  await assert.rejects(browser.newContext({ serviceWorkers: 'maybe' }), /serviceWorkers/);
});

test.describe('bypassCSP', () => {
  const inline = () => {
    const script = document.createElement('script');
    script.textContent = 'window.ran = true';
    document.head.append(script);
    return Boolean(window.ran);
  };
  test('off by default', async ({ page, url }) => {
    await page.goto(url + '/csp');
    assert.equal(await page.evaluate(inline), false);
  });
  test.describe('on', () => {
    test.use({ bypassCSP: true });
    test('applies to pages and frames', async ({ page, url }) => {
      await page.goto(url + '/csp');
      assert.equal(await page.evaluate(inline), true);
      await page.goto(url + '/csp-frame');
      assert.equal(await page.evaluate(source => document.querySelector('iframe').contentWindow.eval('(' + source + ')()'), String(inline)), true);
    });
  });
});

test.describe('serviceWorkers', () => {
  const register = () => navigator.serviceWorker.register('/sw.js').then(registration => Boolean(registration));
  test('allowed by default', async ({ page, url }) => {
    await page.goto(url + '/a');
    assert.equal(await page.evaluate(register), true);
  });
  test.describe('block', () => {
    test.use({ serviceWorkers: 'block' });
    test('stops registration', async ({ page, url }) => {
      await page.goto(url + '/a');
      assert.equal(await page.evaluate(register), false);
      assert.equal(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length), 0);
    });
  });
});

test.describe('downloads', () => {
  const download = async (page, url) => {
    await page.goto(url + '/a');
    const event = page.waitForEvent('download');
    await page.evaluate(() => { location.href = '/download'; });
    return event;
  };
  test('accepted by default', async ({ page, url }) => assert.equal(await (await download(page, url)).failure(), null));
  test.describe('refused', () => {
    test.use({ acceptDownloads: false });
    test('report why', async ({ page, url }) => {
      const event = await download(page, url);
      const reason = /Pass \{ acceptDownloads: true \} when you are creating your browser context/;
      assert.equal(event.suggestedFilename(), 'file.txt');
      assert.match(await event.failure(), reason);
      await assert.rejects(event.path(), reason);
      await assert.rejects(event.saveAs('/tmp/never-written'), reason);
    });
  });
});

test.describe('locateOnlyVisible', () => {
  const list = '<p hidden>one</p><p>two</p><p style="visibility:hidden">three</p><p>four</p><b hidden>only</b>';
  test('off by default', async ({ page }) => {
    await page.setContent(list);
    assert.equal(await page.locator('p').count(), 4);
  });
  test.describe('on', () => {
    test.use({ locateOnlyVisible: true });
    test('hidden elements are not located', async ({ page }) => {
      await page.setContent(list);
      assert.equal(await page.locator('p').count(), 2);
      assert.equal(await page.locator('p').first().textContent(), 'two');
      assert.equal(await page.locator('p').last().textContent(), 'four');
      assert.equal(await page.locator('p').nth(1).textContent(), 'four');
      assert.deepEqual(await page.locator('p').allTextContents(), ['two', 'four']);
      assert.equal(await page.getByText('one').or(page.getByText('two')).textContent(), 'two');
      assert.equal(await page.locator('p').first().or(page.locator('b')).count(), 1);
      assert.equal(await page.locator('b').count(), 0);
      await page.locator('b').waitFor({ state: 'hidden' });
      await page.setContent('<div style="visibility:hidden"><i style="visibility:visible">in</i></div>');
      assert.equal(await page.locator('div').locator('i').count(), 1);
      assert.equal(await page.locator('div').count(), 0);
    });
  });
});

test.describe('actionTimeout', () => {
  test.use({ actionTimeout: 300 });
  test('limits actions and waits but not navigation', async ({ browser, page, url }) => {
    await assert.rejects(page.locator('nothing').click(), /300ms|Timed out/);
    await assert.rejects(page.waitForEvent('popup'), /300 ?ms|Timed out|Timeout/);
    await page.goto(url + '/slow?ms=900');
    const other = await browser.newPage();
    await assert.rejects(other.locator('nothing').click(), /300ms|Timed out/);
    await other.close();
    page.setDefaultTimeout(5_000);
    await page.evaluate(() => setTimeout(() => { document.body.innerHTML = '<button>late</button>'; }, 800));
    await page.locator('button').click();
  });
});

test.describe('contextOptions', () => {
  test.use({ contextOptions: { userAgent: 'from-context-options', locale: 'fr-FR' }, locale: 'de-DE' });
  const read = () => [navigator.userAgent, navigator.language];
  test('sit below the options of the same name', async ({ browser, page }) => {
    assert.deepEqual(await page.evaluate(read), ['from-context-options', 'de-DE']);
    const other = await browser.newPage();
    assert.deepEqual(await other.evaluate(read), ['from-context-options', 'de-DE']);
    await other.close();
  });
  test.describe('inner', () => {
    test.use({ contextOptions: { bypassCSP: true } });
    test('replace the outer ones', async ({ page }) => {
      const [userAgent, language] = await page.evaluate(read);
      assert.notEqual(userAgent, 'from-context-options');
      assert.equal(language, 'de-DE');
    });
  });
});
