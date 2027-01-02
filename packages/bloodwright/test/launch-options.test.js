import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'bloodwright-core/compat';
import { discoverBrowser, launchArgs, launchBrowser } from '../launcher.js';
import { startProxy } from './fixtures/proxy.js';

const executablePath = process.env.BLOODWRIGHT_TEST_CHROME;
const chromeTest = { skip: !executablePath && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 30_000 };
const chromeOptions = { executablePath, engine: 'chromium', timeout: 10_000 };

const args = (options, engine = 'chromium') => launchArgs(engine, '/tmp/profile', options);

test('chromiumSandbox only disables the sandbox when false', () => {
  assert.ok(args({ chromiumSandbox: false }).includes('--no-sandbox'));
  assert.ok(!args({ chromiumSandbox: true }).includes('--no-sandbox'));
  assert.ok(!args().includes('--no-sandbox'));
});

test('ignoreDefaultArgs drops defaults but keeps managed, explicit, and user flags', () => {
  const some = args({ ignoreDefaultArgs: ['--headless=new', '--disable-sync', '--user-data-dir=/tmp/profile'] });
  assert.ok(!some.includes('--headless=new') && !some.includes('--disable-sync'));
  assert.ok(some.includes('--user-data-dir=/tmp/profile') && some.includes('--no-first-run'));
  const managed = ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', '--user-data-dir=/tmp/profile'];
  assert.deepEqual(args({ ignoreDefaultArgs: true, args: ['--mute-audio'] }), [...managed, '--mute-audio']);
  assert.deepEqual(args({ ignoreDefaultArgs: true }, 'blood'), managed);
  assert.deepEqual(args({ ignoreDefaultArgs: true, chromiumSandbox: false }), [...managed, '--no-sandbox']);
  assert.throws(() => args({ ignoreDefaultArgs: '--disable-sync' }), /boolean or an array/);
});

test('caller feature flags override the defaults in either direction', () => {
  const featureFlags = options => args(options).filter(flag => flag.includes('-features='));
  const enabled = flags => flags.find(flag => flag.startsWith('--enable-features=')) ?? '';
  const disabled = flags => flags.find(flag => flag.startsWith('--disable-features=')) ?? '';

  // CDPScreenshotNewSurface is enabled by default; disabling it must remove it from the enable list.
  const off = featureFlags({ args: ['--disable-features=CDPScreenshotNewSurface'] });
  assert.ok(!enabled(off).includes('CDPScreenshotNewSurface'));
  assert.ok(disabled(off).includes('CDPScreenshotNewSurface'));
  assert.ok(enabled(off).includes('SkipListAccountsWithoutGaiaCookies'));

  // MediaRouter is disabled by default; enabling it must remove it from the disable list.
  const on = featureFlags({ args: ['--enable-features=MediaRouter'] });
  assert.ok(enabled(on).includes('MediaRouter'));
  assert.ok(!disabled(on).includes('MediaRouter'));

  // Named both ways, the last mention wins and the feature appears in exactly one list.
  const lastOff = featureFlags({ args: ['--enable-features=Foo', '--disable-features=Foo'] });
  assert.ok(!enabled(lastOff).includes('Foo') && disabled(lastOff).includes('Foo'));
  const lastOn = featureFlags({ args: ['--disable-features=Foo', '--enable-features=Foo'] });
  assert.ok(enabled(lastOn).includes('Foo') && !disabled(lastOn).includes('Foo'));
});

test('proxy becomes Chromium flags without leaking credentials', () => {
  const flags = args({ proxy: { server: 'user:secret@127.0.0.1:8000', bypass: '.example.com, internal' } });
  assert.ok(flags.includes('--proxy-server=http://127.0.0.1:8000'));
  assert.ok(flags.includes('--proxy-bypass-list=*.example.com;internal;<-loopback>'));
  assert.ok(!flags.join(' ').includes('secret'));
  assert.ok(!args({ proxy: { server: 'socks5://h:1', bypass: 'localhost' } }).join(' ').includes('<-loopback>'));
  assert.throws(() => args({ proxy: {} }), /non-empty string/);
  assert.throws(() => args({ proxy: { server: 'socks5://h:1', username: 'u' } }), /SOCKS proxy authentication/);
});

test('channel resolves installed browsers and rejects unknown ones', async () => {
  await assert.rejects(discoverBrowser({ channel: 'netscape' }), /Unknown browser channel: netscape/);
  await assert.rejects(discoverBrowser({ channel: 'chrome', engine: 'blood' }), /does not have browser channels/);
  assert.deepEqual(await discoverBrowser({ channel: 'chrome', executablePath: process.execPath }),
    { executablePath: process.execPath, engine: 'chromium' });
});

for (const channel of ['chromium', 'chrome', 'msedge']) {
  test('launches the ' + channel + ' channel when installed', { timeout: 60_000 }, async (t) => {
    let found;
    try {
      found = await discoverBrowser({ channel });
    } catch (error) {
      assert.match(error.message, /is not installed/);
      return t.skip(error.message);
    }
    assert.equal(found.engine, 'chromium');
    // Some hosts, including CI runners with Edge, cannot start a channel browser with its sandbox.
    const browser = await chromium.launch({ channel, chromiumSandbox: false, timeout: 45_000 });
    t.after(() => browser.close());
    assert.ok(browser.version());
  });
}

test('saves downloads under downloadsPath', chromeTest, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'bloodwright-downloads-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const downloadsPath = join(root, 'nested');
  const origin = await startProxy(t);
  const browser = await chromium.launch({ ...chromeOptions, downloadsPath });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(origin);
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('link').click()]);
  const path = await download.path();
  assert.equal(dirname(path), downloadsPath);
  assert.equal(await readFile(path, 'utf8'), 'report');
  await browser.close();
  await access(downloadsPath);
});

test('routes through an authenticated proxy, and contexts can override it', chromeTest, async (t) => {
  const server = await startProxy(t, { requireAuth: true });
  const other = await startProxy(t);
  const browser = await chromium.launch({ ...chromeOptions, proxy: { server, username: 'user', password: 'pass' } });
  t.after(() => browser.close());
  for (const [options, expected] of [[undefined, 'Proxied user:pass'], [{ proxy: { server: other } }, 'Proxied anonymous']]) {
    const page = await browser.newPage(options);
    await page.goto('http://proxied.invalid/');
    assert.equal(await page.locator('h1').innerText(), expected);
  }
});

test('launches with sandbox and default-argument options applied', chromeTest, async (t) => {
  const browser = await chromium.launch({
    ...chromeOptions, chromiumSandbox: false, ignoreDefaultArgs: ['--disable-sync'],
  });
  t.after(() => browser.close());
  const cdp = await browser.newBrowserCDPSession();
  const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
  if (process.platform !== 'linux') return;
  const cmdline = await readFile('/proc/' + processInfo.find(entry => entry.type === 'browser').id + '/cmdline', 'utf8');
  assert.match(cmdline, /--no-sandbox/);
  assert.doesNotMatch(cmdline, /--disable-sync/);
});

test('a managed launch lists only the contexts you create', chromeTest, async (t) => {
  const browser = await chromium.launch(chromeOptions);
  t.after(() => browser.close());
  assert.deepEqual(browser.contexts(), []);
  const context = await browser.newContext();
  assert.deepEqual(browser.contexts(), [context]);
  const page = await browser.newPage();
  assert.deepEqual(browser.contexts(), [context, page.context()]);
  await context.close();
  await page.close();
  assert.deepEqual(browser.contexts(), []);
});

test('keeps the default context when args open a page', chromeTest, async (t) => {
  const browser = await chromium.launch({ ...chromeOptions, args: ['about:blank'] });
  t.after(() => browser.close());
  assert.equal(browser.contexts().length, 1);
});

test('keeps the default context when ignoreDefaultArgs restores the startup page', chromeTest, async (t) => {
  for (const ignoreDefaultArgs of [['--no-startup-window'], ['--disable-sync']]) {
    const browser = await chromium.launch({ ...chromeOptions, ignoreDefaultArgs });
    t.after(() => browser.close());
    assert.equal(browser.contexts().length, ignoreDefaultArgs[0] === '--no-startup-window' ? 1 : 0);
    await browser.close();
  }
});

test('keeps the default context when attaching over cdpUrl', chromeTest, async (t) => {
  const local = await launchBrowser(chromeOptions);
  t.after(() => local.close());
  const browser = await chromium.launch({ cdpUrl: local.endpoint });
  t.after(() => browser.close());
  assert.equal(browser.contexts().length, 1);
});

test('local Chromium launches through Playwright over a pipe with Bloodwright flags', async () => {
  const { launch } = await import('../launch.js');
  const options = await launch({ launch: async (options) => options }, {
    executablePath: process.execPath, engine: 'chromium', ignoreDefaultArgs: ['--disable-sync'], env: { A: '1' },
  });
  assert.equal(options.executablePath, process.execPath);
  assert.deepEqual(options.args.filter(flag => /^--(?:remote-debugging|user-data-dir|headless|no-startup-window)/.test(flag)), []);
  assert.ok(options.args.includes('--disable-renderer-backgrounding') && !options.args.includes('--disable-sync'));
  assert.deepEqual(options.ignoreDefaultArgs, ['--disable-sync', '--mute-audio']);
  assert.equal(options.chromiumSandbox, true);
  assert.equal(options.env.A, '1');
  const full = await launch({ launch: async (options) => options }, { executablePath: process.execPath, engine: 'chromium', lowMemory: false });
  assert.ok(full.ignoreDefaultArgs.includes('--disable-back-forward-cache'));
});
