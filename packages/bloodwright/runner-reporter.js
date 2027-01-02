import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import { dirname, relative, resolve } from 'node:path';
import { codeFrame } from './reporters/code-frame.js';
import { parseErrorStack, supportedColors } from './reporters/utils.js';
import { missingReporters } from './runner-options.js';
import { Suite } from './runner-suite.js';
import { serializeError } from './runner-test-info.js';

const errorText = ({ stack, message, value }) => stack || message || value;

/** The name that Bloodwright prints for a test: its project, file and titles. */
export function testName(test) {
  const [, project, , ...titles] = test.titlePath();
  return (project ? '[' + project + '] ' : '') + [relative(process.cwd(), test.entry.file), ...titles].join(' › ');
}

const reporting = new AsyncLocalStorage();
/** Whether the running code is a reporter, whose output is not the output of a test. */
export const isReporting = () => reporting.getStore() === true;

const printsToStdio = reporter => reporting.run(true, () => reporter.printsToStdio?.() ?? true);

const isV2 = reporter => reporter.version?.() === 'v2';

/** Calls every configured reporter. An error in one fails the run but does not stop the others. */
class Reporters {
  #config;
  #reporters;
  #summary;
  #waiting = [];
  #hasErrors = false;
  #isConfigured = false;
  #startTime = new Date();
  #start = performance.now();

  constructor(config, reporters, summary) {
    this.#config = config;
    this.#reporters = reporters;
    this.#summary = summary;
  }

  hasErrors() { return this.#hasErrors; }

  #call(method, args, redispatches = true) {
    for (const reporter of this.#reporters) this.#callOne(reporter, method, args, redispatches);
  }
  #callOne(reporter, method, args, redispatches = true) {
    try { reporting.run(true, () => reporter[method]?.(...args)); }
    catch (error) { this.#fail(error, redispatches); }
  }
  async #wait(method, args, handle) {
    for (const reporter of this.#reporters) {
      try {
        const result = await reporting.run(true, () => reporter[method]?.(...args));
        handle?.(result);
      } catch (error) { this.#fail(error); }
    }
  }
  #fail(error, redispatches = true) {
    this.#hasErrors = true;
    if (redispatches) this.onError(serializeError(error));
  }
  /** Holds events back until reporters know the tests. */
  #later(method, args) {
    if (this.#waiting) this.#waiting.push([method, args]);
    else this.#call(method, args, method !== 'onError');
  }

  async preprocess(params) {
    for (const reporter of this.#reporters) await reporting.run(true, () => reporter.preprocess?.(params));
  }
  onConfigure(config) {
    if (this.#isConfigured) return;
    this.#isConfigured = true;
    for (const reporter of this.#reporters.filter(isV2)) this.#callOne(reporter, 'onConfigure', [config]);
  }
  onBegin(config, suite) {
    this.#summary?.onBegin(config, suite);
    this.onConfigure(config);
    for (const reporter of this.#reporters) this.#callOne(reporter, 'onBegin', isV2(reporter) ? [suite] : [config, suite]);
    const waiting = this.#waiting;
    this.#waiting = undefined;
    for (const [method, args] of waiting) this.#later(method, args);
  }
  onTestBegin(...args) { this.#call('onTestBegin', args); }
  onTestEnd(test, result) {
    if (this.#reporters.length) for (const error of result.errors) addSnippet(this.#config, error, test.location.file);
    this.#call('onTestEnd', [test, result]);
  }
  onStepBegin(...args) { this.#call('onStepBegin', args); }
  onStepEnd(test, result, step) {
    if (step.error) addSnippet(this.#config, step.error, test.location.file);
    this.#call('onStepEnd', [test, result, step]);
  }
  onStdOut(...args) { this.#later('onStdOut', args); }
  onStdErr(...args) { this.#later('onStdErr', args); }
  onError(...args) {
    if (this.#reporters.length) addSnippet(this.#config, args[0]);
    this.#summary?.onError(...args);
    this.#later('onError', args);
  }
  onReportConfigure(...args) { this.#call('onReportConfigure', args); }
  onReportEnd(...args) { this.#call('onReportEnd', args); }
  printsToStdio() { return this.#reporters.some(printsToStdio); }
  async onEnd({ status, startTime = this.#startTime, duration = performance.now() - this.#start }) {
    if (this.#waiting) this.onBegin(this.#config, new Suite('', 'root'));
    const result = { status, startTime, duration };
    await this.#wait('onEnd', [result], changed => { if (changed?.status) result.status = changed.status; });
    if (this.#hasErrors && result.status === 'passed') result.status = 'failed';
    return this.#summary?.onEnd(result);
  }
  onExit() { return this.#wait('onExit', []); }
}

/** Takes the events of recorded runs, whose errors already have their snippets. */
class MergeReporters extends Reporters {
  #recorded;
  onConfigure(config) {
    this.#recorded = config;
    super.onConfigure(config);
  }
  onBegin(suite) { super.onBegin(this.#recorded, suite); }
}

const builtIn = {
  blob: () => import('./reporters/blob.js').then(module => module.BlobReporter),
  dot: () => import('./reporters/dot.js').then(module => module.DotReporter),
  failures: () => import('./reporters/failures.js').then(module => module.FailuresReporter),
  github: () => import('./reporters/github.js').then(module => module.GitHubReporter),
  html: () => import('./reporters/html.js').then(module => module.HtmlReporter),
  json: () => import('./reporters/json.js').then(module => module.JSONReporter),
  junit: () => import('./reporters/junit.js').then(module => module.JUnitReporter),
  line: () => import('./reporters/line.js').then(module => module.LineReporter),
  list: () => import('./reporters/list.js').then(module => module.ListReporter),
  null: () => import('./reporters/null.js').then(module => module.EmptyReporter),
  perfetto: () => import('./reporters/perfetto.js').then(module => module.PerfettoReporter),
};
const loadListMode = () => import('./reporters/list-mode.js').then(module => module.ListModeReporter);
const terminal = ['dot', 'failures', 'line', 'list'];
/** Bloodwright's own reporter: failures, and one line with the number of tests that passed, failed and were skipped. */
const summaryReporter = 'summary';
/** The names that are not paths of custom reporters. */
export const reporterNames = [...Object.keys(builtIn), summaryReporter, ...missingReporters];

function extraReporter() {
  const name = process.env.PW_TEST_REPORTER;
  return name ? [[reporterNames.includes(name) ? name : resolve(name)]] : [];
}

const sha1 = data => createHash('sha1').update(data).digest('hex');
const hashFile = async path => path && sha1(await readFile(path));

/** Tells the blob reports of runs that select different tests apart, as in Playwright. */
async function hashCommand({ project, paths, grep, grepInvert, onlyChanged, testList, testListInvert } = {}, tags = []) {
  const command = Object.entries({
    locations: paths?.length ? paths : undefined, grep, grepInvert, onlyChanged, tags: tags.join(' '),
    testList: await hashFile(testList), testListInvert: await hashFile(testListInvert),
  }).filter(([, value]) => value);
  return [project ?? [], command.length ? sha1(JSON.stringify(Object.fromEntries(command))).slice(0, 7) : []].flat().join('-');
}

function createFactory({ configDir, mode, load, commandHash }) {
  const isList = mode === 'list';
  return async (name, options = {}) => {
    const loadBuiltIn = Object.hasOwn(builtIn, name) ? isList && terminal.includes(name) ? loadListMode : builtIn[name] : undefined;
    const Reporter = await (loadBuiltIn?.() ?? load(name));
    return reporting.run(true, () => new Reporter({ configDir, _mode: mode, _commandHash: commandHash, ...options, ...isList && { onlyFailures: false } }));
  };
}

/** The reporters that `merge-reports` replays blob reports to. */
export async function createMergeReporters(configDir, names, load) {
  const add = createFactory({ configDir, mode: 'merge', load });
  const reporters = [];
  for (const [name, options] of [...names, ...extraReporter()]) {
    if ([summaryReporter, ...missingReporters].includes(name)) throw new Error('bloodwright cannot merge reports with the "' + name + '" reporter');
    reporters.push(await add(name, options));
  }
  return new MergeReporters(undefined, reporters);
}

/**
 * The reporters that the config, the command line or PW_TEST_REPORTER asks for. With `durations`, the summary replaces the
 * terminal reporters. `isReported` tells whether any needs events.
 */
export async function createReporters({ config, projects, configDir }, { durations, list, load, selection }) {
  const names = [...config.reporter, ...extraReporter()];
  const usesSummary = durations || names.some(([name]) => name === summaryReporter);
  for (const { id, project } of projects) project.__projectId = id;
  const reporters = [];
  const add = createFactory({ configDir, mode: list ? 'list' : 'test', load, commandHash: await hashCommand(selection, config.tags) });
  for (const [name, options] of names) {
    if (name !== summaryReporter && !missingReporters.includes(name) && !(usesSummary && terminal.includes(name))) reporters.push(await add(name, options));
  }
  const isPrinting = reporters.some(printsToStdio);
  if (!usesSummary && !isPrinting) reporters.unshift(await add(process.env.CI ? 'dot' : 'line'));
  return { reporter: new Reporters(config, reporters, createSummary({ durations, isSilent: !usesSummary })), isReported: reporters.length > 0 };
}

/** Adds where `error` was thrown and the code around it, as Playwright does. */
function addSnippet(config, error, file) {
  if (!config) return;
  if (error.stack && !error.location) error.location = parseErrorStack(error.stack).location;
  const { location } = error;
  if (!location || error.snippet) return;
  try {
    const frame = codeFrame(readFileSync(location.file, 'utf8'), location, { colors: supportedColors });
    const isElsewhere = !file || realpathSync(file) !== location.file;
    error.snippet = (isElsewhere ? supportedColors.gray('   at ') + relative(config.rootDir, location.file) + ':' + location.line + '\n\n' : '') + frame;
  } catch {} // The file may be gone, or exist only in a source map.
}

/** Failures, and how many tests passed, failed and were skipped. */
function createSummary({ durations, isSilent }) {
  let suite;
  const console = isSilent ? { log() {}, error() {} } : globalThis.console;
  return {
    onBegin(_config, root) { suite = root; },
    onError(error) { console.error(errorText(error)); },
    onEnd({ status }) {
      const counts = { passed: 0, failed: 0, skipped: 0 };
      for (const test of suite?.allTests() ?? []) {
        const outcome = { skipped: 'skipped', unexpected: 'failed' }[test.outcome()] ?? 'passed';
        counts[outcome]++;
        const duration = test.results.reduce((sum, result) => sum + result.duration, 0);
        const line = { passed: 'PASS ', failed: 'FAIL ', skipped: 'SKIP ' }[outcome] + testName(test) + (durations ? ' (' + duration + ' ms)' : '');
        if (outcome === 'failed') {
          const { errors, status } = test.results.findLast(result => result.errors.length) ?? test.results.at(-1);
          console.error([line, ...errors.length ? errors.map(errorText) : [
            'Expected to ' + (test.expectedStatus === 'failed' ? 'fail' : 'be skipped') + ', but ' + status + '.']].join('\n'));
        } else if (durations) console.log(line);
      }
      if (suite) console.log(counts.passed + ' passed, ' + counts.failed + ' failed, ' + counts.skipped + ' skipped');
      return { ...counts, status };
    },
  };
}

/** The ids of the tests that failed or did not run last time, or undefined without a last run. */
export async function readLastFailed(path) {
  try { return new Set(JSON.parse(await readFile(path, 'utf8')).failedTests); }
  catch { return undefined; }
}

const didNotRun = test => test.outcome() === 'skipped' && !test.results.some(({ status }) => status === 'interrupted')
  && (!test.results.length || test.expectedStatus !== 'skipped');

export async function writeLastRun(path, status, tests) {
  const failedTests = tests.filter(test => !test.ok() || didNotRun(test)).map(({ id }) => id);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ status, failedTests }, undefined, 2));
}
