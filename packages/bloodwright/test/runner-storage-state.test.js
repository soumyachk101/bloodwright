import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { saveStorageState } from '../runner-storage.js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const chrome = process.env.BLOODWRIGHT_TEST_CHROME;
const live = { skip: !chrome && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 40_000 };

test('overwriting a storage state file restricts its permissions', { skip: process.platform === 'win32' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bloodwright-storage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.json');
  await writeFile(path, '{}');
  await chmod(path, 0o644);
  const client = { send: async () => ({ cookies: [] }) };
  const state = await saveStorageState(client, 'context', { pages: [], origins: [] }, { path });
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), state);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test('storage state round-trips cookies and origin values without reapplying them', live, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bloodwright-storage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const spec = join(dir, 'storage.spec.mjs');
  await writeFile(spec, `
    import assert from 'node:assert/strict';
    import { readFile } from 'node:fs/promises';
    import { fileURLToPath } from 'node:url';
    import { test, expect } from '@playwright/test';
    const origin = 'https://storage.invalid';
    const other = 'http://another.invalid';
    const statePath = fileURLToPath(new URL('./nested/state.json', import.meta.url));
    const mock = context => context.route('**/*', route => route.fulfill({
      contentType: 'text/html', body: '<!doctype html><script>window.onLoadRole = localStorage.getItem("role");</script>',
    }));
    test('captures and restores', async ({ browser, context, page }) => {
      expect(await context.storageState()).toEqual({ cookies: [], origins: [] });
      await mock(context);
      await page.goto(origin);
      await page.evaluate(() => {
        localStorage.setItem('role', 'admin');
        document.cookie = 'session=test; Secure; SameSite=Lax; Path=/';
      });
      const extra = await context.newPage();
      await extra.goto(other);
      await extra.evaluate(() => localStorage.setItem('other', 'yes'));
      const state = await context.storageState({ path: statePath });
      expect(state.cookies).toEqual([{
        name: 'session', value: 'test', domain: 'storage.invalid', path: '/', expires: -1,
        httpOnly: false, secure: true, sameSite: 'Lax',
      }]);
      expect(state.origins).toEqual([
        { origin, localStorage: [{ name: 'role', value: 'admin' }] },
        { origin: other, localStorage: [{ name: 'other', value: 'yes' }] },
      ]);
      expect(JSON.parse(await readFile(statePath, 'utf8'))).toEqual(state);
      const restored = await browser.newContext({ storageState: statePath });
      expect(await restored.storageState()).toEqual(state);
      await mock(restored);
      const next = await restored.newPage();
      await next.goto(origin);
      expect(await next.evaluate(() => window.onLoadRole)).toBe('admin');
      expect(await next.evaluate(() => document.cookie)).toBe('session=test');
      await next.evaluate(() => localStorage.removeItem('role'));
      await next.reload();
      expect(await next.evaluate(() => window.onLoadRole)).toBeNull();
      const second = await restored.newPage();
      await second.goto(other);
      expect(await second.evaluate(() => localStorage.getItem('other'))).toBe('yes');
      await restored.close();
      await assert.rejects(browser.newContext({ storageState: { origins: [{ origin: 'file:///tmp', localStorage: [] }] } }), /HTTP/);
      await assert.rejects(browser.newContext({ storageState: statePath + '.missing' }), /ENOENT/);
    });
    test.describe('inline use', () => {
      test.use({ storageState: { origins: [{ origin, localStorage: [{ name: 'role', value: 'inline' }] }] } });
      test('applies fixture state', async ({ context, page }) => {
        await mock(context);
        await page.goto(origin);
        expect(await page.evaluate(() => window.onLoadRole)).toBe('inline');
        expect(await page.evaluate(() => document.cookie)).toBe('');
      });
    });
  `);
  const { stdout } = await exec(process.execPath, [cli, 'test', '--reporter', 'summary', spec, '--executable-path', chrome], { timeout: 30_000 });
  assert.match(stdout, /2 passed, 0 failed, 0 skipped/);
});
