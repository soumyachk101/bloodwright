import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { test as base } from './server.mjs';

const test = base.extend({
  output: async ({}, use) => {
    const directory = mkdtempSync(join(tmpdir(), 'parity-har-'));
    await use(name => join(directory, name));
    rmSync(directory, { recursive: true });
  },
});

const entry = (url, { method = 'GET', headers = [], postData, status = 200, received = [], type = 'text/plain', ...content } = {}) => ({
  request: { url, method, headers, postData },
  response: { status, headers: [{ name: 'content-type', value: type }, ...received], content },
});
const save = (output, entries) => {
  const path = output('made.har');
  writeFileSync(path, JSON.stringify({ log: { version: '1.2', entries } }));
  return path;
};
const text = (page, url, options) => page.evaluate(([url, options]) => fetch(url, options).then(response => response.text(), () => 'failed'), [url, options]);
const urls = path => JSON.parse(readFileSync(path)).log.entries.map(({ request }) => new URL(request.url).pathname).filter(path => path !== '/favicon.ico');

for (const owner of ['page', 'context']) {
  test(owner + ' answers from a HAR file', async ({ page, context, url, output }) => {
    const target = { page, context }[owner];
    await target.routeFromHAR(save(output, [
      entry(url + '/home', { type: 'text/html', text: '<title>Recorded</title>' }),
      entry(url + '/binary', { text: Buffer.from([1, 2]).toString('base64'), encoding: 'base64' }),
      entry(url + '/cookies', { text: 'set', received: [{ name: 'Set-Cookie', value: 'a=1' }, { name: 'set-cookie', value: 'b=2' }] }),
      entry(url + '/hop', { status: 302, received: [{ name: 'location', value: '/binary' }] }),
      entry(url + '/loop', { status: 302, received: [{ name: 'location', value: '/loop' }] }),
    ]));
    const response = await page.goto(url + '/home');
    expect([response.status(), await page.title()]).toEqual([200, 'Recorded']);
    expect(await text(page, '/binary')).toBe('\x01\x02');
    expect(await text(page, '/hop')).toBe('\x01\x02');
    expect(await text(page, '/loop')).toBe('failed');
    expect(await text(page, '/a')).toBe('failed');
    await text(page, '/cookies');
    expect(await page.evaluate(() => document.cookie)).toBe('a=1; b=2');
    await target.unrouteAll();
    expect(await text(page, '/a')).toContain('<h1>A</h1>');
  });
}

test('picks the entry with the same body and headers', async ({ page, url, output }) => {
  const post = text => ({ mimeType: 'text/plain', text });
  await page.goto(url + '/a');
  await page.routeFromHAR(save(output, [
    entry(url + '/api', { method: 'POST', postData: post('one'), text: 'first' }),
    entry(url + '/api', { method: 'POST', postData: post('two'), text: 'second' }),
    entry(url + '/api', { headers: [{ name: 'x-kind', value: 'a' }], text: 'kind a' }),
    entry(url + '/api', { headers: [{ name: 'X-Kind', value: 'b' }], text: 'kind b' }),
  ]));
  expect(await text(page, '/api', { method: 'POST', body: 'two' })).toBe('second');
  expect(await text(page, '/api', { method: 'POST', body: 'one' })).toBe('first');
  expect(await text(page, '/api', { method: 'POST', body: 'three' })).toBe('failed');
  expect(await text(page, '/api', { headers: { 'x-kind': 'b' } })).toBe('kind b');
  expect(await text(page, '/api')).toBe('kind a');
});

test('filters by URL and falls back', async ({ page, url, output }) => {
  const path = save(output, [entry(url + '/b', { text: 'recorded' })]);
  await page.goto(url + '/a');
  await page.routeFromHAR(path, { url: '**/b' });
  expect([await text(page, '/a'), await text(page, '/b')]).toEqual([expect.stringContaining('<h1>A'), 'recorded']);
  await page.unrouteAll();
  await page.route('**/late', route => route.fulfill({ body: 'older route' }));
  await page.routeFromHAR(path, { notFound: 'fallback' });
  expect([await text(page, '/a'), await text(page, '/b'), await text(page, '/late')]).toEqual([expect.stringContaining('<h1>A'), 'recorded', 'older route']);
  await expect(page.routeFromHAR(output('none.har'))).rejects.toThrow('ENOENT');
});

test('follows a recorded redirect of a navigation', async ({ page, url, output }) => {
  await page.routeFromHAR(save(output, [
    entry(url + '/old', { status: 301, received: [{ name: 'location', value: '/new' }] }),
    entry(url + '/new', { type: 'text/html', text: '<title>New</title>' }),
  ]));
  const response = await page.goto(url + '/old');
  await expect(page).toHaveURL(url + '/new');
  expect([response.url(), response.status(), await page.title()]).toEqual([url + '/new', 200, 'New']);
});

for (const name of ['saved.har', 'saved.zip']) {
  test('records and replays ' + name, async ({ browser, url, output }) => {
    const path = output(name);
    for (const update of [true, false]) {
      const context = await browser.newContext();
      await context.routeFromHAR(path, { update });
      const page = await context.newPage();
      await page.goto(url + '/a');
      await expect(page.locator('h1')).toHaveText('A');
      expect(await text(page, '/echo', { headers: { 'x-run': String(update) } })).toContain('"x-run":"true"');
      await context.close();
    }
    if (name.endsWith('.har')) {
      const { log } = JSON.parse(readFileSync(path));
      expect([log.pages, log.entries[0].request.cookies]).toEqual([undefined, []]);
      expect(log.entries[0].response.content._file).toMatch(/^\w{40}\.html$/);
      expect(existsSync(output(log.entries[0].response.content._file))).toBe(true);
    }
  });
}

test('records one page', async ({ browser, url, output }) => {
  const path = output('page.har');
  const context = await browser.newContext();
  const [first, second] = [await context.newPage(), await context.newPage()];
  await first.goto(url + '/b');
  await first.routeFromHAR(path, { update: true, updateContent: 'embed', updateMode: 'full', url: '**/a' });
  await first.goto(url + '/a');
  await first.goto(url + '/frame');
  await second.goto(url + '/a');
  await context.close();
  const { log } = JSON.parse(readFileSync(path));
  expect(log.pages.length).toBe(1);
  expect(urls(path)).toEqual(['/a', '/a']);
  // The copy in the iframe of /frame. Playwright can lose the body of the first one, which the next goto() replaces.
  expect(log.entries[1].response.content.text).toContain('<h1>A</h1>');
});

test('tracing starts and stops a recording', async ({ context, page, url, output }) => {
  const path = output('trace.har');
  await expect(context.tracing.stopHar()).rejects.toThrow('HAR recording has not been started');
  await page.goto(url + '/b');
  await context.tracing.startHar(path, { content: 'attach', resourcesDir: output('files'), urlFilter: /\/(a|echo)$/ });
  await expect(context.tracing.startHar(path)).rejects.toThrow('HAR recording has already been started');
  await page.goto(url + '/a');
  const other = await context.newPage();
  await other.goto(url + '/echo');
  await page.goto(url + '/b');
  await context.tracing.stopHar();
  await page.goto(url + '/a');
  expect(urls(path)).toEqual(['/a', '/echo']);
  const { log } = JSON.parse(readFileSync(path));
  expect(log.pages.length).toBe(2);
  expect(log.entries[0].response.content._file).toMatch(/^files\/\w{40}\.html$/);
  expect(readdirSync(output('files')).length).toBe(2);
  await expect(context.tracing.startHar(output('x.zip'), { resourcesDir: 'x' })).rejects.toThrow('not compatible with a .zip har file');

  const again = output('again.har');
  const recording = await context.tracing.startHar(again);
  await page.goto(url + '/b');
  await recording[Symbol.asyncDispose]();
  expect(urls(again)).toEqual(['/b']);
});
