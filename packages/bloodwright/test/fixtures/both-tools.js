import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const packageDir = fileURLToPath(new URL('../../', import.meta.url));
const bloodwright = join(packageDir, 'cli.js');
const playwright = createRequire(import.meta.url).resolve('@playwright/test/cli');

// Playwright needs a path, while BLOODWRIGHT_TEST_CHROME may be a command name.
export const onPath = command => command.includes('/') ? command
  : process.env.PATH.split(delimiter).map(dir => join(dir, command)).find(existsSync) ?? command;

/** Runs one spec on Playwright Test and on `bloodwright test` in the same Chrome, and requires both to pass. */
export async function passesOnBothTools(t, source, chrome, use) {
  const executablePath = onPath(chrome);
  // Inside the package, so that Playwright Test can resolve '@playwright/test'.
  const dir = await mkdtemp(join(packageDir, 'test', '.both-tools-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  await writeFile(join(dir, 'both.spec.mjs'), source);
  await writeFile(join(dir, 'config.mjs'), 'export default ' + JSON.stringify({
    testDir: '.', timeout: 15_000, workers: 1, use: { ...use, headless: true, launchOptions: { executablePath } },
  }) + ';\n');
  for (const [name, args] of [
    ['Playwright', [playwright, 'test', '-c', 'config.mjs', '--reporter=line', '--output=' + join(dir, 'results')]],
    ['Bloodwright', [bloodwright, 'test', '-c', 'config.mjs', '--executable-path', executablePath, 'both.spec.mjs']],
  ]) {
    try { await exec(process.execPath, args, { cwd: dir, env, maxBuffer: 1 << 24 }); }
    catch (error) { assert.fail(name + ' failed:\n' + error.stdout + error.stderr); }
  }
}
