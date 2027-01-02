import { test } from 'node:test';
import { passesOnBothTools } from './fixtures/both-tools.js';

const chrome = process.env.BLOODWRIGHT_TEST_CHROME;
const live = { skip: !chrome && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 90_000 };
const viewer = `
  import assert from 'node:assert/strict';
  import { once } from 'node:events';
  import { createServer } from 'node:http';
  import { fileURLToPath } from 'node:url';
  import core from 'playwright-core/lib/coreBundle';
  import { test, request } from '@playwright/test';

  async function server(run) {
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'text/html');
      res.end('<main>trace body</main>');
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    try { await run('http://127.0.0.1:' + server.address().port); }
    finally { server.close(); }
  }

  async function load(path, check) {
    const zip = new core.utils.ZipFile(path);
    try {
      const entries = await zip.entries();
      const read = name => entries.includes(name) ? zip.read(name) : undefined;
      const loader = new core.iso.TraceLoader();
      await loader.load({
        entryNames: () => entries,
        hasEntry: name => entries.includes(name),
        readText: async name => (await read(name))?.toString(),
        readBlob: async name => { const content = await read(name); return content && new Blob([content]); },
        isLive: () => false,
      }, path);
      assert.equal(loader.contextEntries.length, 1);
      await check(loader.contextEntries[0], loader);
    } finally { zip.close(); }
  }
`;

test('Chromium tracing streams JSON and writes the same bytes to path', live, t => passesOnBothTools(t, `
  import assert from 'node:assert/strict';
  import { readFile } from 'node:fs/promises';
  import { test } from '@playwright/test';
  test('Chromium trace', async ({ browser, page }) => {
    await assert.rejects(browser.stopTracing());
    await browser.startTracing(page, { path: 'out/chrome.json', screenshots: true, categories: ['devtools.timeline'] });
    await assert.rejects(browser.startTracing(page, { path: 'out/chrome.json' }));
    await page.setContent('<p>Chromium trace</p>');
    const result = await browser.stopTracing();
    assert.ok(Buffer.isBuffer(result));
    assert.ok(JSON.parse(result).traceEvents.length);
    assert.deepEqual(await readFile('out/chrome.json'), result);
    await browser.startTracing();
    assert.ok(Buffer.isBuffer(await browser.stopTracing()));
  });
`, chrome));

test('context trace chunks load snapshots, screencast, groups and network in the Playwright viewer', live, t => passesOnBothTools(t, viewer + `
  test('context traces', async ({ context, page }) => server(async url => {
    const trace = context.tracing;
    await assert.rejects(trace.startChunk());
    const recording = await trace.start({ name: 'initial', title: 'Initial', screenshots: true, snapshots: true, sources: true, live: true });
    assert.equal(typeof recording[Symbol.asyncDispose], 'function');
    await assert.rejects(trace.start({ sources: true, live: true }));
    await trace.startChunk({ name: 'second', title: 'Recorded chunk' });
    await trace.group('outer group', { location: { file: fileURLToPath(import.meta.url), line: 7, column: 3 } });
    const innerGroup = await trace.group('inner group');
    await page.goto(url);
    await page.evaluate(() => console.log('trace console'));
    await page.locator('main').click();
    await page.waitForTimeout(250);
    await innerGroup[Symbol.asyncDispose]();
    await trace.groupEnd();
    await trace.stopChunk({ path: 'out/chunk.zip' });
    await trace.startChunk({ title: 'Empty chunk' });
    await trace.stop({ path: 'out/empty.zip' });
    await load('out/chunk.zip', async (entry, loader) => {
      assert.equal(entry.title, 'Recorded chunk');
      assert.equal(entry.hasSource, true);
      const outer = entry.actions.find(action => action.title === 'outer group');
      const inner = entry.actions.find(action => action.title === 'inner group');
      assert.equal(outer.stack[0].line, 7);
      assert.equal(outer.stack[0].column, 3);
      assert.equal(inner.parentId, outer.callId);
      const action = entry.actions.find(action => action.method === 'click');
      assert.equal(action.parentId, inner.callId);
      assert.ok(action.endTime >= action.startTime);
      const snapshot = loader.storage().snapshotForCall(action.callId, 'after');
      assert.match(snapshot.render().html, /trace body/);
      const response = entry.resources.find(resource => resource.request.url === url + '/').response;
      assert.equal(response.status, 200);
      assert.match(await (await loader.resourceEntry(response.content._file)).text(), /trace body/);
      assert.ok(entry.events.some(event => event.type === 'console' && event.text === 'trace console'));
      const screenshot = entry.pages.flatMap(page => page.screencastFrames)[0];
      const jpeg = new Uint8Array(await (await loader.resourceEntry(screenshot.file)).arrayBuffer());
      assert.deepEqual([...jpeg.slice(0, 2)], [255, 216]);
    });
    await load('out/empty.zip', entry => {
      assert.equal(entry.title, 'Empty chunk');
      assert.equal(entry.actions.length, 0);
    });
  }));
`, chrome));

test('API request traces load methods, statuses and bodies in the Playwright viewer', live, t => passesOnBothTools(t, viewer + `
  test('request traces', async () => server(async url => {
    const api = await request.newContext();
    try {
      await api.tracing.start({ snapshots: true });
      await api.tracing.startChunk({ title: 'API chunk' });
      await api.tracing.group('requests');
      assert.equal((await api.post(url + '/api', { data: 'posted' })).status(), 200);
      await api.tracing.groupEnd();
      await api.tracing.stopChunk({ path: 'out/api.zip' });
      await api.tracing.stop();
      await load('out/api.zip', async (entry, loader) => {
        const resource = entry.resources.find(resource => resource.request.url === url + '/api');
        assert.equal(resource.request.method, 'POST');
        assert.equal(resource.response.status, 200);
        assert.equal(await (await loader.resourceEntry(resource.request.postData._file)).text(), 'posted');
        assert.match(await (await loader.resourceEntry(resource.response.content._file)).text(), /trace body/);
        assert.ok(entry.actions.some(action => action.title === 'requests'));
      });
    } finally { await api.dispose(); }
  }));
`, chrome));
