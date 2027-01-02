import { spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { basename, sep } from 'node:path';
import { playwrightCache } from './playwright-cache.js';

const helpers = [
  '/opt/google/chrome/chrome-sandbox', '/opt/microsoft/msedge/msedge-sandbox',
  '/opt/brave.com/brave/chrome-sandbox', '/usr/lib/chromium/chrome-sandbox',
];
// CAP_SETGID, CAP_SETUID, CAP_SYS_CHROOT and CAP_SYS_ADMIN, which containers often take away even from setuid programs.
const helperCapabilities = [6n, 7n, 18n, 21n].reduce((mask, bit) => mask | 1n << bit, 0n);

function read(path) {
  try { return readFileSync(path, 'utf8').trim(); } catch { return ''; }
}

/** Ubuntu and some hardened kernels let only approved programs create the user namespaces that Chrome's sandbox prefers. */
function restricted() {
  return process.platform === 'linux' && (read('/proc/sys/kernel/apparmor_restrict_unprivileged_userns') === '1'
    || read('/proc/sys/kernel/unprivileged_userns_clone') === '0' || read('/proc/sys/user/max_user_namespaces') === '0');
}

export function canRunHelper(status = read('/proc/self/status')) {
  const bounding = /^CapBnd:\s*([0-9a-f]+)$/mi.exec(status)?.[1];
  return /^NoNewPrivs:\s*0$/m.test(status) && bounding !== undefined
    && (BigInt('0x' + bounding) & helperCapabilities) === helperCapabilities;
}

/** A root-owned setuid program that nobody else can change, as Chrome requires. */
function isHelper(path) {
  try {
    const { mode, uid } = statSync(path);
    return uid === 0 && (mode & 0o4001) === 0o4001 && (mode & 0o022) === 0;
  } catch {
    return false;
  }
}

/** An installed browser's setuid sandbox helper. Any Chromium build can use it: `CHROME_DEVEL_SANDBOX` is Chromium's own setting for that. */
function findHelper(env) {
  const configured = env.CHROME_DEVEL_SANDBOX;
  const candidates = configured === undefined ? helpers : [configured];
  return canRunHelper() ? candidates.find(isHelper) : undefined;
}

function sandboxed({ chromiumSandbox, args = [] }) {
  return chromiumSandbox !== false && !args.some(arg => arg === '--no-sandbox' || arg === '--disable-setuid-sandbox');
}

const approvals = new Map();

/** Whether AppArmor has a profile for this browser, which is how an administrator lets it create namespaces. The kernel picks the profile when a program starts. */
function approved(executablePath) {
  if (!approvals.has(executablePath)) {
    let label = '';
    try {
      const child = spawn(executablePath, ['--version'], { stdio: 'ignore' });
      child.on('error', () => {});
      if (child.pid) {
        label = read(`/proc/${child.pid}/attr/current`);
        child.kill('SIGKILL');
        child.unref();
      }
    } catch { /* The launch itself reports a browser that cannot start. */ }
    approvals.set(executablePath, label !== '' && label !== 'unconfined');
  }
  return approvals.get(executablePath);
}

/** Playwright's downloads, which no system approves by default. Other browsers may be wrapper scripts or have a profile of their own. */
function isDownloaded(executablePath, env) {
  const cache = playwrightCache(env);
  return basename(executablePath) === 'chrome-headless-shell' || Boolean(cache && executablePath.startsWith(cache + sep));
}

/** How a downloaded browser can start its sandbox: `undefined` when it needs nothing, a helper's path, or `false` when it cannot. */
function sandboxHelper(executablePath, options) {
  const env = { ...process.env, ...options.env };
  if (!sandboxed(options) || !restricted() || !isDownloaded(executablePath, env)) return undefined;
  return findHelper(env) ?? (approved(executablePath) ? undefined : false);
}

/** Set by the entry points that replace Playwright, which has no sandbox by default: they give it up where it cannot start. */
export const sandboxOptional = Symbol('sandboxOptional');

/** Whether this browser would exit at launch because it cannot start its sandbox, which the caller wants to keep. */
export function sandboxBlocked(executablePath, options) {
  return sandboxHelper(executablePath, options) === false && !(options[sandboxOptional] && options.chromiumSandbox === undefined);
}

let warned = false;

/** Says once per process that a browser runs without its sandbox. */
export function warnSandboxOff() {
  if (warned) return;
  warned = true;
  console.warn('Bloodwright: this system blocks the browser\'s sandbox, so the browser runs without it, as it does in Playwright. '
    + 'Only open pages you trust, or set `chromiumSandbox: true` to require the sandbox.');
}

let announce = warnSandboxOff;

/** Lets test workers pass the warning to their parent, so that a run prints it once. */
export function onSandboxOff(listener) { announce = listener; }

/** The launch options, switches and environment with which this browser starts on a system that blocks user namespaces. */
export function sandboxLaunch(executablePath, options) {
  const helper = sandboxHelper(executablePath, options);
  // Without the switch, Chrome tries a namespace first and exits when it is refused.
  if (helper) return { options, args: ['--disable-namespace-sandbox'], env: { CHROME_DEVEL_SANDBOX: helper } };
  if (helper === undefined || sandboxBlocked(executablePath, options)) return { options, args: [], env: {} };
  announce();
  return { options: { ...options, chromiumSandbox: false }, args: [], env: {} };
}

export const sandboxHelp = 'This system blocks the browser\'s sandbox. Install Google Chrome, whose sandbox helper Bloodwright can use, '
  + 'or set `chromiumSandbox: false` if you trust every page you open.';
