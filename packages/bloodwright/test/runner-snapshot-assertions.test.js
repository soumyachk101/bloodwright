import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const stockPackage = createRequire(import.meta.url).resolve('@playwright/test/package.json');
const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const chrome = process.env.BLOODWRIGHT_TEST_CHROME;

async function fixture(t, spec) {
  const dir = await mkdtemp(join(tmpdir(), 'bloodwright-snapshots-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await symlink(join(dirname(stockPackage), '..', '..'), join(dir, 'node_modules'), 'junction');
  await writeFile(join(dir, 'fixture.spec.mjs'), `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    import { expect, test } from '@playwright/test';
    ${spec}
  `);
  const config = join(dir, 'playwright.config.mjs');
  const run = async (engine, settings, flags = [], executablePath, env = {}) => {
    await writeFile(config, 'export default ' + JSON.stringify({
      workers: 1, reporter: 'line', ...settings,
      use: { viewport: { width: 100, height: 100 }, launchOptions: { executablePath } },
    }));
    const args = engine === 'Playwright' ? [join(dirname(stockPackage), 'cli.js')] : [cli];
    return exec(process.execPath, [...args, 'test', '-c', config, ...flags,
      ...(engine === 'Bloodwright' && executablePath ? ['--executable-path', executablePath] : [])],
    { cwd: dir, timeout: 20_000, env: { ...process.env, FORCE_COLOR: '0', ...env } })
      .then(({ stdout, stderr }) => ({ code: 0, output: stdout + stderr }), error => {
        if (typeof error.code !== 'number') throw error;
        return { code: error.code, output: error.stdout + error.stderr };
      });
  };
  return { dir, run };
}

for (const engine of ['Playwright', 'Bloodwright']) {
  test(engine + ' snapshot update modes, names, mismatch attachments, and CLI flags', async t => {
    const { dir, run } = await fixture(t, `
      test('snapshot', ({}, info) => {
        const value = process.env.SNAPSHOT_VALUE;
        try {
          expect(value).toMatchSnapshot(['nested', 'value.txt']);
        } catch (error) {
          if (info.config.updateSnapshots !== 'none') {
            assert.deepEqual(info.attachments.map(item => item.name).sort(), ['nested/value-actual.txt', 'nested/value-expected.txt']);
            console.log(info.attachments[1].name);
          }
          throw error;
        }
        expect(Buffer.from(value)).toMatchSnapshot({ name: 'bytes.dat' });
        expect('').toMatchSnapshot();
      });
    `);
    const baseline = join(dir, 'fixture.spec.mjs-snapshots', 'nested', 'value-' + process.platform + '.txt');
    const check = async (mode, flags, value, code) => {
      const result = await run(engine, mode ? { updateSnapshots: mode } : { retries: 1 }, flags, undefined, { SNAPSHOT_VALUE: value });
      assert.equal(result.code, code, result.output);
      return result.output;
    };
    assert.match(await check('none', [], 'first', 1), /snapshot doesn't exist/i);
    await assert.rejects(readFile(baseline), { code: 'ENOENT' });
    await check(undefined, [], 'first', 1);
    assert.equal(await readFile(baseline, 'utf8'), 'first');
    assert.match(await check('missing', [], 'second', 1), /value-actual\.txt/);
    assert.equal(await readFile(baseline, 'utf8'), 'first');
    await check('changed', [], 'second', 0);
    await check('none', ['--update-snapshots'], 'third', 0);
    await check('none', ['-u', 'changed'], 'fourth', 0);
    assert.equal(await readFile(baseline, 'utf8'), 'fourth');
    await check('all', ['--update-snapshots=none'], 'fifth', 1);
    await check('none', ['--ignore-snapshots'], 'fifth', 0);
    assert.equal(await readFile(baseline, 'utf8'), 'fourth');
  });

  test(engine + ' snapshot ignore config and project override', async t => {
    const { run } = await fixture(t, `
      test('snapshot', ({}, info) => {
        assert.equal(info.project.ignoreSnapshots, info.project.name !== 'checks');
        expect('sample').toMatchSnapshot('absent.txt');
      });
    `);
    const result = await run(engine, { updateSnapshots: 'none', ignoreSnapshots: true,
      projects: [{ name: 'skips' }, { name: 'checks', ignoreSnapshots: false }] });
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, /1 passed/);
    assert.match(result.output, /1 failed/);
    assert.match(result.output, /snapshot doesn't exist/i);
  });

  test(engine + ' page, locator, ARIA, and PNG snapshots', {
    skip: !chrome && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests',
  }, async t => {
    const { run } = await fixture(t, `
      test('browser snapshots', async ({ page }, info) => {
        await page.setContent('<style>*{margin:0}p{width:20px;height:20px;background:red}</style><p>hello</p>');
        const locator = page.locator('p');
        await expect(page).toHaveScreenshot(['nested', 'page.png'], { clip: { x: 0, y: 0, width: 30, height: 30 },
          style: 'p { color: blue }', mask: [locator], maskColor: '#FFFF00', omitBackground: true, scale: 'css' });
        await expect(locator).toHaveScreenshot({ name: 'locator.png', animations: 'disabled', caret: 'hide' });
        await expect(page).toMatchAriaSnapshot({ name: 'page.aria.yml' });
        await expect(locator).toMatchAriaSnapshot();
        const original = await page.screenshot({ clip: { x: 0, y: 0, width: 100, height: 100 } });
        expect(original).toMatchSnapshot('buffer.png');
        if (info.config.updateSnapshots === 'none') {
          await page.evaluate(() => {
            const box = document.createElement('div');
            box.style = 'position:fixed;left:90px;top:90px;width:2px;height:2px;background:black';
            document.body.append(box);
          });
          const changed = await page.screenshot();
          expect(changed).toMatchSnapshot('buffer.png', { maxDiffPixels: 4, maxDiffPixelRatio: 0.0004, threshold: 0 });
          assert.throws(() => expect(changed).toMatchSnapshot('buffer.png', { maxDiffPixels: 3 }), /4 pixels/);
          const attachments = info.attachments.filter(item => /buffer-2-(expected|actual|diff)\\.png/.test(item.name));
          assert.equal(attachments.length, 3);
          for (const item of attachments) assert.equal(readFileSync(item.path)[0], 137);
          await assert.rejects(expect(page).toHaveScreenshot('absent.png'), /snapshot doesn't exist/i);
          await assert.rejects(expect(locator).toHaveScreenshot('invalid.txt'), /extension/);
          await assert.rejects(expect(page.locator('aside')).toHaveScreenshot('locator.png', { timeout: 150 }));
        }
      });
    `);
    const executablePath = (await exec('sh', ['-c', 'command -v "$0"', chrome])).stdout.trim();
    for (const mode of ['missing', 'none']) {
      const result = await run(engine, { updateSnapshots: mode }, [], executablePath);
      assert.equal(result.code, 0, result.output);
      assert.match(result.output, /1 passed/);
    }
  });
}
