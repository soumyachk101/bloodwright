import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { resolveReporter } from './runner-config.js';

const traceModes = ['on', 'off', 'on-first-retry', 'on-all-retries', 'retain-on-failure', 'retain-on-first-failure', 'retain-on-failure-and-retries'];
/** Flags by name. `value` is 'required', 'optional' (with the `preset` used without one) or 'list'; without it the flag is a switch. */
const flags = {
  'add-reporter': { value: 'required' }, reporter: { value: 'required' }, browser: { value: 'required' }, config: { value: 'required', short: 'c' }, durations: {}, 'executable-path': { value: 'required' },
  'fail-on-flaky-tests': {}, 'forbid-only': {}, 'fully-parallel': {}, 'global-timeout': { value: 'required' }, grep: { value: 'required', short: 'g' },
  'grep-invert': { value: 'required', short: 'G' }, headed: {}, headless: {}, help: { short: 'h' }, 'ignore-snapshots': {}, json: {}, 'last-failed': {},
  'last-failed-file': { value: 'required' }, list: {}, 'max-failures': { value: 'required' }, 'no-deps': {}, 'no-sandbox': {},
  output: { value: 'required' }, 'only-changed': { value: 'optional', preset: 'HEAD' }, 'pass-with-no-tests': {}, project: { value: 'list' }, quiet: {},
  'repeat-each': { value: 'required' }, retries: { value: 'required' }, shard: { value: 'required' },
  'share-browser': {}, 'no-share-browser': {}, shuffle: { value: 'optional', preset: '' }, 'test-list': { value: 'required' }, 'test-list-invert': { value: 'required' },
  timeout: { value: 'required' }, trace: { value: 'required', choices: traceModes }, tsconfig: { value: 'required' },
  'update-snapshots': { value: 'optional', preset: 'all', short: 'u', choices: ['all', 'changed', 'missing', 'none', 'default'] },
  'update-source-method': { value: 'required', choices: ['overwrite', '3way', 'patch'] }, workers: { value: 'required', short: 'j' }, x: { short: 'x' },
};
const byShort = Object.fromEntries(Object.entries(flags).filter(([, { short }]) => short).map(([name, { short }]) => [short, name]));

/** Reads arguments the way Playwright does: `--flag value`, `--flag=value`, `-f value` and `-fvalue`. */
function parse(args) {
  const values = {}, paths = [];
  const queue = [...args];
  const isValue = text => text !== undefined && (text === '-' || !text.startsWith('-'));
  while (queue.length) {
    const arg = queue.shift();
    if (arg === '--') { paths.push(...queue.splice(0)); break; }
    if (isValue(arg)) { paths.push(arg); continue; }
    const match = arg.startsWith('--') ? /^--([^=]+)(?:=([^]*))?$/.exec(arg) : [arg, byShort[arg[1]], arg.slice(2) || undefined];
    const [, name, inline] = match ?? [];
    const flag = Object.hasOwn(flags, name ?? '') ? flags[name] : undefined;
    if (!flag) throw new Error("Unknown option '" + arg + "' for test");
    if (!flag.value) {
      if (inline !== undefined) {
        if (arg.startsWith('--')) throw new Error('--' + name + ' does not take a value');
        queue.unshift('-' + inline);
      }
      values[name] = true;
    } else if (flag.value === 'list') {
      const list = values[name] ??= [];
      if (inline !== undefined) list.push(inline);
      else if (!queue.length) throw new Error('--' + name + ' needs a value');
      else do list.push(queue.shift()); while (isValue(queue[0]));
    } else {
      const value = inline ?? (flag.value === 'required' || isValue(queue[0]) ? queue.shift() : flag.preset);
      if (value === undefined) throw new Error('--' + name + ' needs a value');
      if (flag.choices && !flag.choices.includes(value)) throw new Error('--' + name + ' must be one of ' + flag.choices.join(', '));
      values[name] = value;
    }
  }
  return { values, paths };
}

function number(values, name) {
  const value = values[name];
  if (value === undefined) return;
  const result = Number(value);
  if (!value.trim() || !Number.isFinite(result) || result < 0) throw new Error('--' + name + ' must be a non-negative number');
  return result;
}

function shard(value) {
  if (!value) return;
  const [current, total, ...rest] = value.split('/').map(part => parseInt(part, 10));
  if (total === undefined || rest.length) throw new Error('--shard "' + value + '", expected format is "current/all", 1-based, for example "3/5".');
  if (!(total >= 1)) throw new Error('--shard "' + value + '" total must be a positive number');
  if (!(current >= 1 && current <= total)) throw new Error('--shard "' + value + '" current must be a positive number, not greater than shard total');
  return { current, total };
}

function shardWeights() {
  const value = process.env.PWTEST_SHARD_WEIGHTS;
  if (!value) return;
  return value.split(':').map(text => {
    const weight = parseInt(text, 10);
    if (!(weight >= 0)) throw new Error('PWTEST_SHARD_WEIGHTS="' + value + '" weights must be non-negative numbers');
    return weight;
  });
}

function browserProjects(value) {
  if (!value) return;
  const names = ['chromium', 'firefox', 'webkit'];
  const browser = value.toLowerCase();
  if (browser !== 'all' && !names.includes(browser)) {
    throw new Error('Unsupported browser "' + value + '", must be one of "all", "chromium", "firefox" or "webkit"');
  }
  return (browser === 'all' ? names : [browser]).map(browserName => ({ name: browserName, use: { browserName } }));
}

const reporters = value => value ? value.split(',').map(id => [resolveReporter(id, process.cwd())]) : undefined;

/** Runs `merge-reports` or `show-report`, and returns the exit code. */
export async function reportCommand(command, args) {
  const isMerge = command === 'merge-reports';
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: isMerge
    ? { config: { type: 'string', short: 'c' }, reporter: { type: 'string' }, help: { type: 'boolean', short: 'h' } }
    : { host: { type: 'string', default: 'localhost' }, port: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help) {
    console.log('Usage: bloodwright ' + (isMerge ? 'merge-reports [dir] [-c <config>] [--reporter <names>]' : 'show-report [report] [--host <host>] [--port <port>]'));
    return 0;
  }
  if (positionals.length > 1) throw new Error(command + ' takes at most one argument');
  if (!isMerge) {
    const { showHTMLReport } = await import('./reporters/show-report.js');
    return showHTMLReport(positionals[0], values.host, values.port && Number(values.port));
  }
  const { mergeReports } = await import('./runner.js');
  return await mergeReports(positionals[0], { config: values.config, reporter: reporters(values.reporter) }) === 'failed' ? 1 : 0;
}

/** The paths and runTests() options that the arguments after `bloodwright test` ask for. */
export function testArguments(args) {
  const { values, paths } = parse(args);
  if (values.help) return { help: true };
  if (values.headless && values.headed) throw new Error('Use either --headless or --headed, not both');
  const { workers } = values;
  if (workers !== undefined && !/^\d+%?$/.test(workers)) throw new Error('Workers must be a positive integer or percentage');
  const file = name => values[name] && resolve(values[name]);
  if (values.tsconfig && !existsSync(values.tsconfig)) throw new Error('--tsconfig "' + values.tsconfig + '" does not exist');
  const overrides = {
    reporter: reporters(values.reporter), additionalReporters: reporters(values['add-reporter']), argv: process.argv, failOnFlakyTests: values['fail-on-flaky-tests'], forbidOnly: values['forbid-only'], fullyParallel: values['fully-parallel'],
    globalTimeout: number(values, 'global-timeout'), maxFailures: values.x ? 1 : number(values, 'max-failures'), outputDir: file('output'),
    quiet: values.quiet, repeatEach: number(values, 'repeat-each'), retries: number(values, 'retries'), shard: shard(values.shard),
    shuffle: values.shuffle === '' ? String(Math.floor(Math.random() * 1e9)) : values.shuffle, timeout: number(values, 'timeout'),
    tsconfig: file('tsconfig'), ignoreSnapshots: values['ignore-snapshots'], updateSnapshots: values['update-snapshots'],
    updateSourceMethod: values['update-source-method'], workers: workers === undefined || workers.endsWith('%') ? workers : Number(workers),
    projects: browserProjects(values.browser), use: { trace: values.trace },
  };
  return { paths, options: {
    overrides, config: values.config, project: values.project, grep: values.grep, grepInvert: values['grep-invert'], durations: values.durations,
    executablePath: values['executable-path'], headless: values.headed ? false : values.headless, chromiumSandbox: values['no-sandbox'] ? false : undefined,
    shareBrowser: values['no-share-browser'] ? false : values['share-browser'], list: values.list, noDeps: values['no-deps'], passWithNoTests: values['pass-with-no-tests'],
    lastFailed: values['last-failed'], lastFailedFile: values['last-failed-file'], onlyChanged: values['only-changed'],
    testList: values['test-list'], testListInvert: values['test-list-invert'], shardWeights: shardWeights(),
  } };
}
