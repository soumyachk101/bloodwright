import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const tools = { playwright: join(packageRoot, 'node_modules/playwright/cli.js'), bloodwright: join(packageRoot, 'cli.js') };
const reporter = `
  const names = ['onConfigure', 'onBegin', 'onTestBegin', 'onStdOut', 'onStepBegin', 'onStepEnd', 'onTestEnd', 'onError', 'onReportConfigure', 'onReportEnd', 'onEnd', 'onExit'];
  const plain = value => JSON.stringify(value, (key, value) => key.startsWith('_') || ['parent', 'config', 'version', 'configFile'].includes(key) ? undefined
    : value?.titlePath ? value.titlePath() : value instanceof RegExp ? String(value) : value, 1);
  export default class {
    version() { return 'v2'; }
    printsToStdio() { return false; }
    constructor() { for (const name of names) this[name] = (...args) => console.log(name, plain(args)); }
  }`;
const spec = name => `import { test, expect } from '@playwright/test';
test('passes ${name}', { tag: '@fast' }, async ({}, info) => { console.log('printed'); await info.attach('note', { body: 'text' }); });
test('fails ${name}', async () => { await test.step('outer', () => { expect(1).toBe(2); }); });
test.skip('skipped ${name}', () => {});`;

function run(tool, args, cwd) {
  return new Promise(done => execFile(process.execPath, [tools[tool], ...args], { cwd, env: { ...process.env, CI: '1', FORCE_COLOR: '0', NODE_NO_WARNINGS: '1' } },
    (error, stdout, stderr) => done({ code: error?.code ?? 0, output: (stdout + stderr).replaceAll(/timestamp="[^"]*"/g, '') })));
}

async function createProject(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'bloodwright-merge-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await symlink(join(packageRoot, 'node_modules'), join(root, 'node_modules'));
  const files = {
    'package.json': '{ "type": "module" }', 'reporter.js': reporter, 'a.spec.ts': spec('a'), 'b.spec.ts': spec('b'),
    'playwright.config.ts': `export default { workers: 1, retries: 1, reporter: 'blob' };`,
    'merge.config.ts': `export default { testDir: '.', reporter: [['./reporter.js'], ['json', { outputFile: 'merged.json' }]] };`,
  };
  for (const [name, text] of Object.entries(files)) await writeFile(join(root, name), text);
  return root;
}

test('merge-reports replays the blob reports of either tool as Playwright does', { timeout: 120_000 }, async t => {
  for (const recorder of Object.keys(tools)) {
    const root = await createProject(t);
    const all = join(root, 'all');
    await mkdir(all);
    for (const shard of [1, 2]) {
      const { code, output } = await run(recorder, ['test', '--shard', shard + '/2'], root);
      assert.equal(code, 1, output);
      await cp(join(root, 'blob-report'), all, { recursive: true });
    }
    for (const args of [['--reporter', './reporter.js'], ['--config', 'merge.config.ts'], ['--reporter', 'list'], [], ['--reporter', 'html'], ['--reporter', 'junit,line']]) {
      const results = {};
      for (const tool of Object.keys(tools)) {
        const blobs = join(root, 'blobs');
        await rm(blobs, { recursive: true, force: true });
        await cp(all, blobs, { recursive: true });
        results[tool] = { ...await run(tool, ['merge-reports', 'blobs', ...args], root), json: await readFile(join(root, 'merged.json'), 'utf8').catch(() => undefined) };
        await rm(join(root, 'merged.json'), { force: true });
      }
      assert.ok(results.playwright.output);
      assert.deepEqual(results.bloodwright, results.playwright, recorder + ' ' + args);
    }
  }
});

test('merge-reports explains folders that it cannot merge', { timeout: 60_000 }, async t => {
  const root = await createProject(t);
  await mkdir(join(root, 'empty'));
  for (const folder of ['missing', 'package.json', 'empty']) {
    const [expected, actual] = await Promise.all(Object.keys(tools).map(tool => run(tool, ['merge-reports', folder], root)));
    assert.equal(actual.code, expected.code);
    const message = /Error: (.*)/.exec(expected.output)[1];
    assert.ok(actual.output.includes(message), actual.output);
  }
});

test('blob reports are named after the tests that were selected', { timeout: 60_000 }, async t => {
  const root = await createProject(t);
  for (const args of [['a.spec.ts'], ['--grep', 'passes', '--shard', '1/2'], ['b.spec.ts', '--grep-invert', 'fails']]) {
    const names = [];
    for (const tool of Object.keys(tools)) {
      await run(tool, ['test', ...args], root);
      names.push(await readdir(join(root, 'blob-report')));
    }
    assert.deepEqual(names[1], names[0]);
    assert.match(names[0][0], /^report-[0-9a-f]{7}/);
  }
});

test('show-report serves a report', { timeout: 60_000 }, async t => {
  const root = await createProject(t);
  await mkdir(join(root, 'playwright-report'));
  await writeFile(join(root, 'playwright-report/index.html'), 'the report');
  const child = spawn(process.execPath, [tools.bloodwright, 'show-report', '--host', '127.0.0.1', '--port', '0'], { cwd: root, env: { ...process.env, CLAUDECODE: '1' } });
  t.after(() => child.kill());
  let output = '';
  for await (const chunk of child.stdout) if (/Press Ctrl/.test(output += chunk)) break;
  const url = /http:\S+:\d+/.exec(output)[0];
  assert.equal(await (await fetch(url)).text(), 'the report');
  assert.equal((await fetch(url + '/..%2fpackage.json')).status, 404);
  const missing = await run('bloodwright', ['show-report', 'missing'], root);
  assert.equal(missing.code, 1);
  assert.match(missing.output, /No report found at "missing"/);
});
