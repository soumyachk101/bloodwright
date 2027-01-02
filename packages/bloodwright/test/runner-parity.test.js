import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

// Runs every spec in fixtures/parity under Playwright Test and under Bloodwright, on the same browser.
const exec = promisify(execFile);
const chrome = process.env.BLOODWRIGHT_TEST_CHROME;
const directory = fileURLToPath(new URL('fixtures/parity', import.meta.url));
const stock = join(createRequire(import.meta.url).resolve('@playwright/test/package.json'), '../cli.js');
const playwright = createRequire(stock).resolve('playwright-core');
const direct = fileURLToPath(new URL('../cli.js', import.meta.url));
const runner = new URL('../runner.js', import.meta.url).href;
const passed = output => Number(/(\d+) passed/.exec(output)?.[1]);

for (const spec of (await readdir(directory)).filter(name => name.endsWith('.spec.mjs'))) {
  test('behaves like Playwright: ' + spec, { skip: !chrome && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 240_000 }, async t => {
    const scratch = await mkdtemp(join(tmpdir(), 'bloodwright-parity-'));
    t.after(() => rm(scratch, { recursive: true, force: true }));
    const config = join(scratch, 'playwright.config.mjs');
    const executablePath = (await exec('sh', ['-c', 'command -v "$0"', chrome])).stdout.trim();
    await writeFile(config, 'export default ' + JSON.stringify({
      testDir: directory, testMatch: spec, timeout: 20_000, workers: 2, outputDir: join(scratch, 'results'), reporter: 'line',
      use: { launchOptions: { executablePath } },
    }));
    const run = (args, library = runner) => exec(process.execPath, [...args, '-c', config], { timeout: 115_000, maxBuffer: 2 ** 26, env: { ...process.env, PARITY_BROWSER: executablePath, PARITY_PLAYWRIGHT: playwright, PARITY_RUNNER: library } })
      .then(({ stdout }) => stdout, error => assert.fail(error.stdout + error.stderr));
    const expected = passed(await run([stock, 'test'], pathToFileURL(playwright).href));
    assert.ok(expected > 0);
    assert.equal(passed(await run([direct, 'test', '--executable-path', executablePath])), expected);
  });
}
