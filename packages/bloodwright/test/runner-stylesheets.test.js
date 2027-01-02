import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const chrome = process.env.BLOODWRIGHT_TEST_CHROME;
const live = { skip: !chrome && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 120_000 };
const cli = fileURLToPath(new URL('../cli.js', import.meta.url));

// Not run on Playwright: it does not wait for these styles, so there the result depends on timing.
const spec = `
  import { createServer } from 'node:http';
  import { test, expect } from '@playwright/test';
  let server, url;
  test.beforeAll(async () => {
    server = createServer((request, response) => {
      if (request.url === '/slow.css') return setTimeout(() => response.writeHead(200, { 'content-type': 'text/css' }).end('p { padding: 32px }'), 250);
      if (request.url === '/missing.css') return response.writeHead(404).end();
      if (request.url === '/never.css') return;
      response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><body></body>');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    url = 'http://127.0.0.1:' + server.address().port;
  });
  test.afterAll(() => { server.close(); server.closeAllConnections(); });
  const render = (page, href, inShadow = false) => page.evaluate(([href, inShadow]) => {
    const root = inShadow ? document.body.attachShadow({ mode: 'open' }) : document.body;
    const link = Object.assign(document.createElement('link'), { rel: 'stylesheet', href });
    const text = Object.assign(document.createElement('p'), { textContent: 'text' });
    if (inShadow) root.append(link, text);
    else { document.head.append(link); root.append(text); }
  }, [href, inShadow]);
  const padding = page => page.locator('p').evaluate(element => getComputedStyle(element).padding);
  const waits = {
    toBeVisible: page => expect(page.locator('p')).toBeVisible(),
    waitFor: page => page.locator('p').waitFor(),
    waitForSelector: page => page.waitForSelector('p'),
  };
  for (const [name, wait] of Object.entries(waits)) {
    test(name + ' waits for a stylesheet that a script added', async ({ page }) => {
      await page.goto(url);
      await render(page, '/slow.css');
      await wait(page);
      expect(await padding(page)).toBe('32px');
    });
  }
  test('a stylesheet in a shadow root', async ({ page }) => {
    await page.goto(url);
    await render(page, '/slow.css', true);
    await waits.toBeVisible(page);
    expect(await padding(page)).toBe('32px');
  });
  test('a page with a paused clock', async ({ page }) => {
    await page.clock.install();
    await page.goto(url);
    await page.clock.pauseAt(Date.now() + 60_000);
    await render(page, '/slow.css');
    await waits.toBeVisible(page);
    expect(await padding(page)).toBe('32px');
  });
  for (const href of ['/missing.css', '/never.css']) {
    test('an element is visible without ' + href, async ({ page }) => {
      await page.goto(url);
      await render(page, href);
      const started = performance.now();
      for (const wait of Object.values(waits)) await wait(page);
      await expect(page.locator('p')).toBeVisible({ timeout: 100 });
      expect(performance.now() - started).toBeLessThan(2_000);
    });
  }
`;

test('visibility waits include the stylesheets that scripts add', live, async t => {
  const root = await mkdtemp(join(tmpdir(), 'bloodwright-stylesheets-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'stylesheets.spec.mjs');
  await writeFile(path, spec);
  const { stdout } = await promisify(execFile)(process.execPath, [cli, 'test', '--reporter', 'line', path, '--executable-path', chrome])
    .catch(error => assert.fail(error.stdout + error.stderr));
  assert.match(stdout, /7 passed/);
});
