import { chromium, expect, test } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const executablePath = process.env.PARITY_BROWSER;
let directory, origin, server;
test.beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), 'launch-api-'));
  server = createServer((_request, response) => response.writeHead(200, { 'content-type': 'text/html' }).end('<title>site</title>'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
});
test.afterAll(() => {
  server.close();
  rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('a persistent context keeps its data', async () => {
  const profile = join(directory, 'profile');
  const open = () => chromium.launchPersistentContext(profile, { executablePath, userAgent: 'persistent', viewport: { width: 500, height: 400 } });
  const first = await open();
  expect(first.pages()).toHaveLength(1);
  const [page] = first.pages();
  expect(page.url()).toBe('about:blank');
  await page.goto(origin);
  expect(await page.evaluate(() => [navigator.userAgent, innerWidth])).toEqual(['persistent', 500]);
  await page.evaluate(() => { localStorage.kept = 'yes'; document.cookie = 'kept=yes; max-age=1000'; });
  let closed = 0;
  first.on('close', () => closed++);
  await first.close();
  expect(closed).toBe(1);
  const second = await open();
  const again = await second.newPage();
  expect(second.pages()).toHaveLength(2);
  await again.goto(origin);
  expect(await again.evaluate(() => [localStorage.kept, document.cookie])).toEqual(['yes', 'kept=yes']);
  await second.close();
  await expect(chromium.launch({ userDataDir: profile })).rejects.toThrow('launchPersistentContext');
});

test('a browser server serves several clients', async () => {
  const shared = await chromium.launchServer({ executablePath, wsPath: 'here' });
  expect(shared.wsEndpoint()).toMatch(/^ws:\/\/.*:\d+\/here$/);
  expect(shared.process().pid).toBeGreaterThan(0);
  let closed = 0;
  shared.on('close', () => closed++);
  const first = await chromium.connect(shared.wsEndpoint());
  const second = await chromium.connect({ wsEndpoint: shared.wsEndpoint() });
  expect([first.contexts(), second.contexts()]).toEqual([[], []]);
  const page = await first.newPage();
  await page.goto(origin);
  expect(await page.title()).toBe('site');
  expect([first.contexts().length, second.contexts().length]).toEqual([1, 0]);
  await first.close();
  expect([first.isConnected(), second.isConnected()]).toEqual([false, true]);
  const text = 'x'.repeat(70_000) + '\u00e9';
  expect(await (await second.newPage()).evaluate(value => value, text)).toBe(text);
  await shared.close();
  await expect.poll(() => [second.isConnected(), closed]).toEqual([false, 1]);
});

test('a bound browser accepts clients until it is unbound', async () => {
  const browser = await chromium.launch({ executablePath });
  const { endpoint } = await browser.bind('shared', { host: '127.0.0.1', port: 0 });
  const client = await chromium.connect(endpoint);
  await client.newPage();
  await client.close();
  expect(browser.isConnected()).toBe(true);
  await browser.unbind();
  await expect(chromium.connect(endpoint, { timeout: 3000 })).rejects.toThrow();
  await browser.close();
});

test('connectOverCDP() uses the default context', async () => {
  const child = spawn(executablePath, ['--headless=new', '--no-sandbox', '--remote-debugging-port=0', '--user-data-dir=' + join(directory, 'attached')]);
  const endpoint = await new Promise(resolve => child.stderr.on('data', data => {
    const match = /ws:\/\/\S+/.exec(data);
    if (match) resolve(match[0]);
  }));
  const browser = await chromium.connectOverCDP(endpoint, { noDefaults: true });
  const [context] = browser.contexts();
  const page = await context.newPage();
  await page.goto(origin);
  expect(await page.title()).toBe('site');
  expect(page.viewportSize()).toBeNull();
  await browser.close();
  expect(child.exitCode).toBeNull();
  child.kill('SIGKILL');
});

test('connectOverCDP() sends file contents unless the browser is local', async () => {
  const child = spawn(executablePath, ['--headless=new', '--no-sandbox', '--remote-debugging-port=0', '--user-data-dir=' + join(directory, 'uploads')]);
  try {
    const endpoint = await new Promise(resolve => child.stderr.on('data', data => {
      const match = /ws:\/\/\S+/.exec(data);
      if (match) resolve(match[0]);
    }));
    const small = join(directory, 'small.txt'), large = join(directory, 'large.bin');
    writeFileSync(small, 'hello');
    writeFileSync(large, '');
    truncateSync(large, 51 * 1024 * 1024);
    const describe = async input => ({
      ...await input.evaluate(({ files: [file] }) => ({ name: file.name, type: file.type, size: file.size })),
      text: await input.evaluate(({ files: [file] }) => file.slice(0, 5).text()),
    });
    for (const isLocal of [false, true]) {
      const browser = await chromium.connectOverCDP(endpoint, { isLocal });
      const page = await (await browser.newContext()).newPage();
      await page.setContent('<input type=file>');
      const input = page.locator('input');
      await input.setInputFiles(small);
      expect(await describe(input)).toEqual({ name: 'small.txt', type: 'text/plain', size: 5, text: 'hello' });
      if (isLocal) {
        await input.setInputFiles(large);
        expect((await describe(input)).size).toBe(51 * 1024 * 1024);
      } else {
        await expect(input.setInputFiles(large)).rejects.toThrow('Cannot transfer files larger than 50Mb to a browser not co-located with the server');
      }
      await browser.close();
    }
  } finally {
    child.kill('SIGKILL');
    await once(child, 'exit');
  }
});

test.describe('a browser launched in a hook', () => {
  let browser;
  test.beforeAll(async () => { browser = await chromium.launch({ executablePath }); });
  test.afterAll(() => browser.close());
  test('still reports popups and file choosers', async () => {
    const page = await browser.newPage();
    const [popup] = await Promise.all([page.waitForEvent('popup'), page.evaluate(() => void window.open('about:blank'))]);
    expect(await popup.evaluate(() => 1 + 1)).toBe(2);
    await page.setContent('<input type=file>');
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('input')]);
    await chooser.setFiles({ name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('a') });
    expect(await page.evaluate(() => document.querySelector('input').files[0].name)).toBe('a.txt');
    await page.close();
  });
});
