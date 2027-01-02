import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { expect, Page } from 'bloodwright-core/runner';
import { watchTargets } from '../runner-targets.js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const executablePath = process.env.BLOODWRIGHT_TEST_CHROME;
const live = { skip: !executablePath && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 30_000 };

async function spec(t, source, name = 'feature.spec.ts') {
  const root = await mkdtemp(join(tmpdir(), 'bloodwright-runner-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, name);
  await writeFile(path, source);
  return { path, root };
}

function run(path, ...args) {
  return exec(process.execPath, [cli, 'test', '--reporter', 'summary', path, ...args], { timeout: 20_000 });
}

test('runner synchronous matchers and negation', () => {
  expect(NaN).toBe(NaN);
  expect({ items: [1] }).toEqual({ items: [1] });
  expect([1, 2]).toContain(2);
  expect('abc').toMatch(/^a/);
  expect('abc').toHaveLength(3);
  expect(null).toBeFalsy();
  expect('abc').toBeTruthy();
  expect(1).not.toBe(2);
  assert.throws(() => expect(1).not.not.toBe(2), /toBe/);
});

test('runner toBeCloseTo uses default and explicit precision', async () => {
  expect(0.1 + 0.2).toBeCloseTo(0.3);
  expect(39.75).toBeCloseTo(40, 0);
  expect(39.5).not.toBeCloseTo(40, 0);
  expect(Infinity).toBeCloseTo(Infinity);
  expect(-Infinity).not.toBeCloseTo(Infinity);
  expect(NaN).not.toBeCloseTo(NaN);
  assert.throws(() => expect(39.75).toBeCloseTo(40), /toBeCloseTo/);
  assert.throws(() => expect(1n).toBeCloseTo(1), TypeError);
  assert.throws(() => expect(1).toBeCloseTo('1'), TypeError);
  await expect.poll(() => 39.75, { timeout: 50 }).toBeCloseTo(40, 0);
});

test('runner stringContaining matches strings inside equality and object subsets', () => {
  const table = expect.stringContaining('was read as <table>');
  expect(['text was read as <table>']).toEqual([table]);
  expect({ warnings: [{ message: 'text was read as <table>', code: 'HTML_LABEL_EMPTIED' }] })
    .toMatchObject({ warnings: [{ message: table }] });
  expect('').toEqual(expect.stringContaining(''));
  expect(['unrelated', 42]).not.toEqual([table, table]);
  expect(42).not.toEqual(expect.stringContaining(''));
  assert.throws(() => expect(['unrelated']).toEqual([table]), /toEqual/);
  assert.throws(() => expect({ message: 42 }).toMatchObject({ message: table }), /toMatchObject/);
  assert.throws(() => expect.stringContaining(/text/), /Expected is not a string/);
});

test('runner arrayContaining matches an unordered subset with nested matchers', () => {
  const expected = expect.arrayContaining([expect.stringContaining('Customer'), { name: 'Payment' }]);
  expect([{ name: 'Payment' }, 'Catalogue', 'Customer account']).toEqual(expected);
  expect({ names: ['Auditor', 'Customer', 'extra'] }).toMatchObject({
    names: expect.arrayContaining(['Customer', 'Auditor']),
  });
  expect(['Customer account']).not.toEqual(expected);
  expect('Customer account').not.toEqual(expected);
  expect([]).toEqual(expect.arrayContaining([]));
  assert.throws(() => expect(['Customer account']).toEqual(expect.arrayContaining('Customer')), TypeError);
});

test('toHaveProperty checks nested paths and optional values', async () => {
  const value = { ok: true, undef: undefined, data: { items: [{ id: 1, tags: ['a'] }], 'a.b': { 'c"d': 2 } } };
  expect(value).toHaveProperty('ok');
  expect(value).toHaveProperty('undef');
  expect(value).toHaveProperty('undef', undefined);
  expect(value).not.toHaveProperty('ok', undefined);
  expect(value).toHaveProperty('data.items[0].id', 1);
  expect(value).toHaveProperty(['data', 'items', '0', 'tags', '0'], 'a');
  expect(value).toHaveProperty('data.items[0]', { id: 1, tags: ['a'] });
  expect([{ id: 1 }]).toHaveProperty('[0].id', 1);
  expect(value).toHaveProperty(["data", "a.b", 'c"d'], 2);
  expect(value).not.toHaveProperty('missing');
  expect(value).not.toHaveProperty('data.items[1]');
  expect(value).not.toHaveProperty('ok', false);
  assert.throws(() => expect(null).not.toHaveProperty('ok'), /must not be null nor undefined/);
  assert.throws(() => expect(value).not.toHaveProperty([]), /must not be an empty array/);
  assert.throws(() => expect(value).toHaveProperty('ok', undefined), /toHaveProperty/);
  assert.throws(() => expect(value).toHaveProperty('ok', false), /toHaveProperty/);
  assert.throws(() => expect(value).not.toHaveProperty('ok', true), /not\.toHaveProperty/);
  assert.throws(() => expect(value).toHaveProperty(null), /path must be a string or array/);
  await expect.poll(() => value, { timeout: 50 }).toHaveProperty('data.items[0].id', 1);
});
test('runner resolves extensionless spec imports and runs nested steps', async (t) => {
  const { path, root } = await spec(t, `
    import assert from 'node:assert/strict';
    import { test } from '@playwright/test';
    import { value as ts } from './one';
    import { value as mts } from './two';
    import { value as js } from './three';
    import { value as mjs } from './four';
    import { value as tsIndex } from './five';
    import { value as jsIndex } from './six';
    test('steps', async () => {
      assert.deepEqual([ts, mts, js, mjs, tsIndex, jsIndex], [1, 2, 3, 4, 5, 6]);
      assert.equal(await test.step('outer', () => test.step('inner', () => 42)), 42);
      assert.equal(await test.step('no result', () => {}), undefined);
      await assert.rejects(test.step('failure', () => { throw new Error('step failed'); }), /step failed/);
    });
  `);
  await Promise.all(['five', 'six'].map(dir => mkdir(join(root, dir))));
  await Promise.all(['one.ts', 'two.mts', 'three.js', 'four.mjs', 'five/index.ts', 'six/index.js'].map((name, i) =>
    writeFile(join(root, name), 'export const value = ' + (i + 1))));
  assert.match((await run(path)).stdout, /1 passed, 0 failed, 0 skipped/);
  const missing = join(root, 'missing.spec.ts');
  await writeFile(missing, "import './does-not-exist';");
  await assert.rejects(run(missing), /Cannot find module .*does-not-exist/);
});

test('runner resolves extensionless local imports with dots in the basename', async (t) => {
  const { path, root } = await spec(t, `
    import assert from 'node:assert/strict';
    import { test } from '@playwright/test';
    import { answer } from './my.helper';
    import { label } from './sub.dir.v1';
    import { exact } from './explicit.file.js';
    test('dotted imports', () => {
      assert.equal(answer, 42);
      assert.equal(label, 'v1');
      assert.equal(exact, 'js');
    });
  `);
  await mkdir(join(root, 'sub.dir.v1'));
  await writeFile(join(root, 'my.helper.ts'), 'export const answer: number = 42;');
  await writeFile(join(root, 'sub.dir.v1/index.ts'), "export const label: string = 'v1';");
  await writeFile(join(root, 'explicit.file.js'), "export const exact = 'js';");
  assert.match((await run(path)).stdout, /1 passed, 0 failed, 0 skipped/);
  const missing = join(root, 'missing-dot.spec.ts');
  await writeFile(missing, "import './missing.helper';");
  await assert.rejects(run(missing), /Cannot find module .*missing\.helper/);
});

test('runner supports conditional test.skip at file and describe scope', async (t) => {
  const { root } = await spec(t, `
    import { test } from '@playwright/test';
    test.skip(false, 'only when env is set');
    test('file active', () => {});
    test.describe('active group', () => {
      test.skip(false, 'keep running');
      test('group active', () => {});
    });
    test.describe('skipped group', () => {
      test.skip(true, 'skip group');
      test('group skipped', () => { throw new Error('skipped group test ran'); });
      test.describe('nested', () => {
        test('nested skipped', () => { throw new Error('nested skipped test ran'); });
      });
    });
    test.describe.serial('serial skipped', () => {
      test('declared before skip', () => { throw new Error('serial skipped test ran'); });
      test.skip();
    });
  `, 'active.spec.ts');
  await writeFile(join(root, 'skipped.spec.ts'), `
    import { test } from '@playwright/test';
    test.skip(true, 'skip entire file');
    test.beforeAll(() => { throw new Error('skipped file beforeAll ran'); });
    test('file skipped', () => { throw new Error('skipped file test ran'); });
  `);
  const { stdout } = await run(root, '--executable-path', '/missing-browser');
  assert.equal(stdout.trim(), '2 passed, 0 failed, 4 skipped');
});

test('runner evaluates scoped skip predicates with resolved fixtures before per-test hooks', async (t) => {
  const { path, root } = await spec(t, `
    import assert from 'node:assert/strict';
    import { test as base } from '@playwright/test';
    const test = base.extend({
      service: [async ({ browserName }, use) => { await use(browserName); }, { scope: 'worker' }],
      label: async ({ service }, use, info) => {
        await use(service + ':' + info.title);
        console.log('released:' + info.title);
      },
    });
    test.skip(({ javaScriptEnabled }) => !javaScriptEnabled, 'requires JavaScript');
    test.describe('conditional group', () => {
      test.beforeEach(({}, info) => assert.notEqual(info.title, 'skipped'));
      test.skip(async ({ label, service }, info) => {
        assert.equal(service, 'chromium');
        assert.equal(label, 'chromium:' + info.title);
        return info.title === 'skipped' ? 'skip' : '';
      });
      test('skipped', () => assert.fail('skipped test body ran'));
      test.describe('nested', () => {
        test('active', ({ label }) => assert.equal(label, 'chromium:active'));
      });
    });
    test('sibling', ({ javaScriptEnabled }) => assert.equal(javaScriptEnabled, true));
  `);
  const config = join(root, 'playwright.config.mjs');
  await writeFile(config, `
    export default { projects: [
      { name: 'default' },
      { name: 'no-js', use: { javaScriptEnabled: false } },
    ] };
  `);
  const { stdout } = await run(path, '--config', config, '--workers', '2', '--durations',
    '--executable-path', '/missing-browser');
  assert.match(stdout, /SKIP \[default\].* › skipped/);
  assert.match(stdout, /released:skipped/);
  assert.match(stdout, /released:active/);
  assert.doesNotMatch(stdout, /released:sibling/);
  assert.match(stdout, /2 passed, 0 failed, 4 skipped/);
});

test('runner reports skip predicate errors as test failures', async (t) => {
  const { path } = await spec(t, `
    import assert from 'node:assert/strict';
    import { test } from '@playwright/test';
    test.describe('error', () => {
      test.skip(() => { throw new Error('predicate failed'); });
      test.beforeEach(() => assert.fail('beforeEach ran'));
      test.afterEach(() => assert.fail('afterEach ran'));
      test('affected', () => assert.fail('test body ran'));
    });
    test.describe('invalid scope', () => {
      test('runtime', () => test.skip(() => true));
    });
    test('unaffected', () => {});
  `);
  await assert.rejects(run(path), error => {
    assert.match(error.stdout, /1 passed, 2 failed, 0 skipped/);
    assert.match(error.stderr, /Error: predicate failed/);
    assert.match(error.stderr, /Function-valued test.skip must be registered at file or describe scope/);
    assert.doesNotMatch(error.stderr, /AssertionError/);
    return true;
  });
});

test('runner honors describe configuration for scheduling, retries and timeout', async (t) => {
  const { path, root } = await spec(t, `
    import assert from 'node:assert/strict';
    import { access, writeFile } from 'node:fs/promises';
    import { setTimeout as delay } from 'node:timers/promises';
    import { test } from '@playwright/test';
    test.describe.configure({ mode: 'parallel', retries: 1, timeout: 2000 });
    const released = new URL('./released', import.meta.url);
    test('blocked', async ({}, info) => {
      assert.equal(info.timeout, 2000);
      while (!await access(released).then(() => true, () => false)) await delay(20);
      assert.equal(info.retry, 1);
    });
    test.describe('override', () => {
      test.describe.configure({ timeout: 1000, retries: 0 });
      test('release', async ({}, info) => {
        assert.equal(info.timeout, 1000);
        await writeFile(released, '');
      });
    });
  `);
  const config = join(root, 'playwright.config.mjs');
  await writeFile(config, 'export default { fullyParallel: false };');
  assert.equal((await run(path, '--config', config, '--workers', '2')).stdout.trim(),
    '2 passed, 0 failed, 0 skipped');
  const invalid = join(root, 'invalid.spec.ts');
  await writeFile(invalid, `
    import { test } from '@playwright/test';
    test.describe.configure({ mode: 'unknown' });
  `);
  await assert.rejects(run(invalid), /Invalid describe mode: unknown/);
});

test('runner infers baseURL from a single webServer port unless use overrides it', async (t) => {
  const server = createServer((req, res) => res.end(req.url));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { port } = server.address();
  const { path, root } = await spec(t, `
    import assert from 'node:assert/strict';
    import { test } from '@playwright/test';
    test('request uses baseURL', async ({ baseURL, request }) => {
      assert.ok(['http://localhost:${port}', 'http://localhost:${port}/explicit/'].includes(baseURL));
      assert.equal(await (await request.get('probe')).text(), new URL('probe', baseURL).pathname);
      console.log('baseURL:' + baseURL);
    });
  `);
  const config = join(root, 'playwright.config.mjs');
  await writeFile(config, `
    export default {
      webServer: { port: ${port}, command: 'not-needed', reuseExistingServer: true },
      projects: [{ name: 'inferred' }, { name: 'explicit', use: { baseURL: 'http://localhost:${port}/explicit/' } }],
    };
  `);
  const { stdout } = await run(path, '--config', config, '--executable-path', '/missing-browser');
  const lines = stdout.trim().split('\n');
  // The two projects run in parallel workers, so their log lines can arrive in either order.
  assert.deepEqual(lines.slice(0, 2).sort(), [
    'baseURL:http://localhost:' + port, 'baseURL:http://localhost:' + port + '/explicit/',
  ].sort());
  assert.equal(lines[2], '2 passed, 0 failed, 0 skipped');
});

test('page waitForURL matches current and future URLs, and resolves strings against baseURL only', live, async (t) => {
  const server = createServer((_req, res) => res.end('<a href="#anchor">anchor</a>'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const baseURL = 'http://127.0.0.1:' + server.address().port;
  const { path } = await spec(t, `
    import assert from 'node:assert/strict';
    import { test } from '@playwright/test';
    test.use({ baseURL: ${JSON.stringify(baseURL)} });
    test('wait for matched URL', async ({ page }) => {
      await Promise.all([page.waitForURL('/section/page'), page.goto('/section/page')]);
      await page.waitForURL(new RegExp('/section/page$', 'g'));
      const hash = page.waitForURL('/section/page#anchor');
      await page.locator('a').click();
      await hash;
      await page.waitForURL(url => url.hash === '#anchor', { waitUntil: 'commit' });
      await assert.rejects(page.waitForURL('#anchor', { timeout: 30 }), /Timeout 30ms exceeded/);
      await assert.rejects(page.waitForURL(42), /url parameter should be string, RegExp, URLPattern or function/);
    });
    test.describe('without baseURL', () => {
      test.use({ baseURL: undefined });
      test('a string is a glob for the whole URL', async ({ page }) => {
        await page.goto(${JSON.stringify(baseURL + '/section/start')});
        await Promise.all([page.waitForURL('**/next'), page.goto(${JSON.stringify(baseURL + '/section/next')})]);
        await assert.rejects(page.waitForURL('next', { timeout: 30 }), /Timeout 30ms exceeded/);
      });
    });
  `);
  assert.equal((await run(path, '--executable-path', executablePath)).stdout.trim(), '2 passed, 0 failed, 0 skipped');
});

test('test completion cancels unfinished locator assertions without crashing a worker', live, async (t) => {
  const { path } = await spec(t, `
    import assert from 'node:assert/strict';
    import { expect, test } from '@playwright/test';
    test('unawaited assertion', async ({ page }) => {
      await page.setContent('<p>present</p>');
      expect(page.locator('p')).toHaveText('missing');
    });
    test('awaited assertion', async ({ page }) => {
      await page.setContent('<p>present</p>');
      await assert.rejects(expect(page.locator('p')).toHaveText('missing', { timeout: 30 }), /toHaveText/);
      await expect(page.locator('p')).toHaveText('present');
    });
  `);
  const { stdout } = await run(path, '--workers', '2', '--executable-path', executablePath);
  assert.equal(stdout.trim(), '2 passed, 0 failed, 0 skipped');
});

test('runner keeps array fixture values distinct from fixture option tuples', async (t) => {
  const { path } = await spec(t, `
    import assert from 'node:assert/strict';
    import { test as base } from '@playwright/test';
    const test = base.extend({
      statuses: ['active', 'completed'],
      empty: [],
      records: ['first', { label: 'second' }],
      nested: ['first', ['second']],
      nullable: ['first', null],
      option: [['active', 'completed'], { option: true }],
      setupTuple: [async ({ statuses }, use) => { await use(statuses.join('/')); }, {}],
    });
    test('fixture values', ({ statuses, empty, records, nested, nullable, option, setupTuple }) => {
      assert.deepEqual(statuses, ['active', 'completed']);
      assert.deepEqual(empty, []);
      assert.deepEqual(records, ['first', { label: 'second' }]);
      assert.deepEqual(nested, ['first', ['second']]);
      assert.deepEqual(nullable, ['first', null]);
      assert.deepEqual(option, statuses);
      assert.equal(setupTuple, 'active/completed');
    });
  `);
  assert.match((await run(path)).stdout, /1 passed, 0 failed, 0 skipped/);
});

test('runner resolves only the top-level names in nested fixture bindings', async t => {
  const { path } = await spec(t, `
    import assert from 'node:assert/strict';
    import { test as base } from '@playwright/test';
    const test = base.extend({
      pages: { form: { name: 'bank' }, list: ['first', 'last'] },
      label: 'account',
      summary: async ({ pages: { form: { name }, list: [first, last] }, label: kind }, use) => {
        await use([name, first, last, kind]);
      },
    });
    test('nested fixtures', ({ pages: { form, list }, summary }) => {
      assert.equal(form.name, 'bank');
      assert.deepEqual(list, ['first', 'last']);
      assert.deepEqual(summary, ['bank', 'first', 'last', 'account']);
    });
    test('no fixture dependencies', ({}) => {});
  `);
  assert.match((await run(path)).stdout, /2 passed, 0 failed, 0 skipped/);

  const invalid = await spec(t, `
    import { test } from '@playwright/test';
    test('unsupported rest binding', ({ page: { url }, ...rest }) => {});
  `);
  await assert.rejects(run(invalid.path), /Unsupported fixture binding: \.\.\.rest/);
});

test('test.use scopes custom options and leaves unrelated fixtures unchanged', async t => {
  const { root, path } = await spec(t, `
    import assert from 'node:assert/strict';
    import { test, child, unrelated } from './options';
    assert.throws(() => test.use({ typo: true }), /Unsupported lightweight runner fixture option: typo/);
    assert.throws(() => test.use({ ordinary: true }), /Unsupported lightweight runner fixture option: ordinary/);
    test.use({ flag: true, labels: ['file'] });
    child('file', ({ flag, labels, combined }) => {
      assert.deepEqual([flag, labels, combined], [true, ['file'], 'file']);
    });
    test.describe('nested', () => {
      test.use({ flag: false, labels: [] });
      test('overrides', ({ flag, labels, combined }) => {
        assert.deepEqual([flag, labels, combined], [false, [], '']);
      });
      test.describe('reset', () => {
        test.use({ labels: undefined });
        test('default', ({ labels, combined }) => {
          assert.deepEqual([labels, combined], [['default'], 'default']);
        });
      });
    });
    test('file values restored', ({ flag, combined }) => assert.deepEqual([flag, combined], [true, 'file']));
    unrelated('same name is independent', ({ flag }) => assert.equal(flag, 'unrelated'));
  `);
  await writeFile(join(root, 'options.ts'), `
    import { test as base } from '@playwright/test';
    export const test = base.extend({
      flag: [false, { option: true }],
      ordinary: false,
      labels: [['default'], { option: true, scope: 'worker' }],
      combined: [async ({ labels }, use) => { await use(labels.join('/')); }, { scope: 'worker' }],
    });
    export const child = test.extend({ flag: false });
    export const unrelated = base.extend({ flag: ['unrelated', { option: true }] });
  `);
  await writeFile(join(root, 'other.spec.ts'), `
    import assert from 'node:assert/strict';
    import { test } from './options';
    test('file defaults', ({ flag, labels }) => assert.deepEqual([flag, labels], [false, ['default']]));
  `);
  assert.equal((await run(path, '--workers', '1')).stdout.trim(), '5 passed, 0 failed, 0 skipped');
  assert.equal((await run(root, '--workers', '2')).stdout.trim(), '6 passed, 0 failed, 0 skipped');
});

test('runner overrides built-in fixtures and accepts option values', live, async (t) => {
  const { path } = await spec(t, `
    import assert from 'node:assert/strict';
    import { test as base } from '@playwright/test';
    const calls = [];
    const parent = base.extend({
      metadata: { enabled: true },
      browser: async ({ browser }, use) => {
        calls.push('browser');
        await use(browser);
      },
      context: async ({ context, browser }, use) => {
        assert.equal(context.browser(), browser);
        calls.push('context');
        await use(context);
      },
      page: async ({ page, context }, use) => {
        assert.equal(page.context(), context);
        calls.push('page');
        await page.setContent('<h1>fixture</h1>');
        await use(page);
      },
    });
    const test = parent.extend({
      page: async ({ page }, use) => {
        calls.push('child page');
        await use(page);
      },
    });
    test('nested override', async ({ page, metadata }) => {
      assert.deepEqual(calls, ['browser', 'context', 'page', 'child page']);
      assert.equal(await page.locator('h1').textContent(), 'fixture');
      assert.equal(metadata.enabled, true);
    });
  `);
  assert.match((await run(path, '--executable-path', executablePath)).stdout, /1 passed, 0 failed, 0 skipped/);
});

test('runner TodoMVC locator actions, accessible names and assertions', live, async (t) => {
  const { path } = await spec(t, `
    import assert from 'node:assert/strict';
    import { test, expect } from '@playwright/test';
    test('native locators', async ({ page }) => {
      await page.setContent('<span id="ref">Reference</span><label for="first">Label</label>'
        + '<input id="first" aria-labelledby="ref" aria-label="ARIA" placeholder="Place" title="Title">'
        + '<label>Associated<input id="second" aria-label="ARIA" placeholder="Place"></label>'
        + '<label>Label<input id="third" placeholder="Place" title="Title"></label>'
        + '<textarea id="fourth" placeholder="Place"></textarea>'
        + '<input id="fifth" title="Title"><button>Click me</button>'
        + '<input id="sixth" placeholder="Input hint" title="Input title">'
        + '<textarea id="seventh" placeholder="Textarea hint" title="Textarea title"></textarea>'
        + '<ul><li class="ready">Task 1</li><li class="pending">Task 2</li></ul>');
      for (const [name, id] of [['Reference', 'first'], ['ARIA', 'second'], ['Label', 'third'], ['Place', 'fourth'], ['Title', 'fifth']]) {
        await expect(page.getByRole('textbox', { name, exact: true })).toHaveAttribute('id', id);
      }
      for (const [title, hint, id] of [['Input title', 'Input hint', 'sixth'], ['Textarea title', 'Textarea hint', 'seventh']]) {
        await expect(page.getByRole('textbox', { name: title, exact: true })).toHaveAttribute('id', id);
        await expect(page.getByRole('textbox', { name: hint, exact: true })).toHaveCount(0);
      }
      const field = page.getByRole('textbox', { name: 'Place' });
      await expect(field).toBeEmpty();
      await field.fill(' ');
      await expect(field).not.toBeEmpty();
      await page.evaluate(() => setTimeout(() => { document.querySelector('textarea').value = ''; }, 40));
      await expect(field).toBeEmpty();
      const button = page.getByRole('button');
      await button.evaluate(el => {
        el.addEventListener('dblclick', e => { el.dataset.clicks = e.detail; });
        el.addEventListener('custom', e => { el.dataset.detail = e.detail.value; });
      });
      await button.dblclick();
      await expect(button).toHaveAttribute('data-clicks', '2');
      await button.dispatchEvent('custom', { detail: { value: 'event' } });
      await expect(button).toHaveAttribute('data-detail', 'event');
      await assert.rejects(page.locator('aside').dispatchEvent('custom', {}, { timeout: 40 }), /element not found/);
      const items = page.locator('li');
      await expect(items).toHaveClass(['ready', /pending/]);
      await expect(items).not.toHaveClass(['pending', 'ready']);
      await expect(items.first()).toHaveClass('ready');
      await expect(page.locator('aside')).toHaveClass([]);
      await assert.rejects(expect(items).toHaveClass('ready'), /strict mode violation/);
      await page.evaluate(() => setTimeout(() => { document.querySelector('li').className = 'done'; }, 40));
      await expect(items).toHaveClass([/^done$/, 'pending']);
      const list = page.locator('ul');
      await expect(list).toMatchAriaSnapshot('- list:\\n  - listitem: /Task [0-9]/\\n  - listitem: "Task 2"');
      await expect(list).not.toMatchAriaSnapshot('- listitem: "Missing"');
      await expect(list).toMatchAriaSnapshot('- list:\\n  - /children: equal\\n  - listitem: "Task 1"\\n  - listitem: "Task 2"');
      await page.evaluate(() => setTimeout(() => { document.querySelector('li').textContent = 'Changed'; }, 40));
      await expect(list).toMatchAriaSnapshot('- listitem: "Changed"');
      await assert.rejects(expect(list).toMatchAriaSnapshot('- listitem: "Missing"', { timeout: 40 }), /toMatchAriaSnapshot/);
      await assert.rejects(expect(list).toMatchAriaSnapshot('invalid: template'), /Aria snapshot must be a YAML sequence/);
    });
  `);
  assert.match((await run(path, '--executable-path', executablePath)).stdout, /1 passed, 0 failed, 0 skipped/);
});

test('runner ARIA snapshots use raw link destinations', live, async (t) => {
  const { path } = await spec(t, `
    import { test, expect } from '@playwright/test';
    test('link destinations', async ({ page }) => {
      await page.setContent('<base href="https://example.invalid/"><nav>'
        + '<a href="./guide">Guide</a><a href="">Home</a><span role="link">No URL</span></nav>');
      const guide = page.getByRole('link', { name: 'Guide' });
      await expect(guide).toMatchAriaSnapshot('- link "Guide":\\n  - /url: "./guide"');
      await expect(page.locator('nav')).toMatchAriaSnapshot('- navigation:\\n'
        + '  - link "Guide":\\n    - /url: "./guide"\\n  - link "Home":\\n    - /url: ""');
      await expect(guide).not.toMatchAriaSnapshot('- link "Guide":\\n  - /url: "https://example.invalid/guide"');
      await expect(page.getByRole('link', { name: 'No URL' })).not.toMatchAriaSnapshot('- link "No URL":\\n  - /url: "./guide"');
    });
  `);
  assert.match((await run(path, '--executable-path', executablePath)).stdout, /1 passed, 0 failed, 0 skipped/);
});

test('runner click waits for the button to settle and rechecks the hit after moving the mouse', live, async (t) => {
  const { path } = await spec(t, `
    import assert from 'node:assert/strict';
    import { test } from '@playwright/test';
    test('moving button', async ({ page }) => {
      await page.setContent('<button id="moving" style="position:absolute;top:0"><span>Click</span></button>');
      await page.evaluate(() => {
        const button = document.querySelector('#moving');
        window.clicks = [];
        let frames = 0;
        button.onclick = () => window.clicks.push(frames);
        function move() {
          button.style.top = frames++ % 2 ? '0px' : '200px';
          if (frames < 12) requestAnimationFrame(move);
        }
        requestAnimationFrame(move);
      });
      await page.locator('#moving').click();
      assert.deepEqual(await page.evaluate('window.clicks'), [12]);

      await page.setContent('<button id="covered">Click</button>');
      await page.evaluate(() => {
        const button = document.querySelector('#covered');
        window.hits = [];
        button.onclick = () => window.hits.push('button');
        button.addEventListener('mousemove', () => {
          const cover = document.createElement('aside');
          cover.style.cssText = 'position:fixed;inset:0';
          cover.onclick = () => window.hits.push('cover');
          document.body.append(cover);
          setTimeout(() => cover.remove(), 100);
        }, { once: true });
      });
      await page.locator('#covered').click();
      assert.deepEqual(await page.evaluate('window.hits'), ['button']);
    });
  `);
  const { stdout } = await run(path, '--executable-path', executablePath);
  assert.match(stdout, /1 passed, 0 failed, 0 skipped/);
});

test('runner click invokes a handler attached on the first frame after load', live, async (t) => {
  const { path, root } = await spec(t, `
    import { expect, test } from '@playwright/test';
    test('toggles after load', async ({ page }) => {
      await page.addInitScript(() => {
        window.firstFrame = window.requestAnimationFrame.bind(window);
      });
      await page.goto(new URL('./toggle.html', import.meta.url).href);
      const button = page.locator('button');
      await button.click();
      await expect(button).toContainText('Toggle: true');
    });
  `);
  await writeFile(join(root, 'toggle.html'), `<!doctype html>
    <button>Toggle: false</button>
    <script>
      window.addEventListener('load', () => window.firstFrame(() => queueMicrotask(() => {
        const button = document.querySelector('button');
        button.addEventListener('click', () => { button.textContent = 'Toggle: true'; });
      })));
    </script>`);
  const { stdout } = await run(path, '--executable-path', executablePath);
  assert.match(stdout, /1 passed, 0 failed, 0 skipped/);
});

test('runner click preserves scroll for a visible target and sends a mouse move before pressing', live, async (t) => {
  const { path } = await spec(t, `
    import assert from 'node:assert/strict';
    import { test } from '@playwright/test';
    test('visible and offscreen buttons', async ({ page }) => {
      await page.setContent('<div style="height:3000px"></div><button id="visible">Click</button>'
        + '<div style="height:3000px"></div><button id="below">Below</button>');
      await page.evaluate(() => {
        window.seen = [];
        for (const type of ['mousemove', 'mousedown', 'click']) {
          addEventListener(type, event => window.seen.push(type + ':' + event.target.id));
        }
        scrollTo(0, 2900);
      });
      await page.locator('#visible').click();
      assert.deepEqual(await page.evaluate('[scrollY, ...window.seen]'),
        [2900, 'mousemove:visible', 'mousedown:visible', 'click:visible']);
      await page.locator('#below').click();
      const [scroll, last] = await page.evaluate('[scrollY, window.seen.at(-1)]');
      assert.ok(scroll > 2900);
      assert.equal(last, 'click:below');

      await page.setContent('<div id="scroller" style="height:50px;overflow:auto">'
        + '<div style="height:200px"></div><button id="nested">Nested</button></div>');
      await page.evaluate(() => {
        document.querySelector('#nested').onclick = () => { window.nestedClicked = true; };
      });
      await page.locator('#nested').click();
      assert.ok(await page.evaluate('document.querySelector("#scroller").scrollTop > 0 && window.nestedClicked'));
    });
  `);
  const { stdout } = await run(path, '--executable-path', executablePath);
  assert.match(stdout, /1 passed, 0 failed, 0 skipped/);
});

test('runner click can scroll a target out from under a fixed header', live, async (t) => {
  const { path } = await spec(t, `
    import assert from 'node:assert/strict';
    import { test } from '@playwright/test';
    test('fixed header', async ({ page }) => {
      await page.setContent('<header style="position:fixed;top:0;left:0;right:0;height:100px;z-index:1"></header>'
        + '<div style="height:1500px"></div><button id="target">Click</button>'
        + '<div style="height:1500px"></div>');
      await page.evaluate(() => {
        document.querySelector('#target').onclick = () => { window.clicked = true; };
        scrollTo(0, 1500);
      });
      assert.equal(await page.evaluate('document.elementFromPoint(20, 20).localName'), 'header');
      await page.locator('#target').click({ timeout: 1000 });
      assert.equal(await page.evaluate('window.clicked'), true);
      assert.ok(await page.evaluate('document.querySelector("#target").getBoundingClientRect().top > 100'));
    });
  `);
  const { stdout } = await run(path, '--executable-path', executablePath);
  assert.match(stdout, /1 passed, 0 failed, 0 skipped/);
});

test('runner type and press can focus a zero-size textarea and, as in Playwright, keep the focus for an unfocusable element', live, async (t) => {
  const { path } = await spec(t, `
    import assert from 'node:assert/strict';
    import { test } from '@playwright/test';
    test('focus', async ({ page }) => {
      await page.setContent('<textarea id="editor" style="position:absolute;width:0;height:0;padding:0;border:0;opacity:0"></textarea>'
        + '<button id="reset">Reset focus</button><div id="other">Unfocusable</div>');
      const editor = page.locator('#editor');
      await editor.press('a', { timeout: 1000 });
      await page.evaluate(() => document.querySelector('#reset').focus());
      await editor.type('bc', { timeout: 1000 });
      assert.equal(await editor.inputValue(), 'abc');
      await page.locator('#other').press('z', { timeout: 1000 });
      assert.equal(await editor.inputValue(), 'abcz');
    });
  `);
  const { stdout } = await run(path, '--executable-path', executablePath);
  assert.match(stdout, /1 passed, 0 failed, 0 skipped/);
});

test('runner locator timeouts distinguish missing, invisible, disabled, and covered elements', live, async (t) => {
  const { path } = await spec(t, `
    import assert from 'node:assert/strict';
    import { test } from '@playwright/test';
    test('click timeout reasons', async ({ page }) => {
      const button = page.locator('#button');
      const cases = [
        ['', /element not found/],
        ['<button id="button" style="visibility:hidden">Click</button>', /element not visible/],
        ['<button id="button" disabled>Click</button>', /element disabled/],
        ['<button id="button">Click</button><aside style="position:fixed;inset:0"></aside>',
          /element covered by <aside> at \\(.*?, .*?\\)/],
      ];
      for (const [html, reason] of cases) {
        await page.setContent(html);
        await assert.rejects(button.click({ timeout: 100 }), reason);
      }
      await page.setContent('<button id="button" style="position:absolute">Click</button>');
      await page.evaluate(() => {
        const target = document.querySelector('#button');
        const move = () => {
          target.style.top = target.style.top === '50px' ? '100px' : '50px';
          requestAnimationFrame(move);
        };
        requestAnimationFrame(move);
      });
      await assert.rejects(button.click({ timeout: 150 }), /element position not stable/);
    });
  `);
  const { stdout } = await run(path, '--executable-path', executablePath);
  assert.match(stdout, /1 passed, 0 failed, 0 skipped/);
});

test('runner pipelines independent session setup only after creating and attaching the page', async () => {
  const calls = [];
  const client = Object.assign(new EventEmitter(), {
    send(method, params, sessionId) {
      const pending = Promise.withResolvers();
      calls.push({ method, params, sessionId, ...pending });
      return pending.promise;
    },
  });
  const opening = Page.create(client, 'context', { colorScheme: 'dark' }, () => undefined);
  assert.deepEqual(calls.map(call => call.method), ['Target.setAutoAttach']);
  calls[0].resolve({});
  await setImmediate();
  assert.deepEqual(calls.map(call => call.method), ['Target.setAutoAttach', 'Target.createTarget']);
  assert.equal(calls[1].params.browserContextId, 'context');
  calls[1].resolve({ targetId: 'target' });
  await setImmediate();
  assert.equal(calls.length, 2);
  watchTargets(client).watch('context', () => {});
  client.emit('event', { method: 'Target.attachedToTarget', params: {
    sessionId: 'session', targetInfo: { targetId: 'target', browserContextId: 'context', url: '' },
  } });
  await setImmediate();
  const commands = calls.slice(2);
  assert.deepEqual(commands.map(call => call.method), [
    'Page.enable', 'Page.setLifecycleEventsEnabled', 'Page.getFrameTree', 'Target.setAutoAttach', 'Runtime.enable',
    'Network.enable', 'Log.enable', 'Emulation.setFocusEmulationEnabled',
    'Emulation.setDeviceMetricsOverride', 'Emulation.setEmulatedMedia',
  ]);
  assert(commands.every(call => call.sessionId === 'session'));
  for (const call of commands) call.resolve(call.method === 'Page.getFrameTree'
    ? { frameTree: { frame: { id: 'main', url: 'about:blank' } } } : {});
  await setImmediate();
  assert.deepEqual(calls.slice(2 + commands.length).map(call => call.method), ['Runtime.runIfWaitingForDebugger']);
  calls.at(-1).resolve({});
  const page = await opening;
  assert.equal(page.url(), 'about:blank');
  page.dispose();
});

test('runner caches the inspector without exposing it to page code', live, async (t) => {
  const { path } = await spec(t, `
    import assert from 'node:assert/strict';
    import { test, expect } from '@playwright/test';
    test('cached inspector', async ({ page }) => {
      let installs = 0;
      const send = page.client.send.bind(page.client);
      page.client.send = (method, params, sessionId) => {
        if (method === 'Runtime.evaluate' && params.contextId === undefined && params.expression.includes('async function inspect(')) installs++;
        return send(method, params, sessionId);
      };
      for (const text of ['first document', 'second document']) {
        await page.goto('data:text/html,<p>' + text + '</p>');
        const globals = () => Reflect.ownKeys(globalThis).map(String);
        const before = await page.evaluate(globals);
        const paragraph = page.locator('p');
        await expect(paragraph).toHaveText(text);
        assert.equal(await paragraph.evaluate(el => el.textContent), text);
        assert.equal(await paragraph.count(), 1);
        assert.deepEqual(await page.evaluate(globals), before);
      }
      assert.equal(installs, 2);
    });
  `);
  const { stdout } = await run(path, '--executable-path', executablePath);
  assert.match(stdout, /1 passed, 0 failed, 0 skipped/);
});

test('runner click checks two frames, pipelines a simple press, and rechecks after mouse movement', live, async (t) => {
  const { path } = await spec(t, `
    import assert from 'node:assert/strict';
    import { test } from '@playwright/test';
    test('click ordering', async ({ page }) => {
      await page.setContent('<button onclick="window.clicked = true">Click</button>');
      await page.evaluate(() => {
        const native = requestAnimationFrame;
        window.framesObserved = 0;
        window.requestAnimationFrame = callback => { window.framesObserved++; return native(callback); };
      });
      const send = page.client.send.bind(page.client);
      let pressedAck, pipelined;
      page.client.send = async (method, params, sessionId) => {
        if (method !== 'Input.dispatchMouseEvent') return send(method, params, sessionId);
        if (params.type === 'mousePressed') {
          pressedAck = false;
          const response = await send(method, params, sessionId);
          pressedAck = true;
          return response;
        }
        if (params.type === 'mouseReleased') pipelined = !pressedAck;
        return send(method, params, sessionId);
      };
      const button = page.locator('button');
      await button.click();
      assert.equal(await page.evaluate('window.framesObserved'), 2);
      assert.equal(await page.evaluate('window.clicked'), true);
      assert.equal(pipelined, true);
      await button.click({ delay: 1 });
      assert.equal(pipelined, false);
      await button.click({ clickCount: 2 });
      assert.equal(pipelined, true);
      await page.setContent('<button style="position:absolute;left:150px;top:50px">Click</button>'
        + '<aside hidden style="position:fixed;inset:0" onmousedown="window.wrongTarget=true"></aside>');
      await page.evaluate(() => document.querySelector('button').addEventListener('mouseenter', () => {
        document.querySelector('aside').hidden = false;
      }));
      await assert.rejects(button.click({ timeout: 150 }), /element covered by <aside>/);
      assert.equal(await page.evaluate('window.wrongTarget'), undefined);
    });
  `);
  const { stdout } = await run(path, '--executable-path', executablePath);
  assert.match(stdout, /1 passed, 0 failed, 0 skipped/);
});

test('a click whose target is covered or moves as the mouse arrives tries again, without a click elsewhere', live, async t => {
  const { path } = await spec(t, `
    import assert from 'node:assert/strict';
    import { once } from 'node:events';
    import { createServer } from 'node:http';
    import { test } from '@playwright/test';
    const html = '<style>body{margin:0}button{position:absolute;left:150px;top:50px}</style><button>Go</button>'
      + '<aside hidden style="position:fixed;inset:0"></aside>';
    const arrange = move => {
      const button = document.querySelector('button'), aside = document.querySelector('aside');
      window.events = [];
      for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click', 'dblclick']) {
        document.addEventListener(type, event => window.events.push(type + ' ' + event.target.localName));
      }
      button.addEventListener('mouseenter', () => {
        if (move) button.style.top = '200px';
        else { aside.hidden = false; setTimeout(() => { aside.hidden = true; }, 100); }
      }, { once: true });
    };
    const pressed = ['pointerdown button', 'mousedown button', 'mouseup button', 'click button'];
    for (const move of [false, true]) test(move ? 'moves' : 'covered', async ({ page }) => {
      await page.setContent(html);
      await page.evaluate(arrange, move);
      await page.locator('button').click();
      assert.deepEqual(await page.evaluate('events'), pressed);
      await page.locator('button').dblclick();
      assert.deepEqual(await page.evaluate('events.slice(4)'), [...pressed, ...pressed, 'dblclick button']);
      // The checks of a click end with it.
      await page.evaluate(() => { document.querySelector('aside').hidden = false; });
      await page.mouse.click(10, 10);
      assert.equal(await page.evaluate('events.at(-1)'), 'click aside');
    });
    test('in a frame', async ({ page }) => {
      await page.setContent('<iframe style="width:400px;height:300px"></iframe>');
      const frame = page.frames()[1];
      await frame.setContent(html);
      await frame.evaluate(arrange, true);
      await frame.locator('button').click();
      assert.deepEqual(await frame.evaluate('events'), pressed);
    });
    for (const method of ['click', 'dblclick']) test(method + ' on a link whose page does not answer', async ({ page }) => {
      const server = createServer(() => {}).listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        await page.setContent('<a href="http://127.0.0.1:' + server.address().port + '">Go</a>');
        await page.locator('a')[method]({ timeout: 3000, noWaitAfter: true });
      } finally {
        server.closeAllConnections();
        server.close();
      }
    });
    test('page that the click replaces or closes', async ({ page }) => {
      await page.setContent('<button onclick="document.open(); document.write(1); document.close()">Go</button>');
      await page.locator('button').click();
      assert.equal(await page.evaluate('document.body.textContent'), '1');
      const [popup] = await Promise.all([page.waitForEvent('popup'), page.evaluate(() => { window.open('about:blank'); })]);
      await popup.setContent('<button onclick="window.close()">Close</button>');
      // As in Playwright, the page can be gone before Chrome answers the click.
      const click = popup.locator('button').click({ timeout: 5000 }).catch(error => assert.match(error.message, /has been closed/));
      await Promise.all([popup.waitForEvent('close'), click]);
    });
  `);
  const { stdout } = await run(path, '--executable-path', executablePath);
  assert.match(stdout, /6 passed, 0 failed, 0 skipped/);
});

test('runner bounds a delayed locator click by its own timeout and releases the mouse', live, async (t) => {
  const { path } = await spec(t, `
    import assert from 'node:assert/strict';
    import { test } from '@playwright/test';
    test('click timeout', async ({ page }) => {
      await page.setContent('<button>Click</button>');
      await page.evaluate(() => {
        window.inputs = [];
        for (const type of ['mousedown', 'mouseup']) {
          document.addEventListener(type, event => window.inputs.push([type, event.buttons]));
        }
      });
      const button = page.locator('button');
      const start = performance.now();
      await assert.rejects(button.click({ delay: 3000, timeout: 500 }), /Timed out waiting for locator.*click/);
      assert(performance.now() - start < 2000);
      assert.deepEqual(await page.evaluate('window.inputs'), [['mousedown', 1], ['mouseup', 0]]);
      await button.click({ delay: 10, timeout: 0 });
      assert.deepEqual(await page.evaluate('window.inputs.slice(2)'), [['mousedown', 1], ['mouseup', 0]]);
    });
  `);
  const { stdout } = await run(path, '--executable-path', executablePath);
  assert.match(stdout, /1 passed, 0 failed, 0 skipped/);
});

test('runner test deadline reports a pending locator action but not a completed action', live, async (t) => {
  const { path } = await spec(t, `
    import { test } from '@playwright/test';
    test('pending action', async ({ page }) => {
      await page.locator('#missing').click({ timeout: 10_000 });
    });
    test('completed action', async ({ page }) => {
      await page.locator('#missing').waitFor({ state: 'detached' });
      await new Promise(() => {});
    });
  `);
  await assert.rejects(run(path, '--executable-path', executablePath, '--timeout', '300'), error => {
    assert.equal(error.code, 1);
    assert.match(error.stdout, /0 passed, 2 failed, 0 skipped/);
    assert.match(error.stderr, /Test timeout of 300ms exceeded\. Waiting for locator\("#missing"\)\.click\(\): element not found/);
    assert.match(error.stderr, /Test timeout of 300ms exceeded\.\n/);
    return true;
  });
});

test('runner rejects invalid workers and reports empty discovery without starting a browser', async (t) => {
  const { root } = await spec(t, 'export {};', 'helper.ts');
  await assert.rejects(run(root, '--workers', '0'), error => error.code === 1 && /positive integer/.test(error.stderr));
  await assert.rejects(run(root), error => error.code === 1 && /No tests found/.test(error.stderr));
});

test('runner loads TypeScript imports with no Playwright package in the spec tree and skips without Chrome', async (t) => {
  const { root } = await spec(t, `
    import { test, expect } from '@playwright/test';
    const title: string = 'skipped';
    test.skip(title, () => expect(false).toBeTruthy());
  `);
  const { stdout } = await run(root, '--executable-path', '/missing-browser');
  assert.equal(stdout.trim(), '0 passed, 0 failed, 1 skipped');
});

test('runner transforms TypeScript enums during discovery and in each worker without Node flags', async t => {
  const source = `
    import { test, expect } from '@playwright/test';
    import { Numeric, Mixed, constant, literal } from './enums.mts';
    enum Local { Empty = '', Marker = 'enum Fake { A }' }
    test('enum values', () => {
      const typed: Numeric = Numeric.Offset;
      expect(typed).toBe(8);
      expect(Numeric[0]).toBe('Zero');
      expect(Numeric[9]).toBe('Next');
      expect(Mixed[5]).toBe('Number');
      expect(Mixed.Text).toBe('hello, }');
      expect(constant).toBe(12);
      expect(Local.Empty).toBe('');
      expect(Local.Marker).toBe(literal);
    });
  `;
  const { root } = await spec(t, source, 'a.spec.ts');
  await writeFile(join(root, 'b.spec.ts'), source);
  await writeFile(join(root, 'enums.mts'), `
    // enum NotADeclaration { Nope }
    export enum Numeric { Zero, Offset = 1 << 3, Next /* comma, brace } */ }
    export enum Mixed { Number = 5, Text = 'hello, }' }
    export const enum Const { Value = Numeric.Next + 3 }
    export const constant: Const = Const.Value;
    export const literal = 'enum Fake { A }';
  `);
  for (const workers of ['1', '2']) {
    assert.match((await run(root, '--workers', workers, '--executable-path', '/missing-browser')).stdout,
      /2 passed, 0 failed, 0 skipped/);
  }
});

test('runner restores normal ESM imports after discovery succeeds or throws', async (t) => {
  const { path, root } = await spec(t, `
    import { test } from '@playwright/test';
    test.skip('browser not needed', () => {});
  `);
  const broken = join(root, 'broken.spec.ts');
  await writeFile(broken, 'throw new Error("broken spec");');
  for (const [file, fails] of [[path, false], [broken, true]]) {
    await exec(process.execPath, ['--input-type=module', '--eval', `
      import assert from 'node:assert/strict';
      import { runTests, test } from 'bloodwright-core/runner';
      const run = runTests([${JSON.stringify(file)}]);
      ${fails ? "await assert.rejects(run, /broken spec/);" : "await run;"}
      for (const entry of ['@playwright/test', 'bloodwright-core/test']) {
        assert.notEqual((await import(entry)).test, test);
      }
    `], { cwd: fileURLToPath(new URL('../', import.meta.url)), timeout: 10_000 });
  }
});

test('runner rejects repeat in-process runs instead of dropping setup registrations', async (t) => {
  const { path, root } = await spec(t, 'import "./setup.mjs";');
  await writeFile(join(root, 'setup.mjs'), `
    import { test } from '@playwright/test';
    test.skip('registered by setup', () => {});
  `);
  await exec(process.execPath, ['--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    import { runTests } from 'bloodwright-core/runner';
    const paths = [${JSON.stringify(path)}];
    const listeners = () => ['SIGINT', 'SIGTERM'].map(signal => process.listeners(signal));
    const original = listeners();
    assert.deepEqual(await runTests(paths), { passed: 0, failed: 0, skipped: 1, status: 'passed' });
    assert.deepEqual(listeners(), original);
    await assert.rejects(runTests(paths), /one run per process/);
    assert.deepEqual(listeners(), original);
  `], { cwd: fileURLToPath(new URL('../', import.meta.url)), timeout: 10_000 });
});

test('runner exercises workflow locators, hook order, and fresh contexts in a single process', live, async (t) => {
  const { path } = await spec(t, `
    import { test, expect } from '@playwright/test';
    import { test as adapterTest } from 'bloodwright-core/test';
    expect(test).toBe(adapterTest);
    expect(process.send).toBeFalsy();
    const sequence: string[] = [];
    test.use({ viewport: null });
    test.beforeAll(() => { sequence.push('all'); });
    test.afterAll(() => {
      expect(sequence).toEqual(['all', 'seed', 'nested', 'afterNested', 'afterRoot', 'seed', 'afterRoot']);
    });
    test.beforeEach(async ({ page }) => {
      sequence.push('seed');
      expect(await page.content()).not.toContain('packing');
      await page.setContent(\`<!doctype html><title>Packing</title>
        <form><label>New item <input placeholder="Suitcase"></label><button disabled>Add item</button></form>
        <ul><li><label><input type="checkbox"> Passport</label></li></ul>
        <output data-testid="status">Waiting</output>
        <script>
          const input = document.querySelector('input');
          const button = document.querySelector('button');
          input.oninput = () => button.disabled = !input.value.trim();
          document.querySelector('form').onsubmit = event => {
            event.preventDefault();
            const row = document.createElement('li');
            row.textContent = input.value.trim();
            document.querySelector('ul').append(row);
            input.value = '';
            button.disabled = true;
          };
          document.querySelector('[type=checkbox]').onchange = event => {
            const text = event.target.checked ? 'Packed' : 'Unpacked';
            setTimeout(() => document.querySelector('output').textContent = text, 25);
          };
        </script>\`);
    });
    test.afterEach(() => { sequence.push('afterRoot'); });
    test.describe('packing', () => {
      test.beforeEach(() => { sequence.push('nested'); });
      test.afterEach(() => { sequence.push('afterNested'); });
      test('packs and appends', async ({ page }) => {
        const input = page.getByPlaceholder('Suitcase');
        const button = page.getByRole('button', { name: 'Add item' });
        await expect(button).toBeDisabled();
        await input.fill('  Zoë  ');
        await expect(button).toBeEnabled();
        await input.press('Enter');
        await input.type('Boots');
        await button.click();
        await expect(input).toHaveValue('');
        await input.fill(' ABC  DEF ');
        await expect(input).toHaveValue(' ABC  DEF ');
        await expect(input).not.toHaveValue('ABC DEF', { timeout: 100 });
        await expect(input).toHaveValue(/^ ABC  DEF $/);
        await page.evaluate(() => document.querySelector('input').setAttribute('data-value', ' x  y '));
        await expect(input).toHaveAttribute('data-value', ' x  y ');
        await expect(input).not.toHaveAttribute('data-value', 'x y', { timeout: 100 });
        await expect(input).toHaveAttribute('data-value', /^ x  y $/);
        await expect(input).not.toHaveAttribute('data-missing');
        await input.fill('');
        const rows = page.locator('ul').getByRole('listitem');
        await expect(rows).toHaveCount(3);
        expect(await rows.allTextContents()).toEqual([' Passport', 'Zoë', 'Boots']);
        await expect(rows.nth(1)).toHaveText('Zoë');
        expect(await rows.last().innerText()).toBe('Boots');
        expect(await rows.first().textContent()).toContain('Passport');
        const passport = rows.filter({ hasText: /port/ }).getByLabel('Passport');
        await passport.check();
        await expect(passport).toBeChecked();
        const status = page.getByTestId('status');
        await expect(status).toHaveText('Packed');
        await expect(status).toHaveAttribute('data-testid', /stat/);
        expect(await status.getAttribute('data-testid')).toBe('status');
        await passport.uncheck();
        await expect(passport).not.toBeChecked();
        await expect(status).toContainText('packed');
        await expect(page.getByText('missing')).toBeHidden();
        const boots = page.getByText('Boots', { exact: true });
        await boots.waitFor({ state: 'visible' });
        expect(await boots.isVisible()).toBeTruthy();
        expect(await input.inputValue()).toBe('');
        await expect(page).toHaveTitle('Packing');
      });
    });
    test('navigates', async ({ page }) => {
      await page.goto('data:text/html,<title>Next</title>');
      await expect(page).toHaveURL(/^data:/);
      expect(await page.title()).toBe('Next');
      expect(await page.evaluate((n: number) => n * 2, 5)).toBe(10);
      await page.close();
    });
  `);
  const { stdout } = await run(path, '--workers', '1', '--executable-path', executablePath, '--headless');
  assert.equal(stdout.trim(), '2 passed, 0 failed, 0 skipped');
});

test('runner shards selected tests over two child processes and reports assertion failures', live, async (t) => {
  const { path } = await spec(t, `
    import { test, expect } from '@playwright/test';
    test('not focused', () => { throw new Error('unfocused test ran'); });
    test.describe.only('focused', () => {
      const works = async ({ page }) => {
        expect(process.send).toBeTruthy();
        console.log('worker=' + process.pid);
        await page.setContent('<b>works</b>');
        await expect(page.locator('b')).toBeVisible();
      };
      const fails = async ({ page }) => {
        expect(process.send).toBeTruthy();
        console.log('worker=' + process.pid);
        await expect(page.locator('b')).toHaveText('missing', { timeout: 50 });
      };
      const excluded = () => { throw new Error('skipped test ran'); };
      if (process.send) {
        test.skip('excluded', excluded);
        test('works', works);
        test('fails', fails);
      } else {
        test('works', works);
        test('fails', fails);
        test.skip('excluded', excluded);
      }
    });
  `);
  await assert.rejects(run(path, '--workers', '2', '--executable-path', executablePath), error => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /FAIL .*focused › fails/);
    assert.match(error.stderr, /Expected: "missing"/);
    assert.match(error.stdout, /1 passed, 1 failed, 1 skipped/);
    assert.equal(new Set([...error.stdout.matchAll(/worker=(\d+)/g)].map(match => match[1])).size, 2);
    return true;
  });
});

test('runner rejects duplicate titles in the same suite before starting Chrome', async (t) => {
  const { path } = await spec(t, `
    import { test } from '@playwright/test';
    test('duplicate', () => {});
    test('duplicate', () => {});
  `);
  await assert.rejects(run(path), error => error.code === 1 && /Duplicate test title: .*duplicate/.test(error.stderr));
});

test('browser-free tests and hooks do not launch Chrome', async (t) => {
  const { path } = await spec(t, `
    import { test, expect } from '@playwright/test';
    test.beforeEach(({}, info) => expect(info.title).toBe('browser-free'));
    test('browser-free', () => expect(2 + 2).toBe(4));
  `);
  const { stdout } = await run(path, '--executable-path', '/missing-browser');
  assert.equal(stdout.trim(), '1 passed, 0 failed, 0 skipped');
});

test('extended fixtures resolve by scope and dependency and tear down after hooks', async (t) => {
  const { path } = await spec(t, `
    import { test as base, expect } from '@playwright/test';
    import { fileURLToPath } from 'node:url';
    const trace: string[] = [];
    const worker = base.extend({
      shared: [async ({}, use, info) => {
        expect(Object.keys(info).sort()).toEqual(['config', 'parallelIndex', 'project', 'workerIndex']);
        trace.push('shared+');
        await use([]);
        trace.push('shared-');
        expect(trace).toEqual([
          'shared+', 'ledger+', 'beforeAll', 'cart+first', 'auto+', 'beforeEach', 'first',
          'afterEach', 'auto-', 'cart-first', 'cart+second', 'auto+', 'beforeEach', 'second',
          'afterEach', 'auto-', 'cart-second', 'afterAll', 'ledger-', 'shared-',
        ]);
      }, { scope: 'worker' }],
    });
    const test = worker.extend({
      automatic: [async ({ cart }, use) => {
        trace.push('auto+');
        await use(cart);
        trace.push('auto-');
      }, { auto: true }],
      cart: async ({ ledger }, use, info) => {
        trace.push('cart+' + info.title);
        await use({ ledger });
        trace.push('cart-' + info.title);
      },
      ledger: [async ({ shared }, use) => {
        trace.push('ledger+');
        await use(shared);
        trace.push('ledger-');
      }, { scope: 'worker' }],
    });
    test.describe.only('cart', () => {
      test.beforeAll(({ ledger }, info) => {
        expect(info.title).toBe('first');
        expect(ledger).toEqual([]);
        trace.push('beforeAll');
      });
      test.beforeEach('setup', ({ cart: basket }) => {
        expect(Array.isArray(basket.ledger)).toBeTruthy();
        trace.push('beforeEach');
      });
      test.afterEach(({ cart }, info) => {
        expect(cart.ledger.at(-1)).toBe(info.title);
        trace.push('afterEach');
      });
      test.afterAll(({ shared }, info) => {
        expect(info.title).toBe('second');
        expect(shared).toEqual(['first', 'second']);
        trace.push('afterAll');
      });
      for (const title of ['first', 'second']) test(title, ({ cart }, info) => {
        expect(info).toMatchObject({
          title, titlePath: [info.titlePath[0], 'cart', title], file: fileURLToPath(import.meta.url),
          workerIndex: 0, parallelIndex: 0, retry: 0, timeout: 1500,
        });
        expect(info.titlePath[0]).toMatch(/feature\.spec\.ts$/);
        cart.ledger.push(title);
        trace.push(title);
      });
    });
    test.skip('skipped', () => { throw new Error('skipped test ran'); });
  `);
  const { stdout } = await run(path, '--executable-path', '/missing-browser', '--timeout', '1500');
  assert.equal(stdout.trim(), '2 passed, 0 failed, 0 skipped');
});

test('fixture cycles, missing use and teardown errors fail without stopping subsequent tests', async (t) => {
  const { path } = await spec(t, `
    import { test as base } from '@playwright/test';
    const test = base.extend({
      left: async ({ right }, use) => { await use(right); },
      right: async ({ left }, use) => { await use(left); },
      empty: async () => {},
      cleanup: async ({}, use) => {
        await use(1);
        throw new Error('cleanup failed');
      },
    });
    test('cycle', ({ left }) => {});
    test('empty', ({ empty }) => {});
    test('cleanup', ({ cleanup }) => {});
    test('still runs', () => {});
  `);
  await assert.rejects(run(path, '--executable-path', '/missing-browser'), error => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /Fixture dependency cycle: left -> right -> left/);
    assert.match(error.stderr, /Fixture empty did not call use\(\)/);
    assert.match(error.stderr, /cleanup failed/);
    assert.equal(error.stdout.trim(), '1 passed, 3 failed, 0 skipped');
    return true;
  });
});

test('multiple workers queue whole files with suite hooks and import only assigned files', async (t) => {
  const source = (file, count) => `
    import { test, expect } from '@playwright/test';
    import { existsSync, writeFileSync } from 'node:fs';
    import { setTimeout as delay } from 'node:timers/promises';
    const file = ${JSON.stringify(file)};
    const released = new URL('./released', import.meta.url);
    const report = (event, index) => console.log(event + ':' + file + ':' + index);
    if (process.send) report('import', process.pid);
    test.beforeAll(({}, info) => report('before', info.workerIndex));
    test.afterAll(({}, info) => report('after', info.workerIndex));
    for (let i = 0; i < ${count}; i++) test('test ' + i, async ({}, info) => {
      if (file === 'a' && i === 0) {
        for (let tries = 0; !existsSync(released) && tries < 500; tries++) await delay(10);
        expect(existsSync(released)).toBeTruthy();
      }
      if (file === 'c') writeFileSync(released, '');
      expect(process.send).toBeTruthy();
      expect(info.workerIndex).toBe(info.parallelIndex);
      report('test', info.workerIndex);
    });
  `;
  const { root } = await spec(t, source('a', 3), 'a.spec.ts');
  await writeFile(join(root, 'b.spec.ts'), source('b', 2));
  await writeFile(join(root, 'c.spec.ts'), source('c', 1));
  const { stdout } = await run(root, '--workers', '2', '--executable-path', '/missing-browser');
  const imports = [...stdout.matchAll(/^import:([abc]):(\d+)$/gm)].map(match => [match[1], match[2]]).sort();
  assert.deepEqual(imports.map(([name]) => name), ['a', 'b', 'c']);
  assert.notEqual(imports[0][1], imports[1][1]);
  assert.equal(imports[1][1], imports[2][1]);
  const counts = [0, 0];
  for (const file of ['a', 'b', 'c']) {
    const lines = stdout.split('\n').filter(line => line.split(':')[1] === file && !line.startsWith('import:'));
    const index = Number(lines[0].split(':')[2]);
    assert.equal(lines[0], 'before:' + file + ':' + index);
    assert.equal(lines.at(-1), 'after:' + file + ':' + index);
    assert(lines.slice(1, -1).every(line => line === 'test:' + file + ':' + index));
    counts[index] += lines.length - 2;
  }
  assert.deepEqual(counts, [3, 3]);
  assert.match(stdout, /6 passed, 0 failed, 0 skipped/);
});

test('an idle worker takes more tests while a sibling in the same file is still running', async (t) => {
  const { root } = await spec(t, `
    import { test, expect } from '@playwright/test';
    import { existsSync } from 'node:fs';
    import { setTimeout as delay } from 'node:timers/promises';
    test('blocked', async ({}, info) => {
      const marker = new URL('./released', import.meta.url);
      for (let tries = 0; !existsSync(marker) && tries < 500; tries++) await delay(10);
      expect(existsSync(marker)).toBeTruthy();
      console.log('blocked:' + info.workerIndex);
    });
    test('independent', ({}, info) => console.log('independent:' + info.workerIndex));
  `, 'a.spec.ts');
  await writeFile(join(root, 'b.spec.ts'), `
    import { test } from '@playwright/test';
    import { writeFileSync } from 'node:fs';
    test('release', ({}, info) => {
      console.log('release:' + info.workerIndex);
      writeFileSync(new URL('./released', import.meta.url), '');
    });
  `);
  const { stdout } = await run(root, '--workers', '2');
  assert.match(stdout, /blocked:0/);
  assert.match(stdout, /independent:1/);
  assert.match(stdout, /release:1/);
  assert.match(stdout, /3 passed, 0 failed, 0 skipped/);
});

test('a serial suite keeps its entire spec on one worker in declaration order', async (t) => {
  const { root } = await spec(t, `
    import { test } from '@playwright/test';
    const report = name => ({}, info) => console.log('serial:' + name + ':' + info.workerIndex);
    test('before', report('before'));
    test.describe.serial('serial', () => {
      test('inside', report('inside'));
    });
    test('after', report('after'));
  `, 'a.spec.ts');
  await writeFile(join(root, 'b.spec.ts'), `
    import { test } from '@playwright/test';
    test('other', ({}, info) => console.log('other:' + info.workerIndex));
  `);
  const { stdout } = await run(root, '--workers', '2');
  assert.deepEqual(stdout.split('\n').filter(line => line.startsWith('serial:')),
    ['serial:before:0', 'serial:inside:0', 'serial:after:0']);
  assert.match(stdout, /other:1/);
  assert.match(stdout, /4 passed, 0 failed, 0 skipped/);
});

test('named fixture parameters still receive a page', live, async (t) => {
  const { path } = await spec(t, `
    import { test, expect } from '@playwright/test';
    test.beforeEach(async fixtures => { await fixtures.page.setContent('<title>named page</title>'); });
    test('named', async (fixtures, info) => {
      expect(info.title).toBe('named');
      await expect(fixtures.page).toHaveTitle('named page');
    });
  `);
  const { stdout } = await run(path, '--executable-path', executablePath);
  assert.equal(stdout.trim(), '1 passed, 0 failed, 0 skipped');
});

test('specs imported across worker assignments retain their own registration roots', async (t) => {
  const { root } = await spec(t, `
    import { test, expect } from '@playwright/test';
    import { value } from './b.spec.ts';
    test.describe('group', () => {
      test('same title', ({}, info) => {
        expect(info.file).toMatch(/a[.]spec[.]ts$/);
        expect(value).toBe(42);
        console.log('a:' + info.workerIndex);
      });
    });
  `, 'a.spec.ts');
  await writeFile(join(root, 'b.spec.ts'), `
    import { test, expect } from '@playwright/test';
    export const value = 42;
    test.describe('group', () => {
      test.beforeAll(({}, info) => expect(info.file).toMatch(/b[.]spec[.]ts$/));
      test('same title', ({}, info) => {
        expect(info.file).toMatch(/b[.]spec[.]ts$/);
        console.log('b:' + info.workerIndex);
      });
    });
  `);
  const { stdout } = await run(root, '--workers', '2', '--executable-path', '/missing-browser');
  assert.deepEqual(stdout.trim().split('\n').sort(), ['2 passed, 0 failed, 0 skipped', 'a:0', 'b:1']);
});

test('registration helpers from other specs inherit the calling describe hooks', async (t) => {
  const { root } = await spec(t, `
    import { test } from '@playwright/test';
    import { register } from './b.spec.ts';
    test.describe('caller', () => {
      test.beforeEach(() => { process.env.BLOODWRIGHT_HELPER_HOOK_RAN = 'yes'; });
      register();
    });
  `, 'a.spec.ts');
  await writeFile(join(root, 'b.spec.ts'), `
    import { test, expect } from '@playwright/test';
    export function register() {
      test('registered', ({}, info) => {
        expect(info.titlePath.slice(-2)).toEqual(['caller', 'registered']);
        expect(info.titlePath[0]).toMatch(/a[.]spec[.]ts$/);
        expect(info.file).toMatch(/b[.]spec[.]ts$/);
        expect(process.env.BLOODWRIGHT_HELPER_HOOK_RAN).toBe('yes');
      });
    }
    test('own test', () => {});
  `);
  const { stdout } = await run(root, '--workers', '2', '--executable-path', '/missing-browser');
  assert.equal(stdout.trim(), '2 passed, 0 failed, 0 skipped');
});

test('automatic worker fixtures start before beforeAll, unlike automatic test fixtures', async (t) => {
  const { path } = await spec(t, `
    import { test as base, expect } from '@playwright/test';
    const events = [];
    const test = base.extend({
      worker: [async ({}, use) => { events.push('worker'); await use(); }, { scope: 'worker', auto: true }],
      attempt: [async ({}, use) => { events.push('attempt'); await use(); }, { auto: true }],
    });
    test.beforeAll(() => expect(events).toEqual(['worker']));
    test('first', () => expect(events).toEqual(['worker', 'attempt']));
    test('second', () => expect(events).toEqual(['worker', 'attempt', 'attempt']));
  `);
  const { stdout } = await run(path, '--executable-path', '/missing-browser');
  assert.equal(stdout.trim(), '2 passed, 0 failed, 0 skipped');
});

test('fixture overrides resolve their inherited version and cache it at worker scope', async (t) => {
  const { path } = await spec(t, `
    import { test as base, expect } from '@playwright/test';
    let setups = 0;
    const parent = base.extend({
      value: [async ({}, use) => { setups++; await use('base'); }, { scope: 'worker' }],
    });
    const child = parent.extend({ value: async ({ value }, use) => { await use(value + '+child'); } });
    const test = child.extend({ value: async ({ value }, use) => { await use(value + '+test'); } });
    for (const title of ['first', 'second']) test(title, ({ value }) => {
      expect(value).toBe('base+child+test');
      expect(setups).toBe(1);
    });
    parent('parent', ({ value }) => expect(value).toBe('base'));
  `);
  const { stdout } = await run(path, '--executable-path', '/missing-browser');
  assert.equal(stdout.trim(), '3 passed, 0 failed, 0 skipped');
});

test('timed-out in-process tests and workers release live timers and stop polling', live, async (t) => {
  const { path } = await spec(t, `
    import { setInterval } from 'node:timers';
    import { test, expect } from '@playwright/test';
    test('interval', async ({ page }) => {
      setInterval(() => {}, 10);
      setTimeout(() => {}, 60_000);
      await expect(page.getByText('never')).toBeVisible({ timeout: 0 });
    });
    test('second', () => {});
  `);
  for (const workers of ['1', '2']) {
    await assert.rejects(run(path, '--workers', workers, '--executable-path', executablePath, '--timeout', '200'), error => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /Test timeout of 200ms exceeded/);
      assert.match(error.stdout, /1 passed, 1 failed, 0 skipped/);
      return true;
    });
  }
});

test('reports collected results even when browser teardown fails', live, async (t) => {
  const { path } = await spec(t, `
    import assert from 'node:assert/strict';
    import { test } from '@playwright/test';
    import { CDPClient } from ${JSON.stringify(new URL('../direct.js', import.meta.url).href)};
    const close = CDPClient.prototype.close;
    CDPClient.prototype.close = async function () {
      await close.call(this);
      throw new Error('fixture close failed');
    };
    test('uses Chrome', async ({ page }) => assert.equal(page.url(), 'about:blank'));
    test('fails separately', () => { throw new Error('fixture test failed'); });
    test.skip('skipped', () => {});
  `);
  for (const workers of ['1', '2']) {
    await assert.rejects(run(path, '--workers', workers, '--executable-path', executablePath), error => {
      assert.equal(error.code, 1);
      assert.match(error.stdout, /1 passed, 1 failed, 1 skipped/);
      assert.match(error.stderr, /FAIL .*fails separately[\s\S]*fixture test failed/);
      assert.match(error.stderr, /Error: Browser teardown failed: fixture close failed/);
      return true;
    });
  }
});

test('runner signals clean up active browsers, profiles, and forked workers', {
  ...live, skip: live.skip || (process.platform === 'win32' && 'Requires POSIX signals'),
}, async (t) => {
  const { path, root } = await spec(t, `
    import { test } from '@playwright/test';
    for (const title of ['first', 'second']) {
      test(title, async ({ page }) => {
        if (process.send) {
          process.removeAllListeners('SIGINT');
          process.removeAllListeners('SIGTERM');
        }
        console.log('ready ' + process.pid + ' ' + page.client.pid);
        setInterval(() => {}, 1000);
        await new Promise(() => {});
      });
    }
  `);
  for (const workers of [1, 2]) {
    for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
      const profiles = await mkdtemp(join(root, 'profiles-'));
      const child = spawn(process.execPath, [cli, 'test', '--reporter', 'summary', path, '--workers', String(workers),
        '--executable-path', executablePath], { env: { ...process.env, TMPDIR: profiles } });
      t.after(() => child.kill('SIGKILL'));
      const timeout = AbortSignal.timeout(8_000);
      const exited = once(child, 'exit', { signal: timeout });
      void exited.catch(() => {});
      const lines = createInterface({ input: child.stdout, signal: timeout });
      const processes = new Set();
      let ready = 0;
      for await (const line of lines) {
        const match = /^ready (\d+) (\d+)$/.exec(line);
        if (!match) continue;
        processes.add(Number(match[1]));
        processes.add(Number(match[2]));
        if (++ready === workers) break;
      }
      try {
        assert.equal(ready, workers);
        assert.equal((await readdir(profiles)).filter(name => name.startsWith('bloodwright-')).length, workers);
        child.kill(signal);
        assert.deepEqual(await exited, [code, null]);
        for (const pid of processes) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
        assert.deepEqual((await readdir(profiles)).filter(name => name.startsWith('bloodwright-')), []);
      } finally {
        for (const pid of processes) {
          try { process.kill(pid, 'SIGKILL'); }
          catch (error) { if (error.code !== 'ESRCH') throw error; }
        }
      }
    }
  }
});

test('runner force-kills a blocked worker after the IPC shutdown grace period', {
  skip: process.platform === 'win32' && 'Requires POSIX signals',
  timeout: 10_000,
}, async (t) => {
  const { path } = await spec(t, `
    import { test } from '@playwright/test';
    test('blocked worker', () => {
      console.log('ready ' + process.pid);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    });
  `);
  const child = spawn(process.execPath, [cli, 'test', '--reporter', 'summary', path, '--workers', '2']);
  t.after(() => child.kill('SIGKILL'));
  const timeout = AbortSignal.timeout(7_000);
  const exited = once(child, 'exit', { signal: timeout });
  void exited.catch(() => {});
  const lines = createInterface({ input: child.stdout, signal: timeout });
  let workerPid;
  try {
    for await (const line of lines) {
      const ready = /^ready (\d+)$/.exec(line);
      if (ready) {
        workerPid = Number(ready[1]);
        break;
      }
    }
    assert.ok(workerPid);
    child.kill('SIGTERM');
    assert.deepEqual(await exited, [143, null]);
    assert.throws(() => process.kill(workerPid, 0), { code: 'ESRCH' });
  } finally {
    if (workerPid) {
      try { process.kill(workerPid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  }
});

test('runner can be interrupted while waiting for browser startup with no deadline', {
  skip: process.platform === 'win32' && 'Requires POSIX signals',
  timeout: 10_000,
}, async (t) => {
  const { path, root } = await spec(t, `
    import { test } from '@playwright/test';
    test('launches', async ({ page }) => page.title());
  `);
  const wrapper = join(root, 'wrapper');
  const marker = join(root, 'pid');
  await writeFile(wrapper, `#!/usr/bin/env node
require('node:fs').writeFileSync(process.env.BROWSER_PID_FILE, String(process.pid));
setInterval(() => {}, 1000);
`, { mode: 0o700 });
  const child = spawn(process.execPath, [cli, 'test', '--reporter', 'summary', path, '--timeout', '0', '--executable-path', wrapper], {
    env: { ...process.env, TMPDIR: root, BROWSER_PID_FILE: marker }, stdio: 'ignore',
  });
  t.after(() => child.kill('SIGKILL'));
  const timeout = AbortSignal.timeout(6_000);
  const exited = once(child, 'exit', { signal: timeout });
  void exited.catch(() => {});
  let pid;
  try {
    while (!pid) {
      pid = Number(await readFile(marker, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return '';
      }));
      if (!pid) await delay(20, undefined, { signal: timeout });
    }
    assert.equal((await readdir(root)).filter(name => name.startsWith('bloodwright-')).length, 1);
    child.kill('SIGTERM');
    assert.deepEqual(await exited, [143, null]);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.deepEqual((await readdir(root)).filter(name => name.startsWith('bloodwright-')), []);
  } finally {
    if (pid) {
      try { process.kill(pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  }
});

test('runner recycled contexts clear storage, cookies, and history between tests and fail closed on hover layout shift', live, async (t) => {
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(`<!doctype html><style>
      #wrap { position: relative; width: 220px; height: 160px; }
      #btn { position: absolute; left: 20px; top: 20px; width: 120px; height: 40px; }
      #wrap:hover #btn { transform: translateY(60px); }
    </style><div id="wrap"><button id="btn">Shift on hover</button></div>
    <script>
      window.clicks = 0;
      document.querySelector('#btn').addEventListener('click', () => { window.clicks++; });
    </script>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const { path } = await spec(t, `
    import assert from 'node:assert/strict';
    import { test } from '@playwright/test';
    test('writes origin state and re-targets hover-shifted button', async ({ page }) => {
      await page.goto(${JSON.stringify(origin)});
      await page.evaluate(() => {
        localStorage.setItem('leak', '1');
        sessionStorage.setItem('sleak', '1');
        document.cookie = 'cleak=1; path=/';
        history.pushState({}, '', '/pushed');
      });
      await page.locator('#btn').click({ timeout: 2000 });
      assert.equal(await page.evaluate('window.clicks'), 1);
    });
    test('sees clean state after recycle', async ({ page }) => {
      await page.goto(${JSON.stringify(origin)});
      const state = await page.evaluate(() => ({
        ls: localStorage.getItem('leak'),
        ss: sessionStorage.getItem('sleak'),
        cookie: document.cookie,
        path: location.pathname,
      }));
      assert.deepEqual(state, { ls: null, ss: null, cookie: '', path: '/' });
    });
  `);
  const { stdout } = await run(path, '--workers', '1', '--executable-path', executablePath);
  assert.match(stdout, /2 passed, 0 failed, 0 skipped/);
});

test('runner reuses the page between tests and applies each test\'s navigationTimeout', live, async t => {
  const server = createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end('<p>page</p>'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const { path } = await spec(t, `
    import assert from 'node:assert/strict';
    import { test } from '@playwright/test';
    const targets = new Set();
    test.afterEach(({ page }) => { targets.add(page.targetId); });
    test('first', async ({ page }) => { await page.goto(${JSON.stringify(origin)}); });
    test('second', async ({ page }) => {
      await page.goto(${JSON.stringify(origin)});
      assert.ok(targets.has(page.targetId));
    });
    test.describe('short', () => {
      test.use({ navigationTimeout: 70 });
      test('third', async ({ page }) => {
        assert.ok(targets.has(page.targetId));
        await assert.rejects(page.waitForURL(/never/), /70ms/);
      });
    });
    test('fourth', async ({ page }) => {
      assert.ok(targets.has(page.targetId));
      await assert.rejects(page.waitForURL(/never/, { timeout: 90 }), /90ms/);
      await page.goto(${JSON.stringify(origin)});
    });
  `);
  const { stdout } = await run(path, '--workers', '1', '--executable-path', executablePath);
  assert.match(stdout, /4 passed, 0 failed, 0 skipped/);
});

test('runner fails closed on file: origins, preserves native timer semantics, and waits for hover CSS transitions', live, async (t) => {
  const { path, root } = await spec(t, `
    import assert from 'node:assert/strict';
    import { test } from '@playwright/test';

    const fileUrl = new URL('./fixture.html', import.meta.url).href;

    test('writes localStorage on file: origin and checks native timer metadata + BigInt/valueOf validation', async ({ page }) => {
      await page.goto(fileUrl);
      const check = await page.evaluate(() => {
        localStorage.setItem('fileLeak', 'first test');
        let bigintThrew = false;
        try { setTimeout(() => {}, 1n); } catch (err) { bigintThrew = err instanceof TypeError; }
        let valueOfCalls = 0;
        const id = setTimeout(() => {}, { valueOf() { valueOfCalls++; return 5000; } });
        clearTimeout(id);
        return {
          bigintThrew,
          valueOfCalls,
          stLen: setTimeout.length,
          stName: setTimeout.name,
          siLen: setInterval.length,
          siName: setInterval.name,
          rafLen: requestAnimationFrame.length,
          rafName: requestAnimationFrame.name,
        };
      });
      assert.deepEqual(check, {
        bigintThrew: true,
        valueOfCalls: 1,
        stLen: 1,
        stName: 'setTimeout',
        siLen: 1,
        siName: 'setInterval',
        rafLen: 1,
        rafName: 'requestAnimationFrame',
      });
    });

    test('does not leak file: localStorage into the next test on the same worker', async ({ page }) => {
      await page.goto(fileUrl);
      assert.equal(await page.evaluate(() => localStorage.getItem('fileLeak')), null);
    });

    test('waits for CSS :hover transition stability before clicking on a quiet page', async ({ page }) => {
      await page.goto(fileUrl);
      await page.locator('#shift-btn').click({ timeout: 3000 });
      assert.equal(await page.evaluate(() => window.shiftClicks), 1);
    });

    test('cancels callbacks using native ID conversion and validation', async ({ page }) => {
      await page.goto(fileUrl);
      const outcomes = await page.evaluate(async () => {
        const cases = [
          [cb => setTimeout(cb, 0), clearTimeout],
          [cb => setInterval(cb, 0), clearInterval],
          [requestAnimationFrame, cancelAnimationFrame],
        ];
        const results = [];
        for (const [schedule, cancel] of cases) {
          cancel(undefined);
          cancel(null);
          const invalid = [1n, Symbol()].map(value => {
            try { cancel(value); } catch (err) { return err instanceof TypeError; }
            return false;
          });
          let ran = false;
          const id = schedule(() => { ran = true; });
          let calls = 0;
          cancel({ valueOf() { return ++calls === 1 ? id : 0; } });
          await new Promise(resolve => requestAnimationFrame(resolve));
          await new Promise(resolve => setTimeout(resolve, 25));
          cancel(id);
          results.push({ calls, ran, invalid });
        }
        return results;
      });
      assert.deepEqual(outcomes, Array.from({ length: 3 }, () => ({ calls: 1, ran: false, invalid: [true, true] })));
    });
  `);
  await writeFile(join(root, 'fixture.html'), `<!doctype html>
    <style>
      #box { position: relative; width: 260px; height: 200px; }
      #shift-btn {
        position: absolute; left: 20px; top: 20px; width: 120px; height: 36px;
        transition: transform 80ms linear;
      }
      #box:hover #shift-btn { transform: translateY(70px); }
    </style>
    <div id="box"><button id="shift-btn">Hover transition</button></div>
    <script>
      window.shiftClicks = 0;
      document.querySelector('#shift-btn').addEventListener('click', () => { window.shiftClicks++; });
    </script>`);
  const { stdout } = await run(path, '--workers', '1', '--executable-path', executablePath);
  assert.match(stdout, /4 passed, 0 failed, 0 skipped/);
});

test('clicks targets that hover styles, observers, or transitions move, without missing them', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bloodwright-hover-settle-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'hover.spec.js');
  await writeFile(path, `
    import { test } from '@playwright/test';
    import assert from 'node:assert/strict';
    for (const [name, hash] of [
      ['a hover style that only reveals a sibling', 'reveal'],
      ['a hover style that moves the target at once', 'jump'],
      ['a ResizeObserver that a hover style triggers', 'observer'],
      ['a colour transition next to a hover style', 'colour'],
      ['a colour transition next to a moving transition', 'mixed'],
    ]) {
      test(name, async ({ page }) => {
        await page.goto(${JSON.stringify(pathToFileURL(join(root, 'fixture.html')).href)} + '#' + hash);
        await page.waitForTimeout(150);
        for (let i = 1; i <= 3; i++) {
          await page.mouse.move(600, 500);
          await page.waitForTimeout(150);
          await page.locator('#target').click({ timeout: 3000 });
          assert.deepEqual(await page.evaluate(() => ({ hits: window.hits, misses: window.misses })), { hits: i, misses: 0 });
        }
      });
    }
  `);
  await writeFile(join(root, 'fixture.html'), `<!doctype html>
    <style>
      #box { position: relative; width: 260px; height: 200px; }
      #target { position: absolute; left: 20px; top: 20px; width: 120px; height: 36px; }
      #side { position: absolute; left: 200px; width: 10px; height: 10px; display: none; }
      .reveal #box:hover #side { display: block; }
      .jump #box:hover #target { top: 100px; }
      .observer #side { display: block; }
      .observer #box:hover #side { height: 60px; }
      .colour #target, .mixed #target { transition: color 400ms, background-color 400ms; }
      .colour #box:hover #target, .mixed #box:hover #target { color: red; background-color: blue; }
      .colour #box:hover #side { display: block; }
      .mixed #target { transition: color 400ms, transform 80ms linear; }
      .mixed #box:hover #target { transform: translateY(70px); }
    </style>
    <div id="box"><button id="target">Target</button><div id="side"></div></div>
    <script>
      document.documentElement.className = location.hash.slice(1);
      window.hits = window.misses = 0;
      const target = document.querySelector('#target'), side = document.querySelector('#side');
      document.addEventListener('click', event => { if (event.target === target) hits++; else misses++; });
      if (location.hash === '#observer') {
        new ResizeObserver(() => { target.style.top = side.offsetHeight > 10 ? '110px' : '20px'; }).observe(side);
      }
    </script>`);
  const { stdout } = await run(path, '--workers', '1', '--executable-path', executablePath);
  assert.match(stdout, /5 passed, 0 failed, 0 skipped/);
});

test('a click takes one frame on a quiet page and two while the page can still move', live, async t => {
  const { path, root } = await spec(t, `
    import assert from 'node:assert/strict';
    import { test } from '@playwright/test';
    const url = new URL('./fixture.html', import.meta.url).href;

    test('frames', async ({ page }) => {
      await page.goto(url);
      const target = page.locator('#target');
      const medianClick = async () => {
        const times = [];
        for (let i = 0; i < 21; i++) {
          const start = performance.now();
          await target.click();
          times.push(performance.now() - start);
        }
        return times.sort((a, b) => a - b)[10];
      };
      await page.waitForTimeout(100);
      const quiet = await medianClick();
      await page.evaluate(() => { setInterval(() => {}, 200); });
      const busy = await medianClick();
      assert.ok(quiet < busy * 0.75, quiet + ' ms on a quiet page, ' + busy + ' ms on a busy one');
      assert.equal(await page.evaluate('window.hits'), 42);
    });

    for (const name of ['ResizeObserver', 'IntersectionObserver']) test(name, async ({ page }) => {
      await page.goto(url);
      await page.evaluate(name => {
        const side = document.querySelector('#side'), target = document.querySelector('#target');
        new window[name](() => { target.style.top = side.offsetHeight > 10 ? '200px' : '300px'; }).observe(side);
      }, name);
      await page.waitForTimeout(100);
      for (let i = 0; i < 10; i++) {
        await page.evaluate(i => {
          Object.assign(document.querySelector('#side').style, i % 2 ? { height: '10px', marginLeft: 0 } : { height: '60px', marginLeft: '-9000px' });
        }, i);
        await page.locator('#target').click();
      }
      assert.deepEqual(await page.evaluate(() => [window.hits, window.misses]), [10, 0]);
    });

    test('smooth scroll', async ({ page }) => {
      await page.goto(url);
      await page.waitForTimeout(100);
      for (const top of [150, 0, 150]) {
        await page.evaluate(top => window.scrollTo({ top, behavior: 'smooth' }), top);
        await page.locator('#target').click();
      }
      assert.deepEqual(await page.evaluate(() => [window.hits, window.misses]), [3, 0]);
    });
  `);
  await writeFile(join(root, 'fixture.html'), `<!doctype html>
    <body style="height:4000px"><div id="side" style="height:10px"></div>
    <button id="target" style="position:absolute;top:300px;height:20px">Target</button>
    <script>
      window.hits = window.misses = 0;
      document.addEventListener('click', event => { if (event.target.id === 'target') hits++; else misses++; });
    </script>`);
  const { stdout } = await run(path, '--workers', '1', '--executable-path', executablePath);
  assert.match(stdout, /4 passed, 0 failed, 0 skipped/);
});

test('the test command and its workers keep compiled code between runs', async t => {
  const { path, root } = await spec(t, `
    import { test } from '@playwright/test';
    import { getCompileCacheDir } from 'node:module';
    test.describe.configure({ mode: 'parallel' });
    for (const name of ['first', 'second']) test(name, () => { console.log('cache: ' + getCompileCacheDir()); });
  `);
  // Node puts its default cache in the temporary folder.
  const env = { ...process.env, TMPDIR: root, TEMP: root, TMP: root };
  for (const name of ['NODE_V8_COVERAGE', 'NODE_COMPILE_CACHE', 'NODE_DISABLE_COMPILE_CACHE']) delete env[name];
  const { stdout } = await exec(process.execPath, [cli, 'test', path, '--workers', '2'], { timeout: 20_000, env });
  const directory = join(root, 'node-compile-cache');
  const lines = stdout.match(/cache: .*/g);
  assert.equal(lines?.length, 2);
  for (const line of lines) assert.ok(line.startsWith('cache: ' + directory), line);
  assert.ok((await readdir(directory, { recursive: true })).length > 20);
});
