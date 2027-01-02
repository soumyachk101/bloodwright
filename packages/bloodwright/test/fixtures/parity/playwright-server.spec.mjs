import { chromium, expect, test } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Both tools connect to a browser server that stock Playwright runs.
const script = `require(process.argv[1]).chromium.launchServer({ executablePath: process.argv[2] })
  .then(server => console.log(server.wsEndpoint()));`;
const types = { '/worker.js': 'text/javascript', '/file': 'application/octet-stream' };
const bodies = {
  '/': '<title>site</title><p>home</p>',
  '/framed': '<title>framed</title><iframe name=inner></iframe>',
  '/worker.js': 'onmessage = ({ data }) => postMessage(data * 2); self.ready = 21;',
  '/file': 'downloaded',
};
let directory, endpoint, origin, other, server, site;
test.beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), 'playwright-server-'));
  site = createServer((request, response) => response.writeHead(200, {
    'content-type': types[request.url] ?? 'text/html',
    ...request.url === '/file' && { 'content-disposition': 'attachment; filename=file.bin' },
  }).end(bodies[request.url] ?? ''));
  await new Promise(resolve => site.listen(0, resolve));
  origin = 'http://127.0.0.1:' + site.address().port;
  other = 'http://localhost:' + site.address().port;
  server = spawn(process.execPath, ['-e', script, process.env.PARITY_PLAYWRIGHT, process.env.PARITY_BROWSER]);
  endpoint = String((await once(server.stdout, 'data'))[0]).trim();
});
test.afterAll(async () => {
  site.close();
  server.kill();
  await once(server, 'exit');
  rmSync(directory, { recursive: true, force: true });
});

test('contexts are separate and keep their options', async () => {
  const browser = await chromium.connect(endpoint);
  expect(browser.contexts()).toEqual([]);
  expect(browser.version()).toMatch(/^\d+\./);
  const first = await browser.newContext({ userAgent: 'remote', viewport: { width: 500, height: 400 }, locale: 'de-DE' });
  const second = await browser.newContext();
  await first.addCookies([{ name: 'a', value: '1', url: origin }]);
  await first.addInitScript(() => { window.early = 1; });
  await first.exposeFunction('double', value => value * 2);
  const page = await first.newPage();
  await page.goto(origin);
  expect(await page.evaluate(async () => [navigator.userAgent, innerWidth, navigator.language, window.early, await window.double(4)]))
    .toEqual(['remote', 500, 'de-DE', 1, 8]);
  expect(await second.cookies()).toEqual([]);
  await browser.close();
  expect(browser.isConnected()).toBe(false);
  expect(browser.contexts()).toEqual([]);
});

test('pages report events, route requests and take input', async () => {
  const browser = await chromium.connect({ wsEndpoint: endpoint });
  const page = await browser.newPage();
  const messages = [];
  page.on('console', message => messages.push(message.text()));
  await page.route('**/routed', route => route.fulfill({ contentType: 'text/html', body: '<button onclick="console.log(\'clicked\')">go</button><input>' }));
  const response = await page.goto(origin + '/routed');
  expect(response.status()).toBe(200);
  await page.getByRole('button', { name: 'go' }).click();
  await page.locator('input').fill('text');
  await expect(page.locator('input')).toHaveValue('text');
  await expect.poll(() => messages).toEqual(['clicked']);
  expect((await page.screenshot()).subarray(1, 4).toString()).toBe('PNG');
  const text = 'x'.repeat(2_000_000) + '\u00e9';
  expect(await page.evaluate(value => value, text)).toBe(text);
  await expect(page.evaluate(() => { throw new Error('thrown'); })).rejects.toThrow('thrown');
  const session = await page.context().newCDPSession(page);
  expect((await session.send('Runtime.evaluate', { expression: '1 + 1' })).result.value).toBe(2);
  await browser.close();
  await expect(page.title()).rejects.toThrow('closed');
});

test('frames and workers run code', async () => {
  const browser = await chromium.connect(endpoint);
  const page = await browser.newPage();
  await page.goto(origin + '/framed');
  await page.evaluate(url => { document.querySelector('iframe').src = url; }, other + '/');
  await expect(page.frameLocator('iframe').locator('p')).toHaveText('home');
  const frame = page.frames()[1];
  expect([frame.url(), await frame.title()]).toEqual([other + '/', 'site']);
  const opened = page.waitForEvent('worker');
  await page.evaluate(() => { window.worker = new Worker('/worker.js'); });
  const worker = await opened;
  expect(worker.url()).toBe(origin + '/worker.js');
  await expect.poll(() => worker.evaluate(() => self.ready)).toBe(21);
  const closed = worker.waitForEvent('close');
  await page.evaluate(() => window.worker.terminate());
  await closed;
  await browser.close();
});

test('a download has no path, and saveAs() copies it', async () => {
  const browser = await chromium.connect(endpoint);
  const page = await browser.newPage();
  await page.goto(origin);
  const started = page.waitForEvent('download');
  await page.evaluate(() => { location.href = '/file'; });
  const download = await started;
  await expect(download.path()).rejects.toThrow('Path is not available when connecting remotely. Use saveAs() to save a local copy.');
  await download.saveAs(join(directory, 'saved'));
  expect(readFileSync(join(directory, 'saved'), 'utf8')).toBe('downloaded');
  await browser.close();
});

test('clients come and go without closing the browser', async () => {
  const first = await chromium.connect(endpoint);
  const second = await chromium.connect(endpoint, { slowMo: 1, headers: { 'x-own': '1' } });
  const page = await second.newPage();
  await first.newPage();
  expect([first.contexts().length, second.contexts().length]).toEqual([1, 1]);
  await first.close();
  expect(await page.evaluate(() => 1)).toBe(1);
  await second.close();
});

test('a client that dies does not block the others', async () => {
  const client = spawn(process.execPath, ['--input-type=module', '-e', `
    const library = await import(process.argv[1]);
    const chromium = library.chromium ?? library.default.chromium;
    const browser = await chromium.connect(process.argv[2]);
    const page = await browser.newPage();
    await page.goto(process.argv[3]);
    console.log('ready');
    await new Promise(resolve => setTimeout(resolve, 60_000));`, process.env.PARITY_RUNNER, endpoint, origin]);
  await once(client.stdout, 'data');
  client.kill('SIGKILL');
  await once(client, 'exit');
  const browser = await chromium.connect(endpoint);
  const page = await browser.newPage();
  await page.goto(origin);
  expect(await page.title()).toBe('site');
  await browser.close();
});

test('the browser disconnects when its server stops', async () => {
  const own = spawn(process.execPath, ['-e', script, process.env.PARITY_PLAYWRIGHT, process.env.PARITY_BROWSER]);
  const browser = await chromium.connect(String((await once(own.stdout, 'data'))[0]).trim());
  const page = await browser.newPage();
  const ended = new Promise(resolve => browser.on('disconnected', resolve));
  const pending = expect(page.evaluate(() => new Promise(() => {}))).rejects.toThrow('closed');
  own.kill();
  await ended;
  await pending;
  expect([browser.isConnected(), page.isClosed()]).toEqual([false, true]);
});
