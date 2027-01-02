import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs, { access, chmod, copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { chromium, devices } from 'bloodwright-core/compat';
import { CDPClient, connectDirect, launchDirect } from 'bloodwright-core/direct';
import { launch } from '../launch.js';
import { browserEnvironment, browserPath, discoverBrowser, launchArgs, launchBrowser, linuxGroupHasLiveProcesses, timeoutSignal } from '../launcher.js';
import { pauseStorage } from './fixtures/pause-storage.js';

const executablePath = process.env.BLOODWRIGHT_TEST_CHROME;
const chromeTest = { skip: !executablePath && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 30_000 };
const chromeOptions = { executablePath, engine: 'chromium', timeout: 10_000 };

async function procProfile(pid) {
  if (process.platform !== 'linux') return;
  const cmdline = await readFile('/proc/' + pid + '/cmdline', 'utf8');
  return cmdline.split('\0').find(arg => arg.startsWith('--user-data-dir='));
}

async function assertExited(pid, profile) {
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  if (!profile) return;
  const pids = (await readdir('/proc')).filter(name => /^\d+$/.test(name));
  const cmdlines = await Promise.all(pids.map(name => readFile('/proc/' + name + '/cmdline', 'utf8').catch(() => '')));
  assert.equal(cmdlines.some(cmdline => cmdline.split('\0').includes(profile)), false, 'no browser worker still uses the profile');
}

test('sanitizes inherited browser variables and preserves explicit overrides', async (t) => {
  const preserved = {
    DISPLAY: ':99', LANG: 'C.UTF-8', PATH: '/bin', HTTP_PROXY: 'http://example.org',
    XDG_RUNTIME_DIR: '/tmp/runtime', CHROME_LOG_FILE: '/tmp/chrome.log',
  };
  const names = [
    'APP_TOKEN', 'API_KEY', 'APP_PASSWORD', 'APP_PASSWD', 'APP_AUTH', 'APP_PRIVATE', 'APP_COOKIE',
    'APP_SESSION_ID', 'GOOGLE_APPLICATION_CREDENTIALS', 'AWS_REGION', 'OPENAI_ORG', 'ANTHROPIC_MODEL',
    'GEMINI_MODEL', 'GITHUB_ACTOR', 'GH_TOKEN', 'NPM_TOKEN', 'PYPI_USERNAME', 'DATABASE_URL', 'APP_SECRET',
  ];
  const synthetic = { ...preserved, ...Object.fromEntries(names.map(name => [name, 'inherited-fixture'])) };
  const originals = Object.fromEntries(Object.keys(synthetic).map(name => [name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of Object.entries(originals)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  Object.assign(process.env, synthetic);
  const sanitized = browserEnvironment();
  for (const [name, value] of Object.entries(preserved)) assert.equal(sanitized[name], value);
  for (const name of names) assert.equal(Object.hasOwn(sanitized, name), false);

  const overrides = { APP_TOKEN: 'explicit-fixture', LANG: 'C' };
  const env = await launch({ launch: options => options.env }, {
    executablePath: process.execPath, engine: 'chromium', env: overrides,
  });
  assert.deepEqual(env, { ...sanitized, ...overrides });
  for (const [name, value] of Object.entries(synthetic)) assert.equal(process.env[name], value);
});

test('discovers Blood first, supports Chromium and explicit overrides, rejects missing paths', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bloodwright-unit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const blood = join(dir, 'blood-browser');
  const chrome = join(dir, 'google-chrome');
  for (const path of [blood, chrome]) {
    await writeFile(path, '');
    await chmod(path, 0o700);
  }
  const env = { PATH: dir, BLOODWRIGHT_BROWSER_PATH: undefined, PLAYWRIGHT_BROWSERS_PATH: join(dir, 'cache') };
  assert.deepEqual(await discoverBrowser({ env }), { executablePath: blood, engine: 'blood' });
  assert.deepEqual(await discoverBrowser({ engine: 'chromium', env }), { executablePath: chrome, engine: 'chromium' });
  assert.deepEqual(await discoverBrowser({ env: { ...env, BLOODWRIGHT_BROWSER_PATH: chrome } }),
    { executablePath: chrome, engine: 'chromium' });
  assert.deepEqual(await discoverBrowser({ executablePath: blood, env: { ...env, BLOODWRIGHT_BROWSER_PATH: chrome } }),
    { executablePath: blood, engine: 'blood' });
  await assert.rejects(discoverBrowser({ executablePath: join(dir, 'missing'), env }), /not executable/);
  await assert.rejects(discoverBrowser({ env: { ...env, PATH: '' } }), /No supported browser/);
  await assert.rejects(discoverBrowser({ env: { ...env, PATH: relative(process.cwd(), dir) } }), /No supported browser/);
  await assert.rejects(discoverBrowser({ engine: 'unknown', env }), /Unknown browser engine/);
});

test('headless launches prefer the newest complete headless shell from the Playwright cache', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bloodwright-shell-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const windows = process.platform === 'win32';
  const platform = { linux: process.arch === 'arm64' ? 'linux-arm64' : 'linux64',
    darwin: process.arch === 'arm64' ? 'mac-arm64' : 'mac-x64', win32: 'win64' }[process.platform];
  const cache = join(dir, 'cache');
  const install = async (revision, complete = true) => {
    const root = join(cache, 'chromium_headless_shell-' + revision);
    const path = join(root, 'chrome-headless-shell-' + platform, 'chrome-headless-shell' + (windows ? '.exe' : ''));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, '\x7fELF', { mode: 0o700 });
    if (complete) await writeFile(join(root, 'INSTALLATION_COMPLETE'), '');
    return path;
  };
  const chrome = join(dir, windows ? 'google-chrome.exe' : 'google-chrome');
  await writeFile(chrome, '', { mode: 0o700 });
  const env = { PATH: dir, BLOODWRIGHT_BROWSER_PATH: undefined, PLAYWRIGHT_BROWSERS_PATH: cache };
  const discover = async options => (await discoverBrowser({ engine: 'chromium', env, chromiumSandbox: false, ...options })).executablePath;
  assert.equal(await discover(), chrome);
  await install(999);
  const shell = await install(1260);
  await install(1300, false);
  assert.equal(await discover(), shell);
  assert.equal(await discover({ headless: true }), shell);
  for (const options of [{ headless: false }, { profile: dir }, { args: ['--load-extension=/ext'] }, { executablePath: chrome },
    { env: { ...env, BLOODWRIGHT_BROWSER_PATH: chrome } }]) assert.equal(await discover(options), chrome);
  if (!windows) assert.equal(browserPath({ engine: 'chromium', env }), chrome);
  const restricted = process.platform === 'linux'
    && (await readFile('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').catch(() => '')).trim() === '1';
  if (restricted) {
    assert.equal(await discover({ chromiumSandbox: undefined, env: { ...env, CHROME_DEVEL_SANDBOX: '' } }), chrome);
    assert.equal(await discover({ chromiumSandbox: undefined, env: { ...env, CHROME_DEVEL_SANDBOX: chrome } }), chrome, 'a helper must be setuid root');
    assert.equal(await discover({ chromiumSandbox: undefined, args: ['--no-sandbox'] }), shell);
  }
  const shellOnly = { ...env, PATH: '' };
  assert.equal(await discover({ env: shellOnly, profile: dir }), shell);
  assert.equal(browserPath({ engine: 'chromium', env: shellOnly }), shell);
  await assert.rejects(discover({ env: shellOnly, headless: false }), /No supported browser/);
});

test('discovers the paired native browser without using the npm launcher', async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'bloodwright-pair-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const windows = process.platform === 'win32';
  const browserName = windows ? 'blood-browser.exe' : 'blood-browser';
  const wrapper = join(dir, 'node_modules', '@context-dot-dev', 'blood-browser');
  const platform = join(wrapper, 'node_modules', '@context-dot-dev', 'blood-browser-' + process.platform + '-' + process.arch);
  const binary = join(platform, 'bin', browserName);
  const chrome = join(dir, windows ? 'google-chrome.exe' : 'google-chrome');
  await mkdir(join(platform, 'bin'), { recursive: true });
  await writeFile(join(dir, 'package.json'), '{"type":"module"}');
  await writeFile(join(wrapper, 'package.json'), '{}');
  await writeFile(join(platform, 'package.json'), '{}');
  for (const file of ['launcher.js', 'linux-sandbox.js', 'playwright-cache.js', 'playwright-peer.js']) {
    await copyFile(new URL('../' + file, import.meta.url), join(dir, file));
  }
  for (const file of [binary, chrome]) await writeFile(file, '', { mode: 0o700 });
  if (!windows) {
    const shim = join(wrapper, 'launcher.cjs');
    await writeFile(shim, '', { mode: 0o700 });
    await symlink(shim, join(dir, browserName));
  }
  const { discoverBrowser: discover } = await import(pathToFileURL(join(dir, 'launcher.js')).href);
  const previousPath = process.env.PATH;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  });
  process.env.PATH = dir;
  const env = { HOME: dir, BLOODWRIGHT_BROWSER_PATH: undefined };
  const chromium = { executablePath: chrome, engine: 'chromium' };
  assert.deepEqual(await discover({ env }), { executablePath: binary, engine: 'blood' });
  assert.deepEqual(await discover({ engine: 'chromium', env }), chromium);
  assert.deepEqual(await discover({ executablePath: chrome, env: { ...env, BLOODWRIGHT_BROWSER_PATH: binary } }), chromium);
  assert.deepEqual(await discover({ env: { ...env, BLOODWRIGHT_BROWSER_PATH: chrome } }), chromium);
  for (const key of ['PATH', 'Path']) {
    await assert.rejects(discover({ engine: 'blood', env: { ...env, [key]: dir } }), /No supported browser/);
  }
  await assert.rejects(discover({ executablePath: join(dir, 'missing'), env }), /not executable/);
  await rm(binary);
  assert.deepEqual(await discover({ env }), chromium);
  if (!windows) {
    const local = join(dir, '.local', 'bin', browserName);
    await mkdir(join(dir, '.local', 'bin'), { recursive: true });
    await writeFile(local, '', { mode: 0o700 });
    assert.deepEqual(await discover({ env }), { executablePath: local, engine: 'blood' });
  }
});

test('builds isolated launch flags with opt-out memory flags and rejects conflicts', () => {
  const chrome = launchArgs('chromium', '/tmp/profile', { args: ['--window-size=800,600'] });
  assert.ok(chrome.includes('--remote-debugging-port=0'));
  assert.ok(chrome.includes('--remote-debugging-address=127.0.0.1'));
  assert.ok(chrome.includes('--headless=new'));
  assert.ok(chrome.includes('--disable-background-networking'));
  assert.ok(chrome.includes('--window-size=800,600'));
  assert.ok(!launchArgs('chromium', '/tmp/profile', { lowMemory: false, headless: false }).includes('--disable-background-networking'));
  assert.ok(!launchArgs('blood', '/tmp/profile').includes('--disable-background-networking'));
  assert.ok(chrome.includes('--no-startup-window'));
  assert.ok(!chrome.includes('about:blank'));
  for (const arg of ['https://example.com', 'about:blank', '--app=https://example.com']) {
    assert.ok(!launchArgs('chromium', '/tmp/profile', { args: [arg] }).includes('--no-startup-window'), arg);
  }
  assert.equal(launchArgs('blood', '/tmp/profile').at(-1), 'about:blank');
  assert.throws(() => launchArgs('blood', '/tmp/profile', { headless: false }), /only supports headless/);
  assert.throws(() => launchArgs('chromium', '/tmp/profile', { args: ['--remote-debugging-port=9222'] }), /override/);
  for (const flag of ['-user-data-dir', ' /HEADLESS ', '--remote-allow-origins']) {
    assert.throws(() => launchArgs('chromium', '/tmp/profile', { args: [flag] }), /override/);
  }
});

const playwrightDisabled = '--disable-features=AvoidUnnecessaryBeforeUnloadCheckSync,DestroyProfileOnBrowserClose,'
  + 'HttpsUpgrades,HttpsFirstBalancedModeAutoEnable,LensOverlay,MediaRouter,PaintHolding,'
  + 'SuppressFullscreenFromUnfocusedView,ThirdPartyStoragePartitioning,AvoidCorsURLLoaderRestartOnRedirect,'
  + 'OptimizationHints,NetworkTimeServiceQuerying,AimEnabled,PreconnectToSearch,TcpPortRandomizationWin,'
  + 'msForceBrowserSignIn,msEdgeUpdateLaunchServicesPreferredVersion';

test('passes each Chromium feature switch once, with caller features taking part', () => {
  const switches = (flags, kind) => flags.filter(flag => flag.startsWith('--' + kind + '-features='));
  const flags = launchArgs('chromium', '/tmp/profile', {
    args: ['--enable-features=Caller,WebUIOmniboxPopup', '--disable-features=Translate'],
  });
  const [enabled, ...extraEnabled] = switches(flags, 'enable');
  const [disabled, ...extraDisabled] = switches(flags, 'disable');
  assert.deepEqual([extraEnabled, extraDisabled], [[], []]);
  assert.match(enabled, /CDPScreenshotNewSurface.*Caller,WebUIOmniboxPopup$/);
  assert.match(disabled, /^--disable-features=\w.*PaintHolding,.*,WebUIOmniboxAimPopup,Translate$/);

  const stock = launchArgs('chromium', '/tmp/profile', { lowMemory: false });
  assert.deepEqual(switches(stock, 'enable'), ['--enable-features=CDPScreenshotNewSurface,SkipListAccountsWithoutGaiaCookies']);
  assert.deepEqual(switches(stock, 'disable'), [playwrightDisabled]);
  assert.ok(!stock.includes('--disable-back-forward-cache'));
  assert.deepEqual(switches(launchArgs('blood', '/tmp/profile'), 'disable'), []);
});

test('matches Chromium features by name when they carry trials or parameters', () => {
  const flags = launchArgs('chromium', '/tmp/profile', {
    args: [
      '--enable-features=WebUIOmniboxPopup:param/val,Caller:a/1,CDPScreenshotNewSurface<Trial',
      '--enable-features=Caller<Study.Group:a/2',
      '--disable-features=Translate<Trial,Translate',
    ],
  });
  assert.deepEqual(flags.filter(flag => /^--(?:enable|disable)-features=/.test(flag)), [
    '--enable-features=CDPScreenshotNewSurface<Trial,SkipListAccountsWithoutGaiaCookies,'
      + (process.platform === 'linux' ? 'NetworkServiceInProcess2,' : '')
      + 'WebUIOmniboxPopup:param/val,Caller<Study.Group:a/2',
    playwrightDisabled + ',WebUIOmniboxAimPopup,Translate',
  ]);
});

test('passes Playwright automation switches so pages are not throttled or backgrounded', () => {
  const headless = launchArgs('chromium', '/tmp/profile');
  for (const flag of [
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows', '--hide-scrollbars',
    '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4',
  ]) assert.ok(headless.includes(flag), flag);
  const headed = launchArgs('chromium', '/tmp/profile', { headless: false, lowMemory: false });
  assert.ok(headed.includes('--disable-renderer-backgrounding'));
  assert.ok(!headed.includes('--hide-scrollbars'));
  assert.ok(!launchArgs('blood', '/tmp/profile').includes('--disable-renderer-backgrounding'));
  const kept = launchArgs('chromium', '/tmp/profile', { ignoreDefaultArgs: ['--hide-scrollbars'] });
  assert.ok(!kept.includes('--hide-scrollbars') && kept.includes('--disable-renderer-backgrounding'));
  assert.ok(!launchArgs('chromium', '/tmp/profile', { ignoreDefaultArgs: true }).includes('--disable-renderer-backgrounding'));
});

test('reports invalid and unavailable direct endpoints', async (t) => {
  await assert.rejects(connectDirect('file:///tmp/browser'), /CDP URL/);
  const server = createServer((_, response) => response.writeHead(404).end());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  await assert.rejects(connectDirect('http://127.0.0.1:' + server.address().port), /HTTP 404/);
});

test('cleans startup failures if executable exits before advertising CDP', async () => {
  await assert.rejects(launchDirect({ executablePath: process.execPath, timeout: 3000 }), /exited before/);
});

test('direct discovery rejects another authority and oversized metadata', async (t) => {
  const server = createServer((request, response) => {
    if (request.url === '/large/json/version') return response.end(' '.repeat(65_537));
    response.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://example.invalid/devtools/browser/test' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = 'http://127.0.0.1:' + server.address().port;
  await assert.rejects(connectDirect(address), /different WebSocket host or port/);
  await assert.rejects(connectDirect(address + '/large'), /oversized JSON/);
});

test('direct CDP errors only use string messages and numeric codes', async () => {
  const socket = new EventTarget();
  socket.readyState = WebSocket.OPEN;
  socket.send = (data) => socket.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({ id: JSON.parse(data).id, error: { message: 42, code: -32601 } }),
  }));
  socket.close = () => {};
  const client = new CDPClient(socket, 1000);
  await assert.rejects(client.send('Browser.getVersion'), { message: 'CDP command failed', code: -32601 });
  await client.close();
});

test('rejects unsupported Playwright launch options instead of silently dropping them', async () => {
  await assert.rejects(chromium.launch({ firefoxUserPrefs: {} }),
    /Unsupported Bloodwright launch option: firefoxUserPrefs/);
});

test('launches Chrome, evaluates over direct CDP, and closes the owned process', chromeTest, async (t) => {
  const client = await launchDirect(chromeOptions);
  t.after(() => client.close());
  const { pid } = client;
  if (process.platform === 'linux') {
    const flags = (await readFile('/proc/' + pid + '/cmdline', 'utf8')).split('\0');
    assert.ok(flags.includes('--remote-debugging-pipe'));
    assert.ok(!flags.some(flag => flag.startsWith('--remote-debugging-port')));
  }
  const profile = await procProfile(pid);
  const { targetId } = await client.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await client.send('Target.attachToTarget', { targetId, flatten: true });
  const { result } = await client.send('Runtime.evaluate', { expression: '2 + 2', returnByValue: true }, sessionId);
  assert.equal(result.value, 4);
  await assert.rejects(client.send('Unknown.command'), error => error.code === -32601);
  await client.close();
  await assertExited(pid, profile);
  await assert.rejects(client.send('Browser.getVersion'), /closed/);
});

test('persistent CDP close lets Chromium and its helpers finish without cutting the pipe', {
  skip: process.platform !== 'linux' && 'Requires a Linux process group and CDP pipe',
  timeout: 15_000,
}, async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'bloodwright-graceful-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const browser = join(profile, 'browser');
  const leader = join(profile, 'leader');
  const flushed = join(profile, 'flushed');
  const helper = `
    const fs = require('node:fs');
    const timer = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(leader)})) return;
      clearInterval(timer);
      setTimeout(() => fs.writeFileSync(${JSON.stringify(flushed)}, 'yes'), 100);
    }, 10);
  `;
  await writeFile(browser, `#!/usr/bin/env node
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const input = fs.createReadStream(null, { fd: 3, autoClose: false, encoding: 'utf8' });
let pending = '';
input.on('data', chunk => {
  pending += chunk;
  let end;
  while ((end = pending.indexOf('\\0')) !== -1) {
    const { id, method } = JSON.parse(pending.slice(0, end));
    pending = pending.slice(end + 1);
    fs.writeSync(4, JSON.stringify({ id, result: {} }) + '\\0');
    if (method !== 'Browser.close') continue;
    fs.closeSync(4);
    spawn(process.execPath, ['-e', ${JSON.stringify(helper)}], { stdio: 'ignore' }).unref();
    setTimeout(() => {
      fs.writeFileSync(${JSON.stringify(leader)}, input.readableEnded ? 'pipe closed' : 'pipe open');
      process.exit(0);
    }, 100);
  }
});
`, { mode: 0o700 });
  const client = await launchDirect({ executablePath: browser, engine: 'chromium', profile });
  t.after(() => client.close());
  await client.close();
  assert.equal(await readFile(leader, 'utf8'), 'pipe open');
  assert.equal(await readFile(flushed, 'utf8'), 'yes');
});

test('persistent CDP close saves localStorage from every page before Chrome quits', chromeTest, async t => {
  const profile = await mkdtemp(join(tmpdir(), 'bloodwright-storage-'));
  const server = createServer((_, response) => response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html>'));
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const origins = ['127.0.0.1', 'localhost'].map(host => `http://${host}:${server.address().port}/`);
  let client;
  t.after(async () => {
    await client?.close();
    server.close();
    await rm(profile, { recursive: true, force: true });
  });
  const visit = async (url, expression) => {
    const { targetId } = await client.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await client.send('Target.attachToTarget', { targetId, flatten: true });
    await client.send('Page.enable', {}, sessionId);
    const loaded = new Promise(resolve => client.on('event', event => {
      if (event.method === 'Page.loadEventFired' && event.sessionId === sessionId) resolve();
    }));
    await client.send('Page.navigate', { url }, sessionId);
    await loaded;
    return (await client.send('Runtime.evaluate', { expression }, sessionId)).result.value;
  };
  client = await launchDirect({ ...chromeOptions, profile });
  // A page holding this much memory takes long enough to exit for Chrome to report it closed first.
  const save = 'globalThis.held = Array.from({ length: 8 }, () => new Uint8Array(50 << 20).fill(1)); localStorage.setItem("kept", "saved-" + location.hostname)';
  for (const url of origins) await visit(url, save);
  const send = client.send.bind(client);
  let saved;
  client.send = async (method, ...rest) => {
    if (method === 'Browser.close') {
      const directory = join(profile, 'Default', 'Local Storage', 'leveldb');
      const files = (await readdir(directory)).filter(name => /\.(log|ldb)$/.test(name));
      const stored = (await Promise.all(files.map(name => readFile(join(directory, name), 'latin1')))).join('');
      saved = origins.map(url => stored.includes('saved-' + new URL(url).hostname));
    }
    return send(method, ...rest);
  };
  await pauseStorage(profile, 20);
  await client.close();
  assert.deepEqual(saved, [true, true]);
  client = await launchDirect({ ...chromeOptions, profile });
  for (const url of origins) assert.equal(await visit(url, 'localStorage.getItem("kept")'), 'saved-' + new URL(url).hostname);
});

test('forced WebSocket transport launches and evaluates over direct CDP', chromeTest, async (t) => {
  const client = await launchDirect({ ...chromeOptions, transport: 'websocket' });
  t.after(() => client.close());
  assert.match((await client.send('Browser.getVersion')).product, /Chrome/);
  if (process.platform === 'linux') {
    const flags = (await readFile('/proc/' + client.pid + '/cmdline', 'utf8')).split('\0');
    assert.ok(flags.includes('--remote-debugging-port=0'));
  }
});

test('launches and evaluates on a startup page over the direct CDP pipe', {
  ...chromeTest, skip: chromeTest.skip || (process.platform === 'win32' && 'Requires POSIX pipes'),
}, async (t) => {
  const url = 'data:text/html,<title>Pipe startup</title>';
  const client = await launchDirect({ ...chromeOptions, args: [url], transport: 'pipe' });
  t.after(() => client.close());
  const deadline = performance.now() + 5_000;
  let target;
  do {
    const { targetInfos } = await client.send('Target.getTargets');
    target = targetInfos.find(info => info.url === url && info.title === 'Pipe startup');
    if (target) break;
    await delay(25);
  } while (performance.now() < deadline);
  assert.ok(target, 'Chrome should open the launch URL');
  const { sessionId } = await client.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  const { result } = await client.send('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, sessionId);
  assert.equal(result.value, 'Pipe startup');
});

test('attaches via HTTP CDP discovery without stopping the external browser', chromeTest, async (t) => {
  const local = await launchBrowser(chromeOptions);
  t.after(() => local.close());
  const address = new URL(local.endpoint);
  const client = await connectDirect('http://' + address.host);
  assert.equal(client.pid, undefined);
  assert.match((await client.send('Browser.getVersion')).product, /Chrome/);
  await client.close();
  assert.doesNotThrow(() => process.kill(local.pid, 0));
  const browser = await chromium.launch({ cdpUrl: local.endpoint });
  try {
    const page = await browser.newPage(devices['Desktop Chrome']);
    await page.goto('data:text/html,<h1>Remote</h1>');
    assert.equal(await page.locator('h1').innerText(), 'Remote');
  } finally {
    await browser.close();
  }
  assert.doesNotThrow(() => process.kill(local.pid, 0));
});

test('Playwright-compatible launch keeps locators and closes the browser it owns', chromeTest, async (t) => {
  const browser = await chromium.launch(chromeOptions);
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto('data:text/html,<button>Local</button>');
  assert.equal(await page.getByRole('button').innerText(), 'Local');
  const cdp = await browser.newBrowserCDPSession();
  const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
  const pid = processInfo.find(entry => entry.type === 'browser').id;
  const profile = await procProfile(pid);
  await browser.close();
  await assertExited(pid, profile);
});

test('managed Chromium exits when its parent process is killed', {
  ...chromeTest, skip: chromeTest.skip || (process.platform !== 'linux' && 'Requires Linux /proc'),
}, async (t) => {
  const script = `
    import { launchBrowser } from ${JSON.stringify(new URL('../launcher.js', import.meta.url).href)};
    const local = await launchBrowser(${JSON.stringify(chromeOptions)});
    console.log(local.pid);
  `;
  const parent = spawn(process.execPath, ['--input-type=module', '--eval', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => parent.kill('SIGKILL'));
  const [line] = await once(parent.stdout, 'data');
  const pid = Number(line);
  const profile = await procProfile(pid);
  t.after(() => rm(profile.slice(profile.indexOf('=') + 1), { recursive: true, force: true }));
  parent.kill('SIGKILL');
  const running = () => readFile('/proc/' + pid + '/stat', 'utf8').then(stat => !/\) Z /.test(stat), () => false);
  while (await running()) await delay(50);
});

test('ignores zombies and dead processes in Linux process groups', async (t) => {
  const proc = await mkdtemp(join(tmpdir(), 'bloodwright-proc-'));
  t.after(() => rm(proc, { recursive: true, force: true }));
  const addProcess = async (pid, state, group) => {
    const path = join(proc, String(pid));
    await mkdir(path, { recursive: true });
    await writeFile(join(path, 'stat'), `${pid} (browser) renderer) ${state} 1 ${group} 25\n`);
  };
  assert.equal(await linuxGroupHasLiveProcesses(42, proc), false);
  await addProcess(43, 'Z', 42);
  await addProcess(44, 'X', 42);
  await addProcess(45, 'S', 45);
  assert.equal(await linuxGroupHasLiveProcesses(42, proc), false);
  await addProcess(46, 'S', 42);
  assert.equal(await linuxGroupHasLiveProcesses(42, proc), true);
});

test('retries missing and busy DevToolsActivePort reads but propagates other errors', {
  skip: process.platform === 'win32' && 'Requires a POSIX browser fixture',
  timeout: 15_000,
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bloodwright-active-port-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const wrapper = join(dir, 'wrapper');
  await writeFile(wrapper, '#!/bin/sh\nexec sleep 60\n', { mode: 0o700 });
  const options = { executablePath: wrapper, engine: 'chromium', timeout: 3_000 };
  const originalReadFile = readFile;
  const errors = ['ENOENT', 'EBUSY'];
  const denied = Object.assign(new Error('DevToolsActivePort is not readable'), { code: 'EACCES' });
  let fail = false;
  const mockReadFile = t.mock.method(fs, 'readFile', async (path, ...args) => {
    if (typeof path !== 'string' || !path.endsWith('DevToolsActivePort')) {
      return originalReadFile(path, ...args);
    }
    if (fail) throw denied;
    const code = errors.shift();
    if (code) throw Object.assign(new Error(code), { code });
    return '12345\r\n/devtools/browser/fixture\r\n';
  });
  syncBuiltinESMExports();
  try {
    const local = await launchBrowser(options);
    try {
      assert.equal(local.endpoint, 'ws://127.0.0.1:12345/devtools/browser/fixture');
      assert.deepEqual(errors, []);
    } finally {
      await local.close();
    }
    fail = true;
    await assert.rejects(launchBrowser(options), error => error === denied);
  } finally {
    mockReadFile.mock.restore();
    syncBuiltinESMExports();
  }
});

test('close reaps a Unix process group even after its launcher wrapper exits', {
  skip: process.platform === 'win32' && 'Requires POSIX process groups',
  timeout: 15_000,
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bloodwright-wrapper-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const wrapper = join(dir, 'wrapper');
  const release = join(dir, 'release');
  await writeFile(wrapper, `#!/bin/sh
sleep 60 </dev/null >/dev/null 2>&1 &
echo 'DevTools listening on ws://127.0.0.1:12345/devtools/browser/fixture' >&2
while [ ! -f "$RELEASE" ]; do sleep 0.05; done
`, { mode: 0o700 });
  const local = await launchBrowser({ executablePath: wrapper, engine: 'chromium', env: { RELEASE: release }, timeout: 5_000 });
  t.after(() => local.close());
  await writeFile(release, '');
  const running = () => {
    try {
      process.kill(local.pid, 0);
      return true;
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
      return false;
    }
  };
  const deadline = performance.now() + 5_000;
  while (running() && performance.now() < deadline) await delay(25);
  assert.equal(running(), false, 'wrapper should exit before close');
  assert.doesNotThrow(() => process.kill(-local.pid, 0), 'the wrapper left a child in its process group');
  let sawTransientError = false;
  if (process.platform === 'darwin') {
    const kill = process.kill;
    t.mock.method(process, 'kill', (pid, signal) => {
      if (pid === -local.pid && signal === 0 && !sawTransientError) {
        sawTransientError = true;
        throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      }
      return kill(pid, signal);
    });
  }
  await local.close();
  if (process.platform === 'linux') assert.equal(await linuxGroupHasLiveProcesses(local.pid), false);
  else {
    assert.equal(sawTransientError, true);
    assert.throws(() => process.kill(-local.pid, 0), { code: 'ESRCH' });
  }
});

test('close does not wait for stderr and DevTools pipes inherited by a detached helper', {
  skip: process.platform === 'win32' && 'Requires POSIX process groups',
  timeout: 10_000,
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bloodwright-stderr-'));
  const wrapper = join(dir, 'wrapper');
  const pidFile = join(dir, 'helper');
  t.after(async () => {
    const pid = Number(await readFile(pidFile, 'utf8').catch(() => ''));
    if (pid) {
      try { process.kill(pid); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(wrapper, `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const helper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {
  detached: true, stdio: ['ignore', 'ignore', 2, 3, 4],
});
helper.unref();
writeFileSync(process.env.HELPER_PID_FILE, String(helper.pid));
console.error('DevTools listening on ws://127.0.0.1:12345/devtools/browser/fixture');
setTimeout(() => {}, 10000);
`, { mode: 0o700 });
  const script = `
    import { launchBrowser } from ${JSON.stringify(new URL('../launcher.js', import.meta.url).href)};
    const local = await launchBrowser(${JSON.stringify({
      executablePath: wrapper, engine: 'chromium', env: { HELPER_PID_FILE: pidFile }, timeout: 3_000,
    })});
    await local.close();
  `;
  const launcher = spawn(process.execPath, ['--input-type=module', '--eval', script], { stdio: 'inherit' });
  t.after(() => launcher.kill('SIGKILL'));
  assert.deepEqual(await once(launcher, 'exit', { signal: AbortSignal.timeout(7_000) }), [0, null]);
  const helper = Number(await readFile(pidFile, 'utf8'));
  assert.doesNotThrow(() => process.kill(helper, 0));
});

test('Linux close lets the browser exit before signalling its helpers', {
  skip: process.platform !== 'linux' && 'Google Chrome wraps the browser this way only on Linux',
  timeout: 10_000,
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bloodwright-helpers-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const wrapper = join(dir, 'wrapper');
  await writeFile(wrapper, `#!/bin/sh
sh -c 'trap ": > $0/helper-signalled; exit" TERM; : > $0/ready; while :; do sleep 0.05; done' '${dir}' &
trap 'sleep 0.3; [ -e ${dir}/helper-signalled ] || : > ${dir}/leader-first; exit 0' TERM
while [ ! -e '${dir}/ready' ]; do sleep 0.01; done
echo 'DevTools listening on ws://127.0.0.1:12345/devtools/browser/fixture' >&2
wait
`, { mode: 0o700 });
  const local = await launchBrowser({ executablePath: wrapper, engine: 'chromium', timeout: 3_000 });
  await local.close();
  await access(join(dir, 'leader-first'));
  assert.throws(() => process.kill(-local.pid, 0), { code: 'ESRCH' });
});

test('Darwin close tolerates transient EPERM but reports persistent signal denial', {
  skip: process.platform === 'win32' && 'Requires POSIX process groups',
  timeout: 10_000,
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bloodwright-eperm-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const wrapper = join(dir, 'wrapper');
  await writeFile(wrapper, `#!/bin/sh
echo 'DevTools listening on ws://127.0.0.1:12345/devtools/browser/fixture' >&2
exec sleep 10
`, { mode: 0o700 });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const kill = process.kill;
  const options = { executablePath: wrapper, engine: 'chromium', timeout: 3_000 };
  for (const transient of [true, false]) {
    const local = await launchBrowser(options);
    const denial = Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    const denied = [];
    const mockKill = t.mock.method(process, 'kill', (pid, signal) => {
      if (pid !== -local.pid || signal === 0) return kill(pid, signal);
      denied.push(signal);
      if (transient) kill(pid, signal);
      throw denial;
    });
    let now = performance.now();
    const clock = transient ? undefined : t.mock.method(performance, 'now', () => now += 5_000);
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
    try {
      if (transient) await local.close();
      else await assert.rejects(local.close(), error => error === denial);
    } finally {
      Object.defineProperty(process, 'platform', platform);
      mockKill.mock.restore();
      clock?.mock.restore();
      try { kill(-local.pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    assert.deepEqual(denied, transient ? ['SIGTERM'] : ['SIGTERM', 'SIGKILL']);
  }
});

test('launchDirect falls back to WebSocket for Blood Browser shims that reject CDP pipe', {
  skip: process.platform === 'win32' && 'Requires POSIX pipes',
  timeout: 10_000,
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bloodwright-blood-shim-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const shim = join(dir, 'blood-browser');
  await writeFile(shim, `#!/usr/bin/env node
const crypto = require('node:crypto');
const http = require('node:http');
if (process.argv.includes('--remote-debugging-pipe')) process.exit(1);
const server = http.createServer();
server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\\r\\n'
    + 'Upgrade: websocket\\r\\n'
    + 'Connection: Upgrade\\r\\n'
    + 'Sec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n'
  );
  let buf = Buffer.alloc(0);
  socket.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); offset = 4; }
      const maskOffset = offset;
      if (masked) offset += 4;
      if (buf.length < offset + len) return;
      const payload = Buffer.from(buf.subarray(offset, offset + len));
      if (masked) for (let i = 0; i < len; i++) payload[i] ^= buf[maskOffset + (i % 4)];
      buf = buf.subarray(offset + len);
      const { id } = JSON.parse(payload.toString('utf8'));
      const reply = Buffer.from(JSON.stringify({ id, result: { product: 'BloodBrowser/0.1' } }));
      const header = reply.length < 126 ? Buffer.from([0x81, reply.length])
        : Buffer.from([0x81, 126, reply.length >> 8, reply.length & 0xff]);
      socket.write(Buffer.concat([header, reply]));
    }
  });
});
server.listen(0, '127.0.0.1', () => {
  process.stderr.write('DevTools listening on ws://127.0.0.1:' + server.address().port + '/devtools/browser/shim\\n');
});
`, { mode: 0o700 });
  const client = await launchDirect({ executablePath: shim, timeout: 5_000 });
  t.after(() => client.close());
  assert.deepEqual(await client.send('Browser.getVersion'), { product: 'BloodBrowser/0.1' });
  await client.close();
  await assert.rejects(
    launchDirect({ executablePath: shim, engine: 'blood', transport: 'pipe', timeout: 5_000 }),
    /CDP pipe/,
  );
});

test('a timeout combined with other signals still fires after garbage collection', async () => {
  setFlagsFromString('--expose-gc');
  const collect = runInNewContext('gc');
  const lifetime = new AbortController();
  let reason;
  (() => {
    const signal = AbortSignal.any([lifetime.signal, timeoutSignal(200)]);
    signal.addEventListener('abort', () => { reason = signal.reason; }, { once: true });
  })();
  await delay(20);
  collect();
  await delay(400);
  assert.equal(reason?.name, 'TimeoutError');
});
