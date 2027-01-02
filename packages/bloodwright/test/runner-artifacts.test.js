import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import core from 'playwright-core/lib/coreBundle';
import { onPath } from './fixtures/both-tools.js';

const chrome = process.env.BLOODWRIGHT_TEST_CHROME;
const live = { skip: !chrome && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 90_000 };
const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const playwright = createRequire(import.meta.url).resolve('@playwright/test/cli');

function specs(suites) {
  return suites.flatMap(suite => [...(suite.specs ?? []), ...specs(suite.suites ?? [])]);
}

async function run(t, source, use, check, { args = [], retries = 0, exit = 0 } = {}) {
  const dir = await mkdtemp(fileURLToPath(new URL('.artifacts-', import.meta.url)));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = typeof source === 'string' ? { 'artifacts.spec.mjs': source } : source;
  await Promise.all(Object.entries(files).map(([name, content]) => writeFile(join(dir, name), content)));
  const executablePath = onPath(chrome);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  for (const [name, command] of [['Playwright', playwright], ['Bloodwright', cli]]) {
    const outputDir = join(dir, name);
    await writeFile(join(dir, 'config.mjs'), 'export default ' + JSON.stringify({
      testDir: '.', outputDir, workers: 1, retries, use: { headless: true, launchOptions: { executablePath }, ...use },
    }));
    const result = await exec(process.execPath, [command, 'test', '-c', 'config.mjs', '--reporter=json', ...args], { cwd: dir, env })
      .then(result => ({ ...result, code: 0 }), error => error);
    assert.equal(result.code, exit, name + ': ' + result.stdout + result.stderr);
    const report = JSON.parse(result.stdout);
    assert.deepEqual(report.errors, [], name);
    await check(Object.fromEntries(specs(report.suites).map(spec => [spec.title, spec.tests[0].results])), name);
  }
}

async function checkTrace(path, check) {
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
    assert.ok(loader.contextEntries.length > 0);
    await check(entries, loader.contextEntries);
  } finally { zip.close(); }
}

function attachment(result, name, contentType) {
  const artifact = result.attachments.find(item => item.name === name);
  assert.equal(artifact?.contentType, contentType);
  assert.ok(artifact.path);
  return artifact.path;
}

test('automatic artifacts honor failure, retry, and off modes', live, t => run(t, { 'artifacts.spec.mjs': `
  import assert from 'node:assert/strict';
  import { test } from '@playwright/test';
  test('passes', async ({ page }) => { await page.setContent('<p>pass</p>'); });
  test('fails', async ({ page }, info) => {
    const second = await page.context().newPage();
    await Promise.all([page.setContent('<p>one</p>'), second.setContent('<p>two</p>')]);
    await page.waitForTimeout(250);
    assert.ok(page.video());
    throw new Error('intentional failure ' + info.retry);
  });
`, 'off.spec.mjs': `
  import assert from 'node:assert/strict';
  import { test } from '@playwright/test';
  test.use({ screenshot: { mode: 'off' }, trace: { mode: 'off' }, video: { mode: 'off' } });
  test('disabled', async ({ page }) => { assert.equal(page.video(), null); });
` }, { screenshot: { mode: 'on-first-failure', fullPage: true }, trace: 'retain-on-first-failure',
  video: { mode: 'retain-on-failure', size: { width: 160, height: 120 } } }, async (results, name) => {
  assert.deepEqual(results.passes[0].attachments, []);
  assert.deepEqual(results.disabled[0].attachments, []);
  const [first, retry] = results.fails;
  assert.deepEqual([first.status, retry.status], ['failed', 'failed']);
  for (const screenshot of first.attachments.filter(item => item.name === 'screenshot')) {
    assert.match(screenshot.path, /test-failed-[12]\.png$/);
    assert.equal(screenshot.contentType, 'image/png');
    assert.equal((await readFile(screenshot.path)).subarray(1, 4).toString(), 'PNG');
  }
  assert.equal(first.attachments.filter(item => item.name === 'screenshot').length, 2);
  await checkTrace(attachment(first, 'trace', 'application/zip'), (_, contexts) => {
    assert.ok(contexts.some(context => context.actions.some(action => /setContent/.test(action.apiName ?? action.method))));
  });
  assert.ok(!retry.attachments.some(item => item.name === 'trace' || item.name === 'screenshot'));
  const browser = await chromium.launch({ executablePath: onPath(chrome) });
  try {
    const page = await browser.newPage();
    for (const result of [first, retry]) {
      const videos = result.attachments.filter(item => item.name === 'video');
      assert.equal(videos.length, 2, name);
      for (const { path, contentType } of videos) {
        assert.equal(contentType, 'video/webm');
        const bytes = await readFile(path);
        assert.deepEqual([...bytes.subarray(0, 4)], [26, 69, 223, 163]);
        const size = await page.evaluate(data => new Promise((resolve, reject) => {
          const video = document.createElement('video');
          video.onloadeddata = () => resolve([video.videoWidth, video.videoHeight]);
          video.onerror = () => reject(new Error(video.error.message));
          video.src = 'data:video/webm;base64,' + data;
        }), bytes.toString('base64'));
        assert.deepEqual(size, [160, 120], name);
      }
    }
  } finally { await browser.close(); }
}, { retries: 1, exit: 1 }));

test('CLI trace overrides config and records request-only and empty tests', live, t => run(t, `
  import assert from 'node:assert/strict';
  import { createServer } from 'node:http';
  import { once } from 'node:events';
  import { test } from '@playwright/test';
  test('request', async ({ request }, info) => {
    const server = createServer((_, response) => response.end('artifact response')).listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const result = await request.get('http://127.0.0.1:' + server.address().port + '/artifact');
      assert.equal(await result.text(), 'artifact response');
      await info.attach('message', { body: 'artifact attachment', contentType: 'text/plain' });
    } finally { server.close(); }
  });
  test('empty', () => {});
`, { trace: 'off' }, async results => {
  await checkTrace(attachment(results.request[0], 'trace', 'application/zip'), (entries, contexts) => {
    assert.ok(entries.some(name => name.startsWith('attachments/')));
    assert.ok(contexts.some(context => context.resources.some(resource => resource.request.url.endsWith('/artifact'))));
  });
  await checkTrace(attachment(results.empty[0], 'trace', 'application/zip'), entries => assert.ok(entries.includes('test.trace')));
}, { args: ['--trace', 'on'] }));
