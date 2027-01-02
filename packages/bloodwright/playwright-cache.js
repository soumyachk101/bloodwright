import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { accessSync, constants, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const pinnedPlaywright = 'playwright-core@1.66.1';

function resolvePackage(name) {
  try {
    return dirname(require.resolve(name + '/package.json'));
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
  }
}

/** The directory where Playwright keeps downloaded browsers. */
export function playwrightCache(env = process.env) {
  const configured = env.PLAYWRIGHT_BROWSERS_PATH;
  if (configured === '0') {
    const core = resolvePackage('playwright-core');
    return core && join(core, '.local-browsers');
  }
  if (configured) return resolve(env.INIT_CWD || process.cwd(), configured);
  const home = env.HOME || homedir();
  const base = process.platform === 'darwin' ? join(home, 'Library', 'Caches')
    : process.platform === 'win32' ? env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
      : env.XDG_CACHE_HOME || join(home, '.cache');
  return join(base, 'ms-playwright');
}

const shellPlatform = {
  linux: process.arch === 'arm64' ? 'linux-arm64' : 'linux64',
  darwin: process.arch === 'arm64' ? 'mac-arm64' : 'mac-x64',
  win32: 'win64',
}[process.platform];

/** The newest `chrome-headless-shell` in Playwright's browser cache. */
export function findHeadlessShell(env = process.env) {
  const cache = playwrightCache(env);
  if (!cache || !shellPlatform) return;
  let entries;
  try {
    entries = readdirSync(cache);
  } catch {
    return;
  }
  const revision = name => Number(name.slice(name.lastIndexOf('-') + 1));
  const installs = entries.filter(name => /^chromium_headless_shell-\d+$/.test(name)).sort((a, b) => revision(b) - revision(a));
  const binary = join('chrome-headless-shell-' + shellPlatform, process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell');
  return installs.map(name => join(cache, name)).filter(directory => {
    try {
      // Playwright writes the marker last, so an interrupted download has none.
      accessSync(join(directory, 'INSTALLATION_COMPLETE'));
      accessSync(join(directory, binary), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }).map(directory => join(directory, binary))[0];
}

/** Downloads `chrome-headless-shell` with the installed Playwright, or a pinned one when there is none. */
export async function installHeadlessShell() {
  const playwright = resolvePackage('playwright') ?? resolvePackage('playwright-core');
  if (!playwright && process.env.PLAYWRIGHT_BROWSERS_PATH === '0') {
    throw new Error('PLAYWRIGHT_BROWSERS_PATH=0 needs Playwright installed in this project');
  }
  const install = ['install', 'chromium-headless-shell'];
  const child = playwright ? spawn(process.execPath, [join(playwright, 'cli.js'), ...install], { stdio: 'inherit' })
    : spawn('npx', ['--yes', pinnedPlaywright, ...install], { stdio: 'inherit', shell: process.platform === 'win32' });
  const [code] = await once(child, 'exit');
  if (code !== 0) throw new Error('Could not install chrome-headless-shell');
  const path = findHeadlessShell();
  if (!path) throw new Error('chrome-headless-shell was not found after the install');
  return path;
}
