import { checkRecordVideo } from './runner-video.js';

// Playwright settings `bloodwright test` does not implement. A setting that could change which tests run or
// whether they pass is an error. One that only changes reports or output files is a warning.
// Each value is the setting's Playwright default, which needs neither.
const isDefault = (value, fallback) => value === undefined || value === fallback
  || Array.isArray(fallback) && Array.isArray(value) && !value.length;

const errors = {
  use: { browserName: 'chromium', defaultBrowserType: 'chromium' },
  launch: {},
  project: {},
  webServer: { ignoreHTTPSErrors: false, wait: undefined },
};
/** Playwright's own reporters that this runner does not have. */
export const missingReporters = ['coverage'];
const warnings = {
  use: {},
  launch: { tracesDir: undefined },
  config: { reporter: undefined, updateSourceMethod: undefined },
  webServer: { gracefulShutdown: undefined, name: undefined, stderr: 'pipe', stdout: 'ignore' },
};

function unsupported(table = {}, settings, prefix) {
  return Object.keys(table).filter(key => !isDefault(settings?.[key], table[key])).map(key => prefix + key);
}

const launchKeys = ['args', 'channel', 'chromiumSandbox', 'env', 'executablePath', 'ignoreDefaultArgs', 'timeout'];

/** The launchOptions and channel of `use` that the browser launcher takes. */
export function launchSettings({ channel, launchOptions = {} } = {}) {
  const picked = Object.fromEntries(launchKeys.filter(key => launchOptions[key] !== undefined).map(key => [key, launchOptions[key]]));
  return channel === undefined ? picked : { ...picked, channel };
}

/** What `launchOptions` changes in every context of that browser. */
export function launchContext({ artifactsDir, downloadsPath = artifactsDir, logger, proxy, slowMo } = {}) {
  return defined({ downloadsPath, logger, proxy, slowMo });
}

export const defined = (options = {}) => Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined));

export const defaultLocale = 'en-US';

/** Playwright Test's environment settings for a shared browser. `use.connectOptions` wins over them. */
function connectFromEnv({ PW_TEST_CONNECT_WS_ENDPOINT: wsEndpoint, PW_TEST_CONNECT_HEADERS: headers, PW_TEST_CONNECT_EXPOSE_NETWORK: exposeNetwork } = process.env) {
  return wsEndpoint ? { connectOptions: defined({ wsEndpoint, headers: headers && JSON.parse(headers), exposeNetwork }) } : {};
}

/** Merges config `use` with each suite's. As in Playwright, undefined in a suite restores the config value. */
export function mergeUse(config = {}, suites = []) {
  const merged = defined(config);
  for (const [key, value] of suites.flatMap(Object.entries)) {
    if (value !== undefined) merged[key] = value;
    else if (config[key] !== undefined) merged[key] = config[key];
    else delete merged[key];
  }
  return { locale: defaultLocale, ...connectFromEnv(), ...merged.contextOptions, ...merged };
}

/** The timeouts of a context that a test creates. Actions and navigation have separate ones, as in Playwright Test. */
export function contextTimeouts({ timeout, actionTimeout, navigationTimeout }) {
  return { timeout: actionTimeout || timeout, navigationTimeout: navigationTimeout || timeout };
}

const choices = {
  colorScheme: ['light', 'dark', 'no-preference'], contrast: ['no-preference', 'more'], forcedColors: ['active', 'none'],
  reducedMotion: ['reduce', 'no-preference'],
};
export function checkChoices(options = {}) {
  for (const [key, allowed] of Object.entries(choices)) {
    const value = options[key];
    if (value !== undefined && value !== null && !allowed.includes(value)) {
      throw new TypeError(key + ' must be ' + allowed.join(', ') + ', or null');
    }
  }
  if (![undefined, 'allow', 'block'].includes(options.serviceWorkers)) throw new TypeError('serviceWorkers must be allow or block');
}

export function checkContextOptions(options) {
  checkRecordVideo(options?.recordVideo);
  checkChoices(options);
}

const warned = new Set();

/** Checks the launchOptions of `test.use()`, and warns for ones that only change output. */
export function checkFileLaunchOptions(launchOptions) {
  if (typeof launchOptions !== 'object' || launchOptions === null || Array.isArray(launchOptions)) {
    throw new TypeError('launchOptions must be an object');
  }
  for (const key of unsupported(warnings.launch, launchOptions, '')) {
    if (!warned.has(key)) console.warn('bloodwright test ignores this test.use() launch option: ' + key);
    warned.add(key);
  }
}

/** Whether `test.use()` can go on without a known option it cannot apply. Undefined when the option is not one of those. */
export function canIgnoreUse(key, value) {
  const table = [errors.use, warnings.use].find(table => Object.hasOwn(table, key));
  if (!table) return;
  if (isDefault(value, table[key])) return true;
  if (table !== warnings.use) return false;
  if (!warned.has(key)) console.warn('bloodwright test ignores this test.use() option: ' + key);
  warned.add(key);
  return true;
}

/** Throws for settings that could change a result, and returns the ones that only change output. */
export function checkSettings(config, projects) {
  const check = table => [...new Set([
    ...unsupported(table.config, { ...config, reporter: [config.reporter ?? []].flat(2).find(name => missingReporters.includes(name)) }, ''),
    ...unsupported(table.expect, config.expect, 'expect.'),
    ...[config.webServer ?? []].flat().flatMap(server => unsupported(table.webServer, server, 'webServer.')),
    ...projects.flatMap(({ use }) => [
      ...unsupported(table.use, use?.browserName === undefined ? use : { ...use, defaultBrowserType: undefined }, 'use.'),
      ...unsupported(table.launch, use?.launchOptions, 'use.launchOptions.'),
    ]),
    ...projects.flatMap(project => [
      ...unsupported(table.project, project, 'project.'),
      ...unsupported(table.expect, project.expect, 'project.expect.'),
    ]),
  ])];
  const failed = check(errors);
  if (failed.length) {
    throw new Error('bloodwright test does not support these config settings: ' + failed.join(', ')
      + '. Remove them, or run the suite with playwright test.');
  }
  return check(warnings);
}
