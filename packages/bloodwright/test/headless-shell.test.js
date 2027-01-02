import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { launchDirectSession } from '../direct-session.js';
import { processChildren } from '../../../benchmarks/memory.mjs';
import { canRunHelper, sandboxBlocked, sandboxLaunch } from '../linux-sandbox.js';
import { findHeadlessShell } from '../playwright-cache.js';
import { chromium } from '../runner.js';
import { SessionManager } from '../session.js';

let executablePath = findHeadlessShell();
const shell = executablePath;
if (executablePath && process.platform === 'linux') {
  // Ubuntu blocks the shell's sandbox, and these tests only open their own pages.
  const directory = mkdtempSync(join(tmpdir(), 'bloodwright-shell-'));
  after(() => rmSync(directory, { recursive: true, force: true }));
  const wrapper = join(directory, 'chrome-headless-shell');
  writeFileSync(wrapper, `#!/bin/sh\nexec '${executablePath}' --no-sandbox "$@"\n`);
  chmodSync(wrapper, 0o700);
  executablePath = wrapper;
}
const options = { skip: !executablePath && 'Run `bloodwright install` for live headless shell tests', timeout: 60_000 };

test('dialogs that nobody handles are dismissed in the headless shell', options, async t => {
  const session = await launchDirectSession({ engine: 'chromium', executablePath });
  t.after(() => session.close());
  const direct = await (await session.newContext()).newPage();
  assert.equal(await direct.evaluate('confirm("Continue?")'), false);
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage();
  assert.equal(await page.evaluate(() => confirm('Continue?')), false);
});

test('popups that become downloads are reported in the headless shell', options, async t => {
  const server = createServer((request, response) => {
    if (request.url === '/download') response.setHeader('content-disposition', 'attachment; filename=a.txt');
    else response.setHeader('content-type', 'text/html');
    response.end('x');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const [popup] = await Promise.all([context.waitForEvent('page', { timeout: 5_000 }), page.evaluate(() => void window.open('/download'))]);
  assert.equal(popup.url(), '');
});

test('snapshots include cross-site iframes in the headless shell', options, async t => {
  const server = createServer((request, response) => response.setHeader('content-type', 'text/html').end(request.url === '/frame'
    ? '<button>Inside</button>' : `<iframe src="http://localhost:${server.address().port}/frame"></iframe>`));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const manager = new SessionManager();
  t.after(() => manager.closeAll());
  await manager.open({ url: `http://127.0.0.1:${server.address().port}/`, engine: 'chromium', executablePath });
  assert.match((await manager.snapshot()).text, /button "Inside"/);
});

test('the setuid helper needs the privileges that hardened containers remove', () => {
  const status = (bounding, noNewPrivs) => `CapBnd:\t${bounding}\nNoNewPrivs:\t${noNewPrivs}\n`;
  assert.equal(canRunHelper(status('000001ffffffffff', 0)), true);
  assert.equal(canRunHelper(status('000001ffffffffff', 1)), false);
  assert.equal(canRunHelper(status('00000000a80425fb', 0)), false);
  assert.equal(canRunHelper(''), false);
});

const helped = shell && sandboxLaunch(shell, {}).args.length > 0;
test('the headless shell keeps its sandbox where Linux blocks user namespaces', {
  skip: !helped && 'Needs the restriction of Ubuntu 23.10+ and an installed Google Chrome', timeout: 60_000,
}, async t => {
  const browser = await chromium.launch({ executablePath: shell });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto('data:text/html,<p>ok</p>');
  const renderers = [];
  const children = await processChildren();
  const visit = pid => {
    const command = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    if (command.startsWith(shell) && command.includes('--type=renderer')) renderers.push(pid);
    for (const child of children.get(pid) ?? []) visit(child);
  };
  for (const child of children.get(process.pid) ?? []) visit(child);
  assert.ok(renderers.length);
  for (const pid of renderers) {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    assert.match(status, /^Seccomp:\s*2$/m);
    assert.ok(/^NSpid:\s*(.*)$/m.exec(status)[1].split(/\s+/).length > 1, 'the renderer has its own PID namespace');
  }
});

const noHelper = { ...process.env, CHROME_DEVEL_SANDBOX: '' };
const run = (args, cwd) => promisify(execFile)(process.execPath, args, { cwd, env: noHelper, timeout: 90_000 })
  .catch(({ stdout, stderr }) => ({ stdout, stderr, failed: true }));
const blocked = shell && sandboxBlocked(shell, { env: noHelper });
const blockedOptions = { skip: !blocked && 'Needs the headless shell and root, a container, or Ubuntu 23.10+', timeout: 120_000 };
const warning = /the browser's sandbox cannot start here, so the browser runs without it/g;

test('compat turns a blocked sandbox off with one warning, unless the caller requires it', blockedOptions, async () => {
  const script = options => `import { chromium } from '${new URL('../compat.js', import.meta.url)}';
    for (let i = 0; i < 2; i++) {
      const browser = await chromium.launch(${JSON.stringify({ engine: 'chromium', ...options })});
      const page = await browser.newPage();
      await page.setContent('<p>ran</p>');
      console.log(await page.textContent('p'));
      await browser.close();
    }`;
  const swapped = await run(['--input-type=module', '-e', script({})]);
  assert.equal(swapped.stdout, 'ran\nran\n', swapped.stderr);
  assert.equal(swapped.stderr.match(warning)?.length, 1);
  const required = await run(['--input-type=module', '-e', script({ executablePath: shell, chromiumSandbox: true })]);
  assert.ok(required.failed);
  assert.doesNotMatch(required.stderr, warning);
});

test('a blocked sandbox of an installed browser is turned off, even if the browser leaves a helper behind', blockedOptions, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'bloodwright-sandbox-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const wrapper = join(directory, 'chrome');
  const install = before => writeFileSync(wrapper, `#!/bin/sh\n${before}\nexec '${shell}' "$@"\n`, { mode: 0o755 });
  install('');
  const compat = await run(['--input-type=module', '-e', `import { chromium } from '${new URL('../compat.js', import.meta.url)}';
    await (await chromium.launch({ executablePath: '${wrapper}' })).close();
    console.log('ran');`]);
  assert.equal(compat.stdout, 'ran\n', compat.stderr);
  assert.equal(compat.stderr.match(warning)?.length, 1);
  writeFileSync(join(directory, 'a.test.mjs'), `import { test } from '${new URL('../runner.js', import.meta.url)}';
    test('a', async ({ page }) => { await page.setContent('<p>ran</p>'); });`);
  install('sleep 60 >&2 &');
  const started = performance.now();
  const suite = await run([fileURLToPath(new URL('../cli.js', import.meta.url)), 'test', '--executable-path', wrapper], directory);
  assert.match(suite.stdout, /1 passed/, suite.stderr);
  assert.equal((suite.stdout + suite.stderr).match(warning)?.length, 1);
  assert.ok(performance.now() - started < 20_000);
});

test('direct launches keep a blocked sandbox and say how to go on', blockedOptions, async () => {
  const direct = await run(['--input-type=module', '-e', `import { launchDirect } from '${new URL('../direct.js', import.meta.url)}';
    await launchDirect({ executablePath: '${shell}' });`]);
  assert.ok(direct.failed);
  assert.ok(direct.stderr.includes(blocked), direct.stderr);
});

test('bloodwright test turns a blocked sandbox off with one warning per run', blockedOptions, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'bloodwright-sandbox-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const runner = new URL('../runner.js', import.meta.url);
  const use = options => `export default { workers: 2, globalSetup: './setup.mjs', use: { launchOptions: ${JSON.stringify({ executablePath: shell, ...options })} } };`;
  writeFileSync(join(directory, 'setup.mjs'), `import { chromium } from '${runner}';
    export default async () => { await (await chromium.launch({ executablePath: '${shell}' })).close(); };`);
  for (const name of ['a', 'b']) {
    writeFileSync(join(directory, name + '.test.mjs'), `import { test, expect } from '${runner}';
      test('${name}', async ({ page }) => { await page.setContent('<p>ran</p>'); await expect(page.locator('p')).toHaveText('ran'); });`);
  }
  const suite = async options => {
    writeFileSync(join(directory, 'bloodwright.config.mjs'), use(options));
    return run([fileURLToPath(new URL('../cli.js', import.meta.url)), 'test', '--config', 'bloodwright.config.mjs'], directory);
  };
  const swapped = await suite({});
  assert.ok(!swapped.failed, swapped.stdout + swapped.stderr);
  assert.match(swapped.stdout, /2 passed/);
  assert.equal((swapped.stdout + swapped.stderr).match(warning)?.length, 1);
  assert.ok((await suite({ chromiumSandbox: true })).failed);
});
