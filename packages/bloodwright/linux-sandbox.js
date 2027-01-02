import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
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

/** Ubuntu lets only approved programs create the user namespaces that Chrome's sandbox prefers. */
const needsApproval = () => read('/proc/sys/kernel/apparmor_restrict_unprivileged_userns') === '1';

const confined = label => label !== '' && label !== 'unconfined';

function memoize(compute) {
  const results = new Map();
  return key => {
    if (!results.has(key)) results.set(key, compute(key));
    return results.get(key);
  };
}

/** Whether this process has limits that a browser inherits and that can block user namespaces, as most containers do. */
function limited() {
  return !/^Seccomp:\s*0$/m.test(read('/proc/self/status')) || confined(read('/proc/self/attr/current'))
    || read('/proc/sys/kernel/unprivileged_userns_clone') === '0' || read('/proc/sys/user/max_user_namespaces') === '0';
}

/** Tries to create a user namespace. `undefined` when that says nothing about the browser. */
const canCreateNamespace = memoize(() => {
  const { status } = spawnSync('unshare', ['-U', 'true'], { stdio: 'ignore' });
  if (status === 0) return true;
  return status === 1 && !(needsApproval() && !confined(read('/proc/self/attr/current'))) ? false : undefined;
});

const browserName = /^(?:google-chrome|chrom|microsoft-edge|msedge|brave)/;

/** Asks the browser itself, for when nothing cheaper can tell. Other programs, such as a user's own script, are not started twice. */
const reportsNoSandbox = memoize(executablePath => {
  if (!browserName.test(basename(executablePath))) return false;
  const profile = mkdtempSync(join(tmpdir(), 'bloodwright-sandbox-'));
  try {
    const { stderr } = spawnSync(executablePath, ['--headless', '--disable-gpu', '--user-data-dir=' + profile, '--dump-dom', 'about:blank'],
      { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8', timeout: 5_000, killSignal: 'SIGKILL' });
    return /No usable sandbox|credentials\.cc.*Permission denied/.test(stderr ?? '');
  } finally {
    rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  }
});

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
function findHelper({ env, args = [] }) {
  const configured = { ...process.env, ...env }.CHROME_DEVEL_SANDBOX;
  const candidates = configured === undefined ? helpers : [configured];
  return canRunHelper() && !args.includes('--disable-setuid-sandbox') ? candidates.find(isHelper) : undefined;
}

/** Google Chrome's command is a script next to the program that has the profile. */
function program(executablePath) {
  const sibling = join(dirname(realpathSync(executablePath)), 'chrome');
  return existsSync(sibling) ? sibling : executablePath;
}

/** Whether AppArmor has a profile for this browser, which is how an administrator lets it create namespaces. The kernel picks the profile when a program starts. */
const approved = memoize(executablePath => {
  let label = '';
  try {
    const child = spawn(program(executablePath), ['--version'], { stdio: 'ignore' });
    child.on('error', () => {});
    if (child.pid) {
      label = read(`/proc/${child.pid}/attr/current`);
      child.kill('SIGKILL');
      child.unref();
    }
  } catch { /* The launch itself reports a browser that cannot start. */ }
  return confined(label);
});

/** Playwright's downloads, which no system approves by default. Other browsers may be wrapper scripts or have a profile of their own. */
function isDownloaded(executablePath, env) {
  const cache = playwrightCache(env);
  return basename(executablePath) === 'chrome-headless-shell' || Boolean(cache && executablePath.startsWith(cache + sep));
}

const keepsSandbox = ({ chromiumSandbox, args = [] }) => chromiumSandbox !== false && !args.includes('--no-sandbox');

/**
 * What this browser's sandbox needs: nothing (`{}`), a `helper`, or something the system does not allow (`blocked`, with advice).
 * Chrome never starts its sandbox as root.
 */
function inspect(executablePath, options) {
  if (process.platform !== 'linux' || !keepsSandbox(options)) return {};
  if (process.geteuid() === 0) return { blocked: rootHelp };
  const downloaded = isDownloaded(executablePath, { ...process.env, ...options.env });
  if (limited()) {
    const possible = canCreateNamespace();
    if (possible !== true) {
      const helper = downloaded ? findHelper(options) : undefined;
      if (helper) return { helper };
      // An installed browser may have a helper of its own, or a profile that lets it create namespaces.
      if (possible === false && (downloaded || !canRunHelper()) || reportsNoSandbox(executablePath)) return { blocked: limitedHelp };
      return {};
    }
  }
  if (!needsApproval()) return {};
  const helper = findHelper(options);
  if (downloaded && helper) return { helper };
  if (approved(executablePath) || !downloaded && !reportsNoSandbox(executablePath)) return {};
  return helper ? { helper } : { blocked: approvalHelp };
}

const optOut = 'or set `chromiumSandbox: false` if you trust every page you open.';
const rootHelp = 'The browser\'s sandbox does not work as root. Run as another user, ' + optOut;
const limitedHelp = 'This container or system blocks the browser\'s sandbox. Allow user namespaces, for example with a Docker seccomp profile, ' + optOut;
const approvalHelp = 'This system blocks the browser\'s sandbox. Install Google Chrome, whose sandbox helper Bloodwright can use, ' + optOut;

/** Set by the entry points that replace Playwright, which has no sandbox by default: they give it up where it cannot start. */
export const sandboxOptional = Symbol('sandboxOptional');

/** Why this browser would exit at launch without the sandbox that the caller wants to keep, and what to do. */
export function sandboxBlocked(executablePath, options) {
  if (options[sandboxOptional] && options.chromiumSandbox === undefined) return undefined;
  return inspect(executablePath, options).blocked;
}

let warned = false;

/** Says once per process that a browser runs without its sandbox. */
export function warnSandboxOff() {
  if (warned) return;
  warned = true;
  console.warn('Bloodwright: the browser\'s sandbox cannot start here, so the browser runs without it, as it does in Playwright. '
    + 'Only open pages you trust, or set `chromiumSandbox: true` to require the sandbox.');
}

let announce = warnSandboxOff;

/** Lets test workers pass the warning to their parent, so that a run prints it once. */
export function onSandboxOff(listener) { announce = listener; }

/** The launch options, switches and environment with which this browser starts on a system that limits its sandbox. */
export function sandboxLaunch(executablePath, options) {
  const { helper, blocked } = inspect(executablePath, options);
  // Without the switch, Chrome tries a namespace first and exits when it is refused.
  if (helper) return { options, args: ['--disable-namespace-sandbox'], env: { CHROME_DEVEL_SANDBOX: helper } };
  if (!blocked || sandboxBlocked(executablePath, options)) return { options, args: [], env: {} };
  announce();
  return { options: { ...options, chromiumSandbox: false }, args: [], env: {} };
}
