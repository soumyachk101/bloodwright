import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { onPath, passesOnBothTools } from './fixtures/both-tools.js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const chrome = process.env.BLOODWRIGHT_TEST_CHROME;
const live = { skip: !chrome && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 90_000 };

async function fixture(t, files) {
  const dir = await mkdtemp(join(tmpdir(), 'bloodwright-launch-options-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, contents] of Object.entries(files)) {
    const path = join(dir, name);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, contents);
  }
  return dir;
}

const run = (cwd, ...args) => exec(process.execPath, [cli, 'test', '--reporter', 'summary', ...args], { cwd, timeout: 60_000 });

test('test.use({ launchOptions }) starts the browser with those options', live,
  t => passesOnBothTools(t, `
    import { test, expect } from '@playwright/test';
    test.use({ launchOptions: { executablePath: ${JSON.stringify(onPath(chrome))}, args: ['--user-agent=from-file'] } });
    test('user agent', async ({ page }) => {
      expect(await page.evaluate(() => navigator.userAgent)).toBe('from-file');
    });
  `, chrome));

test("a file's launchOptions replaces the config's headless too", live, async t => {
  const dir = await fixture(t, {
    'bw.config.mjs': "export default { testDir: '.', use: { launchOptions: { headless: false } } };",
    'a.spec.mjs': `
      import { test, expect } from '@playwright/test';
      test.use({ launchOptions: {} });
      test('runs headless', async ({ page }) => {
        expect(await page.evaluate(() => navigator.userAgent)).toContain('HeadlessChrome');
      });
    `,
  });
  const { stdout } = await run(dir, '-c', 'bw.config.mjs', '--executable-path', chrome);
  assert.match(stdout, /1 passed, 0 failed/);
});

test('test.use({ channel }) picks the browser channel for the file', live,
  t => passesOnBothTools(t, `
    import { test, expect } from '@playwright/test';
    test.use({ channel: 'chromium', launchOptions: { executablePath: ${JSON.stringify(onPath(chrome))}, args: ['--user-agent=from-file'] } });
    test('user agent', async ({ page }) => {
      expect(await page.evaluate(() => navigator.userAgent)).toBe('from-file');
    });
  `, chrome));

test("undefined keeps the config's launchOptions", live, async t => {
  const dir = await fixture(t, {
    'bw.config.mjs': "export default { testDir: '.', use: { launchOptions: { args: ['--user-agent=from-config'] } } };",
    'a.spec.mjs': `
      import { test, expect } from '@playwright/test';
      test.use({ launchOptions: undefined, channel: undefined });
      test('user agent', async ({ page }) => {
        expect(await page.evaluate(() => navigator.userAgent)).toBe('from-config');
      });
    `,
  });
  const { stdout } = await run(dir, '-c', 'bw.config.mjs', '--executable-path', chrome);
  assert.match(stdout, /1 passed, 0 failed/);
});

test('test.use({ launchOptions }) inside test.describe is rejected, as in Playwright', live, async t => {
  const dir = await fixture(t, {
    'a.spec.mjs': `
      import { test } from '@playwright/test';
      test.describe('group', () => {
        test.use({ launchOptions: { args: ['--user-agent=x'] } });
        test('never runs', () => {});
      });
    `,
  });
  await assert.rejects(run(dir, 'a.spec.mjs', '--workers', '1', '--executable-path', chrome),
    /Cannot use\(\{ launchOptions \}\) in a describe group, because it forces a new worker/);
});

test('test.use({ channel }) inside test.describe is rejected, as in Playwright', live, async t => {
  const dir = await fixture(t, {
    'a.spec.mjs': `
      import { test } from '@playwright/test';
      test.describe('group', () => {
        test.use({ channel: 'chromium' });
        test('never runs', () => {});
      });
    `,
  });
  await assert.rejects(run(dir, 'a.spec.mjs', '--workers', '1', '--executable-path', chrome),
    /Cannot use\(\{ channel \}\) in a describe group, because it forces a new worker/);
});

test('launchOptions that only change output warn', live, async t => {
  const dir = await fixture(t, {
    'traces.spec.mjs': `
      import { test, expect } from '@playwright/test';
      test.use({ launchOptions: { tracesDir: '/tmp/traces', args: ['--user-agent=from-file'] } });
      test('runs', async ({ page }) => {
        expect(await page.evaluate(() => navigator.userAgent)).toBe('from-file');
      });
    `,
  });
  const { stdout, stderr } = await run(dir, 'traces.spec.mjs', '--workers', '1', '--executable-path', chrome);
  assert.match(stderr, /ignores this test\.use\(\) launch option: tracesDir/);
  assert.match(stdout, /1 passed/);
});

test('files with different launchOptions get their own browsers, with --workers 2', live, async t => {
  const dir = await fixture(t, {
    'a.spec.mjs': `
      import { test, expect } from '@playwright/test';
      test.use({ launchOptions: { args: ['--user-agent=from-a'] } });
      test('a', async ({ page }) => {
        expect(await page.evaluate(() => navigator.userAgent)).toBe('from-a');
      });
    `,
    'b.spec.mjs': `
      import { test, expect } from '@playwright/test';
      test.use({ launchOptions: { args: ['--user-agent=from-b'] } });
      test('b', async ({ page }) => {
        expect(await page.evaluate(() => navigator.userAgent)).toBe('from-b');
      });
    `,
    'c.spec.mjs': `
      import { test, expect } from '@playwright/test';
      test('c', async ({ page }) => {
        const ua = await page.evaluate(() => navigator.userAgent);
        expect(ua).not.toBe('from-a');
        expect(ua).not.toBe('from-b');
      });
    `,
  });
  const { stdout } = await run(dir, '--workers', '2', '--executable-path', chrome);
  assert.match(stdout, /3 passed, 0 failed/);
});

test("a file's launchOptions replaces the config's, and the CLI executablePath wins", live, async t => {
  const dir = await fixture(t, {
    'bw.config.mjs': `export default ${JSON.stringify({
      testDir: '.', workers: 1,
      use: { headless: true, launchOptions: { executablePath: chrome, args: ['--user-agent=from-config'] } },
    })};\n`,
    'replace.spec.mjs': `
      import { test, expect } from '@playwright/test';
      test.use({ launchOptions: { args: ['--user-agent=from-file'] } });
      test('file wins over config', async ({ page }) => {
        expect(await page.evaluate(() => navigator.userAgent)).toBe('from-file');
      });
    `,
    'cli.spec.mjs': `
      import { test, expect } from '@playwright/test';
      test.use({ launchOptions: { executablePath: '/nonexistent/chrome', args: ['--user-agent=from-file'] } });
      test('CLI wins over file', async ({ page }) => {
        expect(await page.evaluate(() => navigator.userAgent)).toBe('from-file');
      });
    `,
  });
  const replaced = await run(dir, '-c', 'bw.config.mjs', '--executable-path', chrome, 'replace.spec.mjs');
  assert.match(replaced.stdout, /1 passed, 0 failed/);
  const cliWins = await run(dir, 'cli.spec.mjs', '--workers', '1', '--executable-path', chrome);
  assert.match(cliWins.stdout, /1 passed, 0 failed/);
});

test('test.extend({ launchOptions }) is rejected instead of ignored', live, async t => {
  const dir = await fixture(t, {
    'a.spec.mjs': `
      import { test as base } from '@playwright/test';
      const test = base.extend({ launchOptions: { args: ['--user-agent=x'] } });
      test('never runs', () => {});
    `,
  });
  await assert.rejects(run(dir, 'a.spec.mjs', '--executable-path', chrome), /cannot override launchOptions in test\.extend\(\)/);
});
