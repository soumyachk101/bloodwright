import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const executablePath = process.env.BLOODWRIGHT_TEST_CHROME;
const live = {
  skip: !executablePath && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests' || process.platform === 'win32' && 'Requires a POSIX shell wrapper',
  timeout: 90_000,
};
const cli = fileURLToPath(new URL('../cli.js', import.meta.url));

/** A folder with `files` and a wrapper of Chrome, called `browser`, that records each launch. `run` returns the output and the lines the tests logged. */
async function project(t, files, browser = 'chrome-headless-shell') {
  const dir = await mkdtemp(join(tmpdir(), 'bloodwright-workers-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const [launches, log, wrapper] = ['launches', 'log', browser].map(name => join(dir, name));
  await writeFile(wrapper, `#!/bin/sh\necho launch >> '${launches}'\nexec '${executablePath}' "$@"\n`);
  await chmod(wrapper, 0o755);
  for (const [name, source] of Object.entries(files)) {
    await writeFile(join(dir, name), name.includes('.spec.') ? `import { appendFileSync } from 'node:fs';
      import { test, expect } from '@playwright/test';
      const log = text => appendFileSync(${JSON.stringify(log)}, text + '\\n');\n` + source : source);
  }
  const lines = async path => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean);
  return async (...args) => {
    await Promise.all([launches, log].map(path => rm(path, { force: true })));
    const { stdout } = await exec(process.execPath, [cli, 'test', '--reporter', 'summary', '--executable-path', wrapper, ...args],
      { cwd: dir, timeout: 80_000 }).catch(error => error);
    return { stdout, log: await lines(log), launches: (await lines(launches)).length };
  };
}

const config = (settings = '') => `export default { testDir: '.', ${settings} };`;

test('half of the CPU cores are used by default, and a file without a config stays on one worker in order', async t => {
  const body = name => `for (const id of [1, 2, 3]) test('t' + id, async ({}, info) => {
    await new Promise(resolve => setTimeout(resolve, 50));
    log('${name}' + id + ' ' + info.workerIndex + ' ' + info.config.workers);
  });`;
  const run = await project(t, { 'a.spec.mjs': body('a'), 'b.spec.mjs': body('b') });
  const { stdout, log } = await run();
  assert.match(stdout, /6 passed, 0 failed/);
  for (const name of ['a', 'b']) {
    const own = log.filter(line => line.startsWith(name)).map(line => line.split(' '));
    assert.deepEqual(own.map(([id]) => id), [1, 2, 3].map(id => name + id));
    assert.equal(new Set(own.map(([, worker]) => worker)).size, 1);
    assert.equal(own[0][2], String(Math.max(1, Math.floor(availableParallelism() / 2))));
  }
});

test('workers share one browser, except for files that use the clipboard', live, async t => {
  const plain = `test('works', async ({ page, context }) => {
    await page.setContent('<p>Ready</p>');
    await expect(page.locator('p')).toHaveText('Ready');
    expect(context.pages()).toHaveLength(1);
  });`;
  const copies = text => `import { copy } from './helper.mjs';
    test('copies', async ({ page, context, browser }) => {
      await page.route('https://copy.test/', route => route.fulfill({ contentType: 'text/html', body: 'Copy' }));
      await page.goto('https://copy.test/');
      log(await copy(page, '${text}'));
      expect(browser.contexts()).toEqual([context]);
    });`;
  const helper = `export async function copy(page, text) {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.evaluate(text => navigator.clipboard.writeText(text), text);
    await page.waitForTimeout(700);
    return page.evaluate(() => navigator.clipboard.readText());
  }`;
  const run = await project(t, { 'playwright.config.mjs': config('workers: 2'), 'a.spec.mjs': plain, 'b.spec.mjs': plain,
    'c.spec.mjs': copies('one'), 'd.spec.mjs': copies('two'), 'helper.mjs': helper });

  const shared = await run('a.spec', 'b.spec');
  assert.match(shared.stdout, /2 passed, 0 failed/);
  assert.equal(shared.launches, 1);
  const separate = await run('a.spec', 'b.spec', '--no-share-browser');
  assert.match(separate.stdout, /2 passed, 0 failed/);
  assert.equal(separate.launches, 2);
  const copied = await run('c.spec', 'd.spec');
  assert.match(copied.stdout, /2 passed, 0 failed/);
  assert.deepEqual(copied.log.sort(), ['one', 'two']);
  assert.equal(copied.launches, 2);
});

test('workers share full Chrome only with --share-browser', live, async t => {
  const body = `test('opens', async ({ page }) => { await page.setContent('<p>Ready</p>'); });`;
  const run = await project(t, { 'playwright.config.mjs': config('workers: 2'), 'a.spec.mjs': body, 'b.spec.mjs': body }, 'chrome');
  assert.equal((await run()).launches, 2);
  assert.equal((await run('--share-browser')).launches, 1);
});

test('a fifth worker starts a second shared browser', live, async t => {
  const body = `test('opens', async ({ page }) => { await page.waitForTimeout(2000); });`;
  const run = await project(t, { 'playwright.config.mjs': config('workers: 5'), ...Object.fromEntries([1, 2, 3, 4, 5].map(id => [id + '.spec.mjs', body])) });
  const { stdout, launches } = await run();
  assert.match(stdout, /5 passed, 0 failed/);
  assert.equal(launches, 2);
});

test('projects share a browser when their launch options are equal', live, async t => {
  const run = await project(t, {
    'playwright.config.mjs': config(`workers: 3, projects: [{ name: 'one' }, { name: 'two', use: { viewport: { width: 400, height: 300 } } },
      { name: 'three', use: { launchOptions: { args: ['--lang=de'] } } }]`),
    'a.spec.mjs': `test('opens', async ({ page }) => { await page.waitForTimeout(700); log(String(page.viewportSize().width)); });`,
  });
  const { stdout, log, launches } = await run();
  assert.match(stdout, /3 passed, 0 failed/);
  assert.deepEqual(log.sort(), ['1280', '1280', '400']);
  assert.equal(launches, 2);
});

test('when a test ends the shared browser, the tests it interrupts run again and only that test fails', live, async t => {
  const waits = name => `for (const id of [1, 2]) test('${name}' + id, async ({ page }, info) => {
    log('${name}' + id + ' retry ' + info.retry);
    await page.setContent('<p>Ready</p>');
    await page.waitForTimeout(1500);
    await expect(page.locator('p')).toHaveText('Ready');
  });`;
  const run = await project(t, {
    'playwright.config.mjs': config('workers: 3'), 'a.spec.mjs': waits('a'), 'b.spec.mjs': waits('b'),
    'crash.spec.mjs': `test('crash', async ({ page }) => {
      log('crash');
      await page.waitForTimeout(700);
      const session = await page.context().newCDPSession(page);
      await session.send('Browser' + '.crash');
    });`,
  });
  const { stdout, log } = await run();
  assert.match(stdout, /4 passed, 1 failed/);
  assert.equal(log.filter(line => line === 'crash').length, 2);
  assert.equal(log.filter(line => line === 'a1 retry 0').length, 2);
  assert.ok(log.every(line => !line.includes('retry 1')), log.join('\n'));
});

test('the next test gets a new page after one that used a lot of memory, and after 50 tests', live, async t => {
  const spec = (count, body = '') => `for (let id = 0; id < ${count}; id++) test('t' + id, async ({ page }) => {
    await page.setContent('<p>Ready</p>');
    ${body}
    log(page.targetId);
  });`;
  const run = await project(t, { 'playwright.config.mjs': config('workers: 1'), 'small.spec.mjs': spec(52),
    'large.spec.mjs': spec(2, 'await page.evaluate(() => { globalThis.kept = Array.from({ length: 5e6 }, (_, index) => ({ index })); });') });
  const small = await run('small.spec');
  assert.match(small.stdout, /52 passed/);
  assert.deepEqual([new Set(small.log).size, small.log.lastIndexOf(small.log[0])], [2, 49]);
  const large = await run('large.spec');
  assert.match(large.stdout, /2 passed/);
  assert.equal(new Set(large.log).size, 2);
});
