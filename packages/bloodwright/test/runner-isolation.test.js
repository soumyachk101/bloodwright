import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../cli.js', import.meta.url));

/** Runs a spec that is expected to fail, and returns what it printed. */
async function failing(t, source, workers, config = '') {
  const dir = await mkdtemp(join(tmpdir(), 'bloodwright-isolation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'playwright.config.mjs'), 'export default {' + config + '};');
  await writeFile(join(dir, 'a.spec.mjs'), `import { test } from '@playwright/test';\n` + source);
  await writeFile(join(dir, 'b.spec.mjs'), `import { test } from '@playwright/test';\ntest('other file', () => {});`);
  const error = await exec(process.execPath, [cli, 'test', '--reporter', 'summary', '--workers', workers, '--durations'], { cwd: dir, timeout: 30_000 })
    .then(() => assert.fail('Expected the run to fail'), error => error);
  assert.equal(error.code, 1, error.stderr);
  return error;
}

for (const workers of ['1', '2']) {
  test('a stray error or process.exit fails only the running test with ' + workers + ' worker(s)', async t => {
    const { stdout, stderr } = await failing(t, `
      const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
      test('rejects', async () => { Promise.reject(new Error('stray one')); await pause(50); });
      test('rejects last', () => { Promise.reject(new Error('stray two')); });
      test('throws in a timer', async () => { setTimeout(() => { throw new Error('stray three'); }, 5); await pause(50); });
      test('exits', () => { process.exit(0); });
      test('exits in a timer', async () => { setTimeout(() => process.exit(3), 5); await pause(50); });
      test('swallows the exit', () => { try { process.exit(4); } catch {} });
      test('rejects too late', () => { pause(40).then(() => { throw new Error('stray four'); }); });
      test('clean', () => pause(100));
    `, workers);
    assert.match(stdout, /2 passed, 7 failed, 0 skipped/);
    assert.match(stdout, /PASS .*rejects too late/);
    for (const [name, reason] of [['rejects', 'stray one'], ['rejects last', 'stray two'], ['throws in a timer', 'stray three'],
      ['exits', 'process\\.exit\\(0\\)'], ['exits in a timer', 'process\\.exit\\(3\\)'],
      ['swallows the exit', 'process\\.exit\\(4\\)'], ['clean', 'stray four']]) {
      assert.match(stderr, new RegExp('FAIL .* › ' + name + ' \\(\\d+ ms\\)\\n.*' + reason));
    }
  });

  test('a stray error is retried with ' + workers + ' worker(s)', async t => {
    const { stdout } = await failing(t, `
      test('flaky', async ({}, info) => { if (!info.retry) { Promise.reject(new Error('stray')); await new Promise(r => setTimeout(r, 20)); } });
      test('broken', () => { throw new Error('broken'); });
    `, workers, 'retries: 1');
    assert.match(stdout, /2 passed, 1 failed, 0 skipped/);
  });
}

test('a worker that dies fails its running test and a new worker runs the rest', {
  skip: process.platform === 'win32' && 'Requires POSIX signals',
}, async t => {
  const { stdout, stderr } = await failing(t, `
    const die = async () => { process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); };
    test('before', () => {});
    test('dies', die);
    test('recovers', async ({}, info) => { test.skip(false); if (info.retry < 2) await die(); });
    test('after', () => {});
  `, '2', 'retries: 2');
  assert.match(stderr, /FAIL .*dies.*\n.*worker process exited unexpectedly \(code=null, signal=SIGKILL\)/);
  assert.match(stdout, /4 passed, 1 failed, 0 skipped/);
});
