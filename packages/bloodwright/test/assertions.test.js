import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('..', import.meta.url));
const specs = join(root, 'test/fixtures/assertions');

function run(args, record) {
  return new Promise(resolve => execFile(process.execPath, args,
    { cwd: root, env: { ...process.env, ASSERTION_RECORD: record, FORCE_COLOR: '0' } },
    (_error, stdout, stderr) => resolve(stdout + stderr)));
}

const chrome = process.env.BLOODWRIGHT_TEST_CHROME;

const counts = output => ['passed', 'failed'].map(word => Number(output.match(new RegExp('(\\d+) ' + word))?.[1] ?? 0));

for (const [spec, expected, workers] of [['values', [10, 0], 1], ['soft', [2, 4], 1], ['web', [12, 0], 2]]) {
  test(`${spec} assertions give the same outcomes and messages as Playwright`, { skip: spec === 'web' && !chrome && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests' }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'bloodwright-assertions-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const file = join(specs, spec + '.spec.mjs');
    const config = join(directory, 'playwright.config.mjs');
    const executablePath = chrome && (await promisify(execFile)('sh', ['-c', 'command -v "$0"', chrome])).stdout.trim();
    await writeFile(config, `export default ${JSON.stringify({ testDir: specs, workers, fullyParallel: workers > 1, reporter: 'line', outputDir: join(directory, 'results'),
      use: { launchOptions: { executablePath } } })}`);
    const [ours, theirs] = await Promise.all([
      run(['cli.js', 'test', file, '--workers', String(workers), ...executablePath ? ['--executable-path', executablePath] : []], join(directory, 'ours')),
      run(['node_modules/@playwright/test/cli.js', 'test', '-c', config, spec + '.spec.mjs'], join(directory, 'theirs')),
    ]);
    assert.deepEqual(counts(theirs), expected, theirs);
    assert.deepEqual(counts(ours), expected, ours);
    const records = await Promise.all(['ours', 'theirs'].map(name => readFile(join(directory, name), 'utf8')));
    const [actual, wanted] = records.map(text => text.split('\n').sort());
    assert.deepEqual(actual, wanted);
  });
}
