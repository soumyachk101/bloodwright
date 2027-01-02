import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { accessSync, constants, readFileSync } from 'node:fs';
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { findHeadlessShell } from './playwright-cache.js';
import { loadPeer } from './playwright-peer.js';

const windows = process.platform === 'win32';
const require = createRequire(import.meta.url);
const sensitiveEnv = /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|AUTH|PRIVATE|COOKIE|SESSION_ID)(?:$|_)|^(?:AWS_|OPENAI_|ANTHROPIC_|GEMINI_|GITHUB_|PYPI_|DATABASE_URL$)/i;

/** @param {NodeJS.ProcessEnv} overrides */
export function browserEnvironment(overrides = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !sensitiveEnv.test(name)));
  if (!windows) return { ...env, ...overrides };
  return Object.fromEntries([...Object.entries(env), ...Object.entries(overrides)]
    .map(([name, value]) => [name.toUpperCase(), value]));
}

const bloodNames = ['blood-browser'];
const chromiumNames = [
  'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser',
  'chrome', 'microsoft-edge', 'microsoft-edge-stable', 'msedge', 'brave-browser', 'brave',
];
const chromiumLowMemoryFlags = [
  '--disable-background-networking', '--disable-component-update', '--disable-sync',
  '--disable-component-extensions-with-background-pages', '--disable-field-trial-config',
  // Also a Playwright default; cached previous pages otherwise stay resident.
  '--disable-back-forward-cache',
  // Chrome preloads an omnibox popup renderer that automation never shows.
  '--disable-features=WebUIOmniboxPopup,WebUIOmniboxAimPopup',
  // Saves a process. Linux only: elsewhere the separate network service is what gets sandboxed.
  ...(process.platform === 'linux' ? ['--enable-features=NetworkServiceInProcess2'] : []),
];
// Playwright's own Chromium switches (playwright-core chromiumSwitches.ts), so tests that pass
// under `@playwright/test` see the same timers, focus, paint, and input behavior here.
const chromiumAutomationFlags = [
  '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding', '--disable-ipc-flooding-protection', '--disable-hang-monitor',
  '--disable-breakpad', '--disable-default-apps', '--disable-extensions', '--disable-popup-blocking',
  '--disable-prompt-on-repost', '--disable-search-engine-choice-screen', '--disable-infobars',
  '--allow-pre-commit-input', '--force-color-profile=srgb', '--metrics-recording-only',
  '--password-store=basic', '--use-mock-keychain', '--no-service-autorun',
  '--disable-features=' + [
    'AvoidUnnecessaryBeforeUnloadCheckSync', 'DestroyProfileOnBrowserClose', 'HttpsUpgrades',
    'HttpsFirstBalancedModeAutoEnable', 'LensOverlay', 'MediaRouter', 'PaintHolding',
    'SuppressFullscreenFromUnfocusedView', 'ThirdPartyStoragePartitioning',
    'AvoidCorsURLLoaderRestartOnRedirect', 'OptimizationHints', 'NetworkTimeServiceQuerying',
    'AimEnabled', 'PreconnectToSearch', 'TcpPortRandomizationWin', 'msForceBrowserSignIn',
    'msEdgeUpdateLaunchServicesPreferredVersion',
  ].join(','),
];
// Playwright's headless extras: no overlay scrollbars, and a mouse-like hover/pointer.
const chromiumHeadlessFlags = [
  '--hide-scrollbars',
  '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4',
];
const featureSwitch = /^--(?:enable|disable)-features=/;
const managedFlags = new Set([
  '--remote-debugging-port', '--remote-debugging-address', '--remote-debugging-pipe',
  '--user-data-dir', '--headless', '--host', '--port', '--remote-allow-origins',
]);

// Install locations Playwright uses for its branded channels.
const channels = Object.fromEntries([
  ['chrome', '/opt/google/chrome/chrome', 'Google Chrome', 'Google\\Chrome', 'chrome.exe'],
  ['chrome-beta', '/opt/google/chrome-beta/chrome', 'Google Chrome Beta', 'Google\\Chrome Beta', 'chrome.exe'],
  ['chrome-dev', '/opt/google/chrome-unstable/chrome', 'Google Chrome Dev', 'Google\\Chrome Dev', 'chrome.exe'],
  ['chrome-canary', '/opt/google/chrome-canary/chrome', 'Google Chrome Canary', 'Google\\Chrome SxS', 'chrome.exe'],
  ['msedge', '/opt/microsoft/msedge/msedge', 'Microsoft Edge', 'Microsoft\\Edge', 'msedge.exe'],
  ['msedge-beta', '/opt/microsoft/msedge-beta/msedge', 'Microsoft Edge Beta', 'Microsoft\\Edge Beta', 'msedge.exe'],
  ['msedge-dev', '/opt/microsoft/msedge-dev/msedge', 'Microsoft Edge Dev', 'Microsoft\\Edge Dev', 'msedge.exe'],
  ['msedge-canary', undefined, 'Microsoft Edge Canary', 'Microsoft\\Edge SxS', 'msedge.exe'],
].map(([name, linux, mac, windowsDirectory, windowsBinary]) => [name, {
  linux,
  darwin: '/Applications/' + mac + '.app/Contents/MacOS/' + mac,
  win32: windowsDirectory + '\\Application\\' + windowsBinary,
}]));

async function findChannel(channel, env) {
  let candidates;
  if (channel === 'chromium') {
    const { chromium } = loadPeer('playwright');
    candidates = [chromium.executablePath()];
  } else {
    if (!Object.hasOwn(channels, channel)) throw new Error('Unknown browser channel: ' + channel);
    const path = channels[channel][process.platform];
    const prefixes = [
      env.LOCALAPPDATA, env.PROGRAMFILES, env['PROGRAMFILES(X86)'],
      env.HOMEDRIVE && env.HOMEDRIVE + '\\Program Files', env.HOMEDRIVE && env.HOMEDRIVE + '\\Program Files (x86)',
    ].filter(Boolean);
    candidates = !path ? [] : windows ? prefixes.map(prefix => join(prefix, path)) : [path];
  }
  for (const path of candidates) {
    if (await isExecutable(path)) return path;
  }
  throw new Error('Browser channel is not installed: ' + channel);
}

async function isExecutable(path) {
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function findBinary(name, env, skipNpmLauncher = false) {
  if (name.includes('/') || (windows && name.includes('\\'))) {
    const path = resolve(name);
    return await isExecutable(path) ? path : undefined;
  }
  for (const directory of (env.PATH ?? env.Path ?? '').split(delimiter).filter(isAbsolute)) {
    const path = resolve(directory, windows && !name.endsWith('.exe') ? name + '.exe' : name);
    if (!await isExecutable(path)) continue;
    if (skipNpmLauncher) {
      const target = await realpath(path).catch(() => undefined);
      if (!target || target.endsWith(sep + join('@context-dot-dev', 'blood-browser', 'launcher.cjs'))) continue;
    }
    return path;
  }
}

async function findPairedBloodBrowser() {
  const name = '@context-dot-dev/blood-browser';
  let manifest;
  try {
    const paired = require.resolve(name + '/package.json');
    manifest = require.resolve(name + '-' + process.platform + '-' + process.arch + '/package.json', {
      paths: [dirname(paired)],
    });
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return;
  }
  const binary = join(dirname(manifest), 'bin', windows ? 'blood-browser.exe' : 'blood-browser');
  if (await isExecutable(binary)) return binary;
}

/** Blood Browser itself, never the npm launcher, which doesn't pass on a debugging pipe. */
export async function findBloodBrowser(env = process.env, searchInstalled = true) {
  for (const name of bloodNames) {
    const path = await findBinary(name, env, true);
    if (path) return path;
  }
  if (!searchInstalled) return;
  const paired = await findPairedBloodBrowser();
  if (paired) return paired;
  if (!windows && isAbsolute(env.HOME ?? '')) {
    const local = join(env.HOME, '.local', 'bin', 'blood-browser');
    if (await isExecutable(local)) return local;
  }
}

/**
 * Ubuntu and some hardened kernels let only approved browsers, such as an installed Google Chrome, create the user
 * namespaces that the sandbox needs. `chrome-headless-shell` exits at launch there unless its sandbox is off.
 */
function sandboxRestricted() {
  if (process.platform !== 'linux') return false;
  const setting = name => {
    try { return readFileSync('/proc/sys/' + name, 'utf8').trim(); } catch { return; }
  };
  return setting('kernel/apparmor_restrict_unprivileged_userns') === '1' || setting('kernel/unprivileged_userns_clone') === '0'
    || setting('user/max_user_namespaces') === '0';
}

const extensionSwitch = /^--(?:load-extension|disable-extensions-except)=/;

/**
 * Headless launches prefer `chrome-headless-shell`, as Playwright does. A named profile and extensions keep
 * the full browser: the shell has no extensions, and an older build can discard a newer browser's profile data.
 */
export async function discoverBrowser({
  engine = 'auto', executablePath, channel, headless = true, profile, args = [], chromiumSandbox, env = {},
} = {}) {
  if (!['auto', 'blood', 'chromium'].includes(engine)) throw new Error('Unknown browser engine');
  const searchEnv = { ...process.env, ...env };
  if (channel !== undefined && executablePath === undefined) {
    if (engine === 'blood') throw new Error('Blood Browser does not have browser channels');
    return { executablePath: await findChannel(channel, searchEnv), engine: 'chromium' };
  }
  const override = executablePath ?? searchEnv.BLOODWRIGHT_BROWSER_PATH;
  if (override !== undefined) {
    const path = await findBinary(override, searchEnv);
    if (!path) throw new Error('Configured browser executable is not executable or was not found');
    const kind = /^blood-browser(?:\.exe)?$/i.test(basename(path)) ? 'blood' : 'chromium';
    return { executablePath: path, engine: engine === 'auto' ? kind : engine };
  }
  if (engine !== 'chromium') {
    const path = await findBloodBrowser(searchEnv, !Object.hasOwn(env, 'PATH') && !Object.hasOwn(env, 'Path'));
    if (path) return { executablePath: path, engine: 'blood' };
  }
  if (engine !== 'blood') {
    const shell = headless ? findHeadlessShell(searchEnv) : undefined;
    const sandboxed = chromiumSandbox !== false && !args.includes('--no-sandbox');
    if (shell && profile === undefined && !args.some(arg => extensionSwitch.test(arg)) && !(sandboxed && sandboxRestricted())) {
      return { executablePath: shell, engine: 'chromium' };
    }
    for (const name of chromiumNames) {
      const path = await findBinary(name, searchEnv);
      if (path) return { executablePath: path, engine: 'chromium' };
    }
    if (shell) return { executablePath: shell, engine: 'chromium' };
  }
  throw new Error('No supported browser found; install one or set BLOODWRIGHT_BROWSER_PATH');
}

/** The full browser, which also runs headed, or the headless shell when that is all there is. Playwright's `executablePath()` is synchronous, so this search is too. */
export function browserPath({ engine = 'auto', executablePath, env = {} } = {}) {
  const searchEnv = { ...process.env, ...env };
  const find = name => (isAbsolute(name) ? [name] : (searchEnv.PATH ?? searchEnv.Path ?? '').split(delimiter).map(directory => join(directory, name)))
    .find(path => { try { accessSync(path, constants.X_OK); return true; } catch { return false; } });
  const given = executablePath ?? searchEnv.BLOODWRIGHT_BROWSER_PATH;
  const names = given !== undefined ? [given] : [...engine === 'chromium' ? [] : bloodNames, ...engine === 'blood' ? [] : chromiumNames];
  for (const name of names) {
    const path = find(name);
    if (path) return path;
  }
  const shell = given === undefined && engine !== 'blood' ? findHeadlessShell(searchEnv) : undefined;
  if (shell) return shell;
  throw new Error('No supported browser found; install one or set BLOODWRIGHT_BROWSER_PATH');
}

function proxyArgs(proxy) {
  if (typeof proxy?.server !== 'string' || !proxy.server.trim()) throw new TypeError('Proxy server must be a non-empty string');
  const server = proxy.server.trim();
  const url = new URL(server.includes('://') ? server : 'http://' + server);
  if (url.protocol.startsWith('socks') && (proxy.username || proxy.password)) {
    throw new Error('Chromium does not support SOCKS proxy authentication');
  }
  const hosts = (proxy.bypass ?? '').split(',').map(host => host.trim()).filter(Boolean);
  const bypass = hosts.map(host => host.startsWith('.') ? '*' + host : host);
  // Chromium skips the proxy for loopback addresses unless told otherwise; match Playwright.
  const loopback = ['localhost', '127.0.0.1', '::1', '[::]', '[::1]', '<loopback>', '<-loopback>'];
  if (!hosts.some(host => loopback.includes(host))) bypass.push('<-loopback>');
  return [
    '--proxy-server=' + url.protocol + '//' + url.host,
    ...(bypass.length ? ['--proxy-bypass-list=' + bypass.join(';')] : []),
  ];
}

function mediaArgs(autoplay, muteAudio) {
  return [
    ...(autoplay ? ['--autoplay-policy=no-user-gesture-required'] : []),
    ...(muteAudio ? ['--mute-audio'] : []),
  ];
}

export function opensPage(args = []) {
  return args.some((arg) => {
    const value = arg.trim();
    return /^--?app=/.test(value) || (value !== '' && !value.startsWith('-') && !(windows && value.startsWith('/')));
  });
}

function features(flags, kind) {
  const prefix = '--' + kind + '-features=';
  return flags.filter(flag => flag.startsWith(prefix)).flatMap(flag => flag.slice(prefix.length).split(',')).filter(Boolean);
}

// Drops the field trial and parameters from `Name<Trial:key/value`.
function featureName(feature) {
  return feature.split(/[:<]/, 1)[0];
}

// Chromium reads only the last --enable-features and --disable-features, so pass each once.
// A feature the caller names overrides the default for it, in either direction; when the
// caller names it both ways, the last mention wins, matching Chromium's last-switch rule.
function mergeFeatures(defaults, args) {
  const requested = new Map();
  for (const flag of args) {
    const kind = flag.startsWith('--enable-features=') ? 'enable'
      : flag.startsWith('--disable-features=') ? 'disable' : undefined;
    if (kind) for (const name of features([flag], kind)) requested.set(featureName(name), kind);
  }
  const merged = Object.entries({
    enable: [...features(defaults, 'enable').filter(name => requested.get(featureName(name)) !== 'disable'),
      ...features(args, 'enable').filter(name => requested.get(featureName(name)) === 'enable')],
    disable: [...features(defaults, 'disable').filter(name => requested.get(featureName(name)) !== 'enable'),
      ...features(args, 'disable').filter(name => requested.get(featureName(name)) === 'disable')],
  }).flatMap(([kind, names]) => names.length ? ['--' + kind + '-features=' + [...new Map(names.map(name => [featureName(name), name])).values()].join(',')] : []);
  const others = flags => flags.filter(flag => !featureSwitch.test(flag));
  return [...others(defaults), ...merged, ...others(args)];
}

// Places a launched profile where the CLI daemon can find and remove it after a crash.
export const profileParent = Symbol('profileParent');
export const trackedProfileEnv = 'BLOODWRIGHT_TRACKED_PROFILE';

export function launchArgs(engine, profile, {
  headless = true, args = [], lowMemory = true, chromiumSandbox, ignoreDefaultArgs = false, proxy,
  autoplay = false, muteAudio = false, isolateSites = false,
} = {}, pipe = false) {
  if (typeof ignoreDefaultArgs !== 'boolean' && !Array.isArray(ignoreDefaultArgs)) {
    throw new TypeError('ignoreDefaultArgs must be a boolean or an array of flags');
  }
  const defaults = (flags) => ignoreDefaultArgs === true ? []
    : flags.filter(flag => !(ignoreDefaultArgs || []).includes(flag));
  if (engine === 'blood' && !headless) throw new Error('Blood Browser only supports headless launch');
  for (const arg of args) {
    const flag = arg.trim().split('=', 1)[0];
    const normalized = flag.replace(/^(?:--?|\/)/, '--').toLowerCase();
    if (managedFlags.has(normalized)) {
      throw new Error('Browser arguments must not override managed CDP, profile, or headless flags');
    }
  }
  return [
    ...(pipe ? ['--remote-debugging-pipe'] : ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0']),
    '--user-data-dir=' + profile,
    ...(chromiumSandbox === false ? ['--no-sandbox'] : []),
    ...(proxy ? proxyArgs(proxy) : []),
    ...(engine === 'chromium' ? mediaArgs(autoplay, muteAudio) : []),
    ...(engine !== 'chromium' ? [...args, ...defaults(['about:blank'])] : mergeFeatures(defaults([
      ...(headless ? ['--headless=new', ...chromiumHeadlessFlags] : []),
      ...(isolateSites ? ['--site-per-process'] : []),
      '--no-first-run', '--no-default-browser-check',
      ...chromiumAutomationFlags,
      ...(opensPage(args) ? [] : ['--no-startup-window']),
      '--disable-dev-shm-usage', '--enable-features=CDPScreenshotNewSurface,SkipListAccountsWithoutGaiaCookies',
      ...(lowMemory ? chromiumLowMemoryFlags : []),
    ]), args)),
  ];
}

export function operationTimeout(timeout = 30_000) {
  if (!Number.isInteger(timeout) || timeout < 0 || timeout > 2_147_483_647) {
    throw new Error('Timeout must be an integer from 0 to 2147483647 milliseconds');
  }
  return timeout;
}

/** Like `AbortSignal.timeout`, which Node 22 can garbage collect inside `AbortSignal.any` so that it never fires. */
export function timeoutSignal(milliseconds) {
  const controller = new AbortController();
  setTimeout(() => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), milliseconds).unref();
  return controller.signal;
}

function localEndpoint(port, path) {
  const number = Number(port);
  if (!Number.isInteger(number) || number < 1 || number > 65535 || !/^\/devtools\/browser\/[\w-]+$/.test(path)) return;
  return 'ws://127.0.0.1:' + number + path;
}

export function signalProcess(child, signal, group = false) {
  if (!child.pid) return;
  try {
    if (group && !windows) process.kill(-child.pid, signal);
    else if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  } catch (error) {
    if (error.code === 'EPERM' && group && process.platform === 'darwin') return error;
    if (error.code !== 'ESRCH') throw error;
  }
}

export async function linuxGroupHasLiveProcesses(pgid, proc = '/proc') {
  const pids = (await readdir(proc)).filter(name => /^\d+$/.test(name));
  for (let i = 0; i < pids.length; i += 64) {
    const stats = await Promise.all(pids.slice(i, i + 64).map(pid =>
      readFile(join(proc, pid, 'stat'), 'utf8').catch(error => {
        if (['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) return '';
        throw error;
      })));
    for (const stat of stats) {
      const [state, , group] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (Number(group) === pgid && state !== 'Z' && state !== 'X') return true;
    }
  }
  return false;
}

async function groupAlive(pid) {
  try {
    process.kill(-pid, 0);
  } catch (error) {
    // Darwin can report EPERM while the last process in the group is exiting.
    if (error.code === 'EPERM' && process.platform === 'darwin') return true;
    if (error.code !== 'ESRCH') throw error;
    return false;
  }
  return process.platform !== 'linux' || linuxGroupHasLiveProcesses(pid);
}

export async function groupExitsWithin(pid, ms) {
  const deadline = performance.now() + ms;
  while (await groupAlive(pid)) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return false;
    await delay(Math.min(50, remaining));
  }
  return true;
}

async function exitsWithin(exited, ms) {
  const controller = new AbortController();
  try {
    return await Promise.race([
      exited.then(() => true),
      delay(ms, false, { signal: controller.signal, ref: false }),
    ]);
  } finally {
    controller.abort();
  }
}

export function launchBrowser(options = {}, signal) {
  return launchLocal(options, false, signal);
}

export async function launchBrowserPipe(options = {}, signal) {
  if (windows) throw new Error('CDP pipe transport requires POSIX');
  return launchLocal(options, true, signal);
}

async function launchLocal(options, pipeTransport, signal) {
  const timeout = operationTimeout(options.timeout);
  signal?.throwIfAborted();
  const browser = await discoverBrowser(options);
  signal?.throwIfAborted();
  const parent = options[profileParent];
  const persistentProfile = Boolean(options.profile);
  const directory = persistentProfile ? undefined
    : await mkdtemp(parent ? join(parent, 'chromium-' + process.pid + '-') : join(tmpdir(), 'bloodwright-'));
  // The daemon's crash cleanup expects the profile inside its own directory.
  const profile = persistentProfile ? resolve(options.profile) : parent ? join(directory, 'profile') : directory;
  const cleanupProfile = async () => {
    if (directory !== undefined) await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  };
  const readPort = () => readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(error => {
    if (!['ENOENT', 'EBUSY'].includes(error.code)) throw error;
    return '';
  });
  let child;
  let startupPage;
  let previousPort;
  try {
    if (persistentProfile) {
      await mkdir(profile, { recursive: true, mode: 0o700 });
      if (!pipeTransport) previousPort = await readPort();
    } else if (parent) await mkdir(profile, { mode: 0o700 });
    signal?.throwIfAborted();
    // The pipe lets Chromium exit when its parent goes away.
    const lifecyclePipe = browser.engine === 'chromium' && !pipeTransport;
    const flags = launchArgs(browser.engine, profile, options, pipeTransport);
    // Blood Browser's own `about:blank` does not count; only a page the caller asked for does.
    startupPage = browser.engine === 'chromium' ? !flags.includes('--no-startup-window') : opensPage(options.args);
    child = spawn(browser.executablePath, lifecyclePipe ? ['--remote-debugging-pipe', ...flags] : flags, {
      env: browserEnvironment({
        ...options.env,
        ...(process.platform === 'linux' && parent && !persistentProfile ? { [trackedProfileEnv]: profile } : {}),
      }),
      stdio: ['ignore', 'ignore', 'pipe', ...(lifecyclePipe || pipeTransport ? ['pipe', 'pipe'] : [])],
      detached: !windows,
      windowsHide: true,
    });
  } catch (error) {
    await cleanupProfile();
    throw error;
  }
  let spawnError;
  let gracefulShutdown = false;
  const destroyStreams = () => {
    for (const stream of child.stdio) stream?.destroy();
  };
  const exited = new Promise(resolve => {
    function finish() {
      if (!gracefulShutdown) destroyStreams();
      resolve();
    }
    child.once('exit', finish);
    child.on('error', error => {
      spawnError = error;
      if (!child.pid) finish();
    });
  });
  let stderr = '';
  let advertised;
  let announce;
  const announced = new Promise((resolve) => { announce = resolve; });
  const pipes = child.stdio.slice(3);
  for (const stream of pipes) {
    stream.on('error', () => {});
    if (!pipeTransport) stream.resume();
  }
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    if (advertised) return;
    stderr = (stderr + chunk).slice(-4096);
    const match = /DevTools listening on ws:\/\/(?:127\.0\.0\.1|localhost):(\d+)(\/devtools\/browser\/[\w-]+)\s/.exec(stderr);
    if (match) advertised = localEndpoint(match[1], match[2]);
    if (advertised) announce();
  });
  let cleanup;
  function close(graceful = false) {
    return cleanup ??= (async () => {
      gracefulShutdown = graceful;
      try {
        if (graceful) {
          const deadline = performance.now() + 4000;
          if (await exitsWithin(exited, 4000)
            && (windows || !child.pid || await groupExitsWithin(child.pid, Math.max(0, deadline - performance.now())))) return;
        }
        if (pipeTransport) for (const stream of pipes) stream.destroy();
        if (child.pid && !windows) {
          // Temporary profiles need to be cleaned before an interrupted test worker is reaped.
          let grace = process.platform === 'linux' && !persistentProfile ? 750 : 4000;
          // Google Chrome's Linux wrapper keeps `cat` helpers in the group, and it stalls on exit if they die first.
          if (process.platform === 'linux') {
            const started = performance.now();
            signalProcess(child, 'SIGTERM');
            await exitsWithin(exited, grace);
            grace = Math.max(0, grace - (performance.now() - started));
          }
          const termError = signalProcess(child, 'SIGTERM', true);
          if (!await groupExitsWithin(child.pid, grace)) {
            const killError = signalProcess(child, 'SIGKILL', true);
            if (!await groupExitsWithin(child.pid, 4000)) {
              throw killError ?? termError ?? new Error('Browser process group did not exit');
            }
          }
        } else {
          signalProcess(child, 'SIGTERM');
          if (!await exitsWithin(exited, 4000)) signalProcess(child, 'SIGKILL');
        }
        if (!await exitsWithin(exited, 4000)) throw new Error('Browser did not exit');
      } finally {
        if (gracefulShutdown) destroyStreams();
        await cleanupProfile();
      }
    })();
  }
  const deadline = timeout ? performance.now() + timeout : Infinity;
  try {
    if (pipeTransport) {
      await once(child, 'spawn');
      signal?.throwIfAborted();
      const [pipeIn, pipeOut] = pipes;
      return { child, pid: child.pid, pipeIn, pipeOut, close, startupPage, persistentProfile, engine: browser.engine };
    }
    while (performance.now() < deadline) {
      signal?.throwIfAborted();
      if (spawnError) throw spawnError;
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error('Browser exited before its DevTools endpoint was ready');
      }
      const activePort = await readPort();
      const [port, path = ''] = activePort.trim().split(/\r?\n/);
      const endpoint = (activePort !== previousPort ? localEndpoint(port, path) : undefined) ?? advertised;
      if (endpoint) return { endpoint, child, pid: child.pid, close, startupPage, persistentProfile, engine: browser.engine };
      const poll = new AbortController();
      await Promise.race([
        announced,
        delay(Math.max(0, Math.min(50, deadline - performance.now())), undefined, { signal: poll.signal }),
      ]);
      poll.abort();
    }
    throw new Error('Timed out waiting for the browser DevTools endpoint');
  } catch (error) {
    await close();
    throw error;
  }
}
