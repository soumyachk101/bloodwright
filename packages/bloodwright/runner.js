import { AsyncLocalStorage, createHook } from 'node:async_hooks';
import { fork } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { existsSync, statSync } from 'node:fs';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import nodeModule from 'node:module';
import { basename, join, relative, resolve } from 'node:path';
import { setImmediate as settled } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { launchDirect } from './direct.js';
import { shareBrowser, sharedBrowserClient } from './shared-browser.js';
import { browserPath, discoverBrowser, operationTimeout, timeoutSignal } from './launcher.js';
import { onSandboxOff, sandboxOptional, warnSandboxOff } from './linux-sandbox.js';
import { disposable, exposeSource, installBinding } from './runner-bindings.js';
import { devices } from './runner-devices.js';
import { cookieFilter, filterCookies, fromProtocolCookie, toProtocolCookie } from './runner-cookies.js';
import { listenForClients } from './runner-browser-server.js';
import { playwrightServerTransport } from './playwright-server.js';
import { browserBase, connected } from './runner-browser.js';
import { CDPSession } from './runner-cdp-session.js';
import { Credentials } from './runner-credentials.js';
import { Debugger } from './runner-debugger.js';
import { closedMessage, manageListeners, TimeoutError, waitForEvent } from './runner-events.js';
import { Frame } from './runner-handles.js';
import { expect, setExpectScope } from './runner-expect.js';
import { checkHeaders, DownloadStore, initScriptSource, Page, selectors } from './runner-page.js';
import { Routes } from './runner-route.js';
import { ServiceWorkers } from './runner-service-worker.js';
import { logProtocol, observeContext, observePage } from './runner-observe.js';
import { contextProxyParams } from './runner-proxy.js';
import { WebSocketRoutes, webSocketSource } from './runner-websocket.js';
import { APIRequestContext, createRequestContext, request } from './runner-request.js';
import { Tracing } from './runner-tracing.js';
import { testArtifacts } from './runner-artifacts.js';
import { applyStorageState, saveStorageState } from './runner-storage.js';
import { withLocation } from './runner-location.js';
import { asApiStep, withoutApiSteps, reportApiCalls, reportBrowserCalls, reportContextCalls, reportInputs } from './runner-api-steps.js';
import { addGitInfo } from './runner-git-info.js';
import { asStep, runStep, StepLog } from './runner-steps.js';
import { currentTestInfo, Interruption, modifierAnnotation, recorded, serializeError, setCurrentTestInfo, SkipTest, TestInfo, TestTimeout } from './runner-test-info.js';
import { canIgnoreUse, checkChoices, checkContextOptions, checkFileLaunchOptions, checkSettings, contextTimeouts, defined, launchContext, launchSettings, mergeUse } from './runner-options.js';
import { watchTargets } from './runner-targets.js';
import { applyLoaderSettings, assertions, decodeConfig, encodeConfig, loadConfig, resolveConfig, startWebServers, workerConfig } from './runner-config.js';
import { changedFiles } from './runner-git-info.js';
import { configureLoader, filesAffectedBy, filesMatching, provideTestPackage } from './runner-loader.js';
import * as testPackage from './runner.js';
import { Dispatcher } from './runner-dispatcher.js';
import { createFileFinder, filterBrowserProjects, filterProjects, loadTestList, locationFilters, projectClosure, projectPhases, setupsOf } from './runner-projects.js';
import { createMergeReporters, createReporters, isReporting, readLastFailed, writeLastRun } from './runner-reporter.js';
import { createJobs, projectSuite, shardJobs, shuffleJobs, Suite, TestPlan } from './runner-suite.js';

export { ElementHandle, Frame, JSHandle } from './runner-handles.js';
export { FrameLocator, Locator, Page, selectors } from './runner-page.js';
export { expect, mergeExpects } from './runner-expect.js';
export { defineConfig } from './runner-config.js';
export { devices, request };
export const errors = { TimeoutError };

const hookNames = ['beforeEach', 'afterEach', 'beforeAll', 'afterAll'];
const permissionTypes = new Map([
  ['geolocation', 'geolocation'], ['midi', 'midi'], ['midi-sysex', 'midiSysex'], ['notifications', 'notifications'],
  ['camera', 'videoCapture'], ['microphone', 'audioCapture'], ['background-sync', 'backgroundSync'],
  ['ambient-light-sensor', 'sensors'], ['accelerometer', 'sensors'], ['gyroscope', 'sensors'], ['magnetometer', 'sensors'],
  ['clipboard-read', 'clipboardReadWrite'], ['clipboard-write', 'clipboardSanitizedWrite'],
  ['payment-handler', 'paymentHandler'], ['storage-access', 'storageAccess'], ['local-fonts', 'localFonts'],
  ['local-network-access', 'localNetworkAccess'], ['screen-wake-lock', 'wakeLockScreen'],
]);
const runtime = new AsyncLocalStorage();
setExpectScope(() => runtime.getStore());
const timerHook = createHook({
  init(id, type, _trigger, timer) {
    if (type !== 'Timeout') return;
    const scope = runtime.getStore();
    if (!scope) return;
    if (scope.timedOut) timer.unref();
    else scope.timers?.add(timer);
  },
});
const exitProcess = process.exit.bind(process);
let activeTest; // The running test, which gets errors from outside any awaited promise.
let failPhase; // Fails the running test body, hook, or fixture. Set only while one runs.
let current;
let specRoots;
let collected = false;

function callingSpec() {
  const previous = Error.prepareStackTrace;
  try {
    Error.prepareStackTrace = (_, stack) => stack;
    const { stack } = new Error();
    for (const frame of stack) {
      const source = frame.getFileName();
      if (specRoots.has(source)) return specRoots.get(source);
    }
  } finally {
    Error.prepareStackTrace = previous;
  }
}

function activeSuite() {
  if (!current) throw new Error('Register tests and hooks while loading a spec with bloodwright test');
  return current.isRoot ? callingSpec() ?? current : current;
}

function suite(title, location) {
  return { title, location, annotations: [], tags: [], locks: [], configuration: {}, options: {}, fixtureOptions: new Map(), modifiers: [],
    hooks: Object.fromEntries(hookNames.map(name => [name, []])), entries: [] };
}

const isDetails = value => value !== null && typeof value === 'object';

function parseDetails(details = {}, location) {
  const list = key => details[key] === undefined ? [] : [details[key]].flat();
  for (const tag of list('tag')) {
    if (typeof tag !== 'string' || !tag.startsWith('@')) throw new Error("Tag must start with '@'");
  }
  for (const annotation of list('annotation')) {
    if (typeof annotation?.type !== 'string') throw new TypeError('details.annotation.type must be a string');
  }
  for (const lock of list('lock')) if (typeof lock !== 'string') throw new TypeError('details.lock must be a string');
  return {
    tags: list('tag'), locks: list('lock'), annotations: list('annotation').map(annotation => ({ ...annotation, location })),
  };
}

function define(fixtures, { type, only = false }, location, title, details, body) {
  if (typeof details === 'function') [details, body] = [{}, details];
  if (typeof title !== 'string' || typeof body !== 'function') throw new TypeError('Expected a test title and callback');
  const declared = parseDetails(details, location);
  if (type) declared.annotations.push({ type, location });
  activeSuite().entries.push({ title, body, fixtures, location, only, ...declared });
}

function checkMode(group, parents) {
  const { mode } = group.configuration;
  if (mode !== 'parallel') return;
  const outer = parents.map(parent => parent.configuration.mode).findLast(parent => parent === 'serial' || parent === 'default');
  if (outer) throw new Error('describe with parallel mode cannot be nested inside describe with ' + outer + ' mode');
}

function describe({ type, only = false, mode }, location, title, details, body) {
  if (typeof title === 'function') [title, details, body] = ['', {}, title];
  else if (typeof details === 'function') [details, body] = [{}, details];
  if (typeof title !== 'string' || typeof body !== 'function') throw new TypeError('Expected a suite title and callback');
  const parent = activeSuite();
  const previous = current;
  const child = { ...suite(title, location), ...parseDetails(details, location), only, parent };
  if (type) child.annotations.push({ type, location });
  if (mode) child.configuration.mode = mode;
  checkMode(child, parentsOf(child));
  parent.entries.push(child);
  current = child;
  try {
    if (body()?.then) throw new Error('test.describe callbacks must be synchronous');
  } finally { current = previous; }
}

function parentsOf(group) {
  const parents = [];
  for (let { parent } = group; parent; { parent } = parent) parents.unshift(parent);
  return parents;
}

const activeTestInfo = () => runtime.getStore()?.info ?? currentTestInfo();

/** Options that choose the browser. They hold for a whole file, because each value needs another browser. */
const newBrowserOptions = ['launchOptions', 'channel', 'connectOptions'];
const artifactOptions = ['screenshot', 'trace', 'video'];
const builtInOptions = new Set(['viewport', 'testIdAttribute', 'baseURL', 'colorScheme', 'reducedMotion', 'storageState', 'extraHTTPHeaders', 'headless',
  'timezoneId', 'isMobile', 'javaScriptEnabled', 'defaultBrowserType', 'ignoreHTTPSErrors', 'geolocation', 'permissions', 'userAgent',
  'locale', 'offline', 'deviceScaleFactor', 'hasTouch', 'screen', 'httpCredentials', 'navigationTimeout',
  'actionTimeout', 'acceptDownloads', 'bypassCSP', 'contrast', 'forcedColors', 'locateOnlyVisible', 'serviceWorkers', 'reuseContext',
  'contextOptions', 'proxy', 'clientCertificates', ...artifactOptions, ...newBrowserOptions]);
const optionDefaults = { viewport: { width: 1280, height: 720 }, colorScheme: 'light', isMobile: false, javaScriptEnabled: true,
  defaultBrowserType: 'chromium', ignoreHTTPSErrors: false, locale: 'en-US', offline: false, hasTouch: false,
  testIdAttribute: 'data-testid', actionTimeout: 0, navigationTimeout: 0, acceptDownloads: true, bypassCSP: false,
  serviceWorkers: 'allow', contextOptions: {}, launchOptions: {} };
/** The fixtures that exist once per worker without a definition in the suite. */
const workerBuiltIns = new Set(['browser', 'browserName', 'playwright', 'headless', 'defaultBrowserType', ...newBrowserOptions]);

const fixtureBlocks = new WeakMap();

function appendFixtures(fixtures, { entries, location }) {
  const extended = new Map(fixtures);
  for (const [name, value, registrations] of entries) {
    const inherited = fixtures.get(name);
    let registration = registrations.get(inherited);
    if (!registration) {
      if (newBrowserOptions.includes(name)) throw new Error('bloodwright test cannot override ' + name + ' in test.extend(). Set it in test.use() or the config.');
      const options = Array.isArray(value) && value[1];
      const isTuple = Array.isArray(value) && value.length === 2 && options
        && typeof options === 'object' && !Array.isArray(options)
        && (typeof value[0] === 'function'
          || ['option', 'scope', 'auto', 'box', 'timeout', 'title'].some(key => Object.hasOwn(options, key)));
      const [valueOrSetup, { scope = inherited?.scope ?? (workerBuiltIns.has(name) ? 'worker' : 'test'),
        auto = inherited?.auto ?? false, option = Boolean(inherited?.optionKey), timeout = inherited?.timeout,
        title = inherited?.title ?? name, box = inherited?.box } = {}] = isTuple ? value : [value];
      const setup = typeof valueOrSetup === 'function' ? valueOrSetup : async ({}, use) => use(valueOrSetup);
      if (!['test', 'worker'].includes(scope)) {
        throw new TypeError('Invalid lightweight runner fixture: ' + name);
      }
      const optionKey = option === true ? inherited?.optionKey ?? {} : undefined;
      if (timeout !== undefined) operationTimeout(timeout);
      registration = { setup, scope, auto, inherited, optionKey, timeout, title, box, configurable: isTuple && options.option === true,
        step: box || option ? undefined : { title: 'Fixture "' + title + '"', category: 'fixture', location } };
      registrations.set(inherited, registration);
    }
    extended.set(name, registration);
  }
  return extended;
}

function createTest(fixtures = new Map(), blocks = []) {
  const definer = options => withLocation((location, ...args) => define(fixtures, options, location, ...args));
  const describer = options => withLocation((location, ...args) => describe(options, location, ...args));
  const modifier = type => withLocation((location, ...args) => {
    if (current) {
      const [condition, details, body] = args;
      if (type !== 'slow' && typeof condition === 'string'
        && (typeof details === 'function' || isDetails(details) && typeof body === 'function')) {
        return define(fixtures, { type }, location, ...args);
      }
      const group = activeSuite();
      if (typeof condition === 'function') group.modifiers.push({ type, callback: condition, fixtures, description: details, location });
      else {
        const annotation = modifierAnnotation(type, location, args);
        if (annotation) group.annotations.push(annotation);
      }
      return;
    }
    const info = activeTestInfo();
    if (!info) throw new Error('test.' + type + '() can only be called inside test, describe block or fixture');
    if (typeof args[0] === 'function') throw new TypeError('Function-valued test.' + type + ' must be registered at file or describe scope');
    info.modify(type, location, args);
  });
  const test = definer({});
  test.only = definer({ only: true });
  test.skip = modifier('skip');
  test.fixme = modifier('fixme');
  test.fail = modifier('fail');
  test.fail.only = definer({ type: 'fail', only: true });
  test.slow = modifier('slow');
  test.expect = expect;
  test.info = () => {
    const info = activeTestInfo();
    if (!info) throw new Error('test.info() can only be called while test is running');
    return info;
  };
  test.abort = withLocation((location, message) => {
    const info = activeTestInfo();
    if (!info) throw new Error('test.abort() can only be called inside a test or fixture');
    info.abort(location, message);
  });
  test.setTimeout = timeout => {
    if (current) {
      activeSuite().configuration.timeout = operationTimeout(timeout);
      return;
    }
    const info = activeTestInfo();
    if (!info) throw new Error('test.setTimeout() can only be called from a test');
    info.setTimeout(operationTimeout(timeout));
  };
  test.step = withLocation(async (location, title, body, { timeout, box, subtitle } = {}) => {
    const info = activeTestInfo();
    if (!info) throw new Error('test.step() can only be called from a test');
    const pending = runtime.getStore()?.pendingSteps;
    const step = { label: title };
    pending?.add(step);
    try { return await runStep(info, { location, title, subtitle, body, timeout, box }); }
    finally { pending?.delete(step); }
  });
  test.step.skip = async () => {
    if (!activeTestInfo()) throw new Error('test.step() can only be called from a test');
  };
  test.describe = describer({});
  test.describe.skip = describer({ type: 'skip' });
  test.describe.fixme = describer({ type: 'fixme' });
  test.describe.only = describer({ only: true });
  test.describe.serial = describer({ mode: 'serial' });
  test.describe.serial.only = describer({ mode: 'serial', only: true });
  test.describe.parallel = describer({ mode: 'parallel' });
  test.describe.parallel.only = describer({ mode: 'parallel', only: true });
  test.describe.configure = withLocation((location, { mode, retries, timeout, lock }) => {
    const group = activeSuite();
    const { configuration } = group;
    if (mode !== undefined) {
      if (!['default', 'parallel', 'serial'].includes(mode)) throw new TypeError('Invalid describe mode: ' + mode);
      if (configuration.mode) throw new Error('"' + configuration.mode + '" mode is already assigned for the enclosing scope.');
      configuration.mode = mode;
      checkMode(group, parentsOf(group));
    }
    if (retries !== undefined) {
      if (!Number.isSafeInteger(retries) || retries < 0) throw new TypeError('Retries must be a non-negative integer');
      configuration.retries = retries;
    }
    if (timeout !== undefined) configuration.timeout = operationTimeout(timeout);
    if (lock !== undefined) group.locks.push(...parseDetails({ lock }, location).locks);
  });
  test.use = given => {
    // Playwright also takes [value, { option: true }].
    const options = Object.fromEntries(Object.entries(given).map(([key, value]) =>
      [key, Array.isArray(value) && value.length === 2 && value[1]?.option === true ? value[0] : value]));
    const { viewport, baseURL, timezoneId, launchOptions } = options;
    const group = activeSuite();
    // Playwright rejects options that force a new worker inside a describe group.
    if (!group.isRoot) {
      for (const key of [...newBrowserOptions, ...artifactOptions]) {
        if (options[key] !== undefined) {
          throw new Error('Cannot use({ ' + key + ' }) in a describe group, because it forces a new worker.\n'
            + 'Make it top-level in the test file or put in the configuration file.');
        }
      }
    }
    if (launchOptions !== undefined) checkFileLaunchOptions(launchOptions);
    const builtIn = [];
    const overrides = [];
    for (const [key, value] of Object.entries(options)) {
      const optionKey = fixtures.get(key)?.optionKey;
      const isBuiltIn = builtInOptions.has(key);
      const ignorable = optionKey ? undefined : canIgnoreUse(key, value);
      if (ignorable && !isBuiltIn) continue;
      if (ignorable === false || !isBuiltIn && !optionKey) {
        throw new Error('Unsupported lightweight runner fixture option: ' + key);
      }
      if (isBuiltIn) builtIn.push([key, value]);
      if (optionKey) overrides.push([optionKey, { value }]);
    }
    checkChoices(options);
    checkContextOptions(options.contextOptions);
    if (viewport !== undefined && viewport !== null
        && !['width', 'height'].every(key => Number.isInteger(viewport[key]) && viewport[key] > 0)) {
      throw new TypeError('viewport must contain positive integer width and height, or be null');
    }
    if (baseURL !== undefined) new URL(baseURL);
    if (timezoneId !== undefined && typeof timezoneId !== 'string') throw new TypeError('timezoneId must be a string');
    Object.assign(group.options, Object.fromEntries(builtIn));
    for (const [optionKey, override] of overrides) group.fixtureOptions.set(optionKey, override);
  };
  for (const hook of hookNames) {
    test[hook] = withLocation((location, title, body) => {
      const callback = typeof title === 'function' ? title : body;
      if (typeof callback !== 'function') throw new TypeError('Expected a callback for ' + hook);
      activeSuite().hooks[hook].push({ callback, fixtures, location, title: typeof title === 'string' ? title : hook + ' hook' });
    });
  }
  test.extend = withLocation((location, definitions) => {
    if (fixtureBlocks.has(definitions)) {
      throw new Error('test.extend() accepts fixtures object, not a test object.\nDid you mean to call mergeTests()?');
    }
    const block = { definitions, location, entries: Object.entries(definitions).map(([name, value]) => [name, value, new Map()]) };
    return createTest(appendFixtures(fixtures, block), [...blocks, block]);
  });
  fixtureBlocks.set(test, blocks);
  return test;
}
const rootTest = createTest();
export const test = createTest();
export default test;

export function mergeTests(...tests) {
  if (!tests.length) return rootTest;
  let fixtures = new Map();
  const blocks = [];
  const seen = new Set();
  for (const source of tests) {
    const sourceBlocks = fixtureBlocks.get(source);
    if (!sourceBlocks) {
      throw new Error('mergeTests() accepts "test" functions as parameters.\nDid you mean to call test.extend() with fixtures instead?');
    }
    const added = sourceBlocks.filter(block => !seen.has(block.definitions));
    for (const block of added) {
      fixtures = appendFixtures(fixtures, block);
      blocks.push(block);
      seen.add(block.definitions);
    }
  }
  return createTest(fixtures, blocks);
}

async function collect(files, rootDir) {
  if (collected) throw new Error('The lightweight runner supports one run per process; start a new process to run again');
  collected = true;
  return collectSpecs(files, createSpecRoots(files, rootDir));
}

async function collectSpecs(files, roots) {
  try {
    specRoots = roots;
    return await importSpecs(files);
  } finally {
    specRoots = undefined;
  }
}

function createSpecRoots(knownFiles, rootDir) {
  const roots = new Map();
  for (const file of knownFiles) {
    const root = { ...suite(relative(rootDir, file), { file, line: 0, column: 0 }), isRoot: true };
    roots.set(pathToFileURL(file).href, root);
    roots.set(file, root);
  }
  return roots;
}

async function importSpecs(files) {
  const cases = [];
  const ids = new Set();
  try {
    for (const file of files) {
      current = specRoots.get(file);
      await import(pathToFileURL(file).href);
    }
  } finally {
    current = undefined;
  }
  for (const file of files) {
    const root = specRoots.get(file);
    const focused = focusedTests(root);
    function walk(group, parents) {
      const { mode } = group.configuration;
      root.serial ||= mode === 'serial';
      root.wholeFile ||= root.serial || group.hooks.beforeAll.length > 0 || group.hooks.afterAll.length > 0;
      const groups = [...parents, group];
      for (const entry of group.entries) {
        if (entry.entries) walk(entry, groups);
        else {
          const titles = [...groups.slice(1).map(group => group.title).filter(Boolean), entry.title];
          const id = JSON.stringify([file, ...titles]);
          const titlePath = [root.title, ...titles];
          const name = [relative(process.cwd(), file), ...titles].join(' › ');
          if (ids.has(id)) throw new Error('Duplicate test title: ' + name);
          ids.add(id);
          const annotations = [...groups.flatMap(({ annotations, configuration, location }) =>
            [...(configuration.mode === 'serial' ? [{ type: 'serial', location }] : []), ...annotations]), ...entry.annotations];
          cases.push({
            ...entry, groups, id, file, titlePath, name, annotations,
            focused: focused?.has(entry) ?? false,
            tagPath: [...groups.slice(1).flatMap(({ title, tags }) => [title, ...tags]), entry.title].join(' '),
            grepPath: [...groups.slice(1).flatMap(({ title, tags }) => [...(title ? [title] : []), ...tags]), entry.title, ...entry.tags],
            ownTags: entry.tags,
            locks: [...entry.locks, ...groups.toReversed().flatMap(({ locks }) => locks)],
          });
        }
      }
    }
    walk(root, []);
  }
  return cases;
}

/** The tests that `only` selects in a suite, or undefined without one. An inner `only` outranks an outer one. */
function focusedTests(group) {
  let tests;
  for (const entry of group.entries) {
    const inner = entry.entries ? focusedTests(entry) ?? (entry.only ? new Set(testsIn(entry)) : undefined)
      : entry.only ? new Set([entry]) : undefined;
    if (inner) tests = new Set([...tests ?? [], ...inner]);
  }
  return tests;
}

const testsIn = group => group.entries.flatMap(entry => entry.entries ? testsIn(entry) : [entry]);

/** Runs `fn` within what remains of the time budget `slot`. `message` describes the timeout. */
async function withTimeout(fn, slot, message, info) {
  const controller = new AbortController();
  const scope = { signal: controller.signal, timers: new Set(), timedOut: false, pendingSteps: new Set(), info,
    softErrors: info ? { push: error => info.record(error) } : [] };
  let paused = 0;
  let timer, startedAt = performance.now();
  const spend = () => {
    const now = performance.now();
    slot.elapsed += now - startedAt;
    startedAt = now;
  };
  function fail(error) {
    scope.timedOut = true;
    controller.abort(error);
    for (const pending of scope.timers ?? []) clearTimeout(pending);
  }
  function expire() {
    const pending = [...scope.pendingSteps].map(step => step.label + (step.reason ? ': ' + step.reason : ''));
    fail(new TestTimeout(message(slot.timeout) + (pending.length ? ' Waiting for ' + pending.join('; ') : '')));
  }
  scope.deadline = () => slot.timeout && !paused ? { timeout: slot.timeout, deadline: startedAt + slot.timeout - slot.elapsed } : undefined;
  function arm() {
    clearTimeout(timer);
    if (slot.timeout && !paused) timer = setTimeout(expire, Math.max(0, slot.timeout - slot.elapsed - (performance.now() - startedAt)));
  }
  scope.withoutDeadline = async operation => {
    if (++paused === 1) {
      clearTimeout(timer);
      spend();
    }
    try { return await operation(); }
    finally {
      if (--paused === 0 && !controller.signal.aborted) {
        startedAt = performance.now();
        arm();
      }
    }
  };
  const leave = info?.enter({ slot, update: () => { if (!controller.signal.aborted) arm(); } });
  arm();
  let abort;
  const canceled = new Promise((_, reject) => {
    abort = () => reject(controller.signal.reason);
    controller.signal.addEventListener('abort', abort, { once: true });
  });
  const outerPhase = failPhase;
  failPhase = fail;
  const errors = [];
  let result;
  try { result = await Promise.race([canceled, runtime.run(scope, fn, controller.signal)]); }
  catch (error) {
    if (info) throw error;
    errors.push(error);
  } finally {
    failPhase = outerPhase;
    clearTimeout(timer);
    if (!paused) spend();
    leave?.();
    scope.timers = undefined;
    controller.signal.removeEventListener('abort', abort);
    scope.finished = !controller.signal.aborted;
    controller.abort();
  }
  if (!info) checkErrors([...scope.softErrors, ...errors]);
  return result;
}

const errorText = error => error?.stack ?? String(error);

const testTimeout = (during = '') => timeout => 'Test timeout of ' + timeout + 'ms exceeded' + during + '.';
const hookTimeout = type => timeout => '"' + type + '" hook timeout of ' + timeout + 'ms exceeded.';
const fixtureTimeout = (title, phase) => timeout => 'Fixture "' + title + '" timeout of ' + timeout + 'ms exceeded during ' + phase + '.';
const workerTimeout = timeout => 'Worker teardown timeout of ' + timeout + 'ms exceeded.';
const exhausted = ({ timeout, elapsed }) => timeout > 0 && elapsed >= timeout - 1;

/** Keeps a stray rejection, uncaught error, or process.exit() inside the test that runs. Without one, `onFatal` gets it. */
function containStrayErrors(onFatal) {
  let exitError;
  function onError(error) {
    if (error === exitError) return;
    if (!activeTest) return onFatal(error);
    activeTest.hasStrayError ||= !(activeTest.expectedStatus === 'failed' && error?.matcherResult);
    if (failPhase) failPhase(error);
    else activeTest.record(error);
  }
  const exit = process.exit;
  process.exit = code => {
    const error = new Error('process.exit(' + (code ?? '') + ') was called during a test');
    onError(error);
    throw exitError = error;
  };
  process.on('unhandledRejection', onError);
  process.on('uncaughtException', onError);
  return () => {
    process.exit = exit;
    process.off('unhandledRejection', onError);
    process.off('uncaughtException', onError);
  };
}

const parameterNames = new WeakMap();
const require = nodeModule.createRequire(import.meta.url);

function nestedFixtureNames(source) {
  const { transformSync } = require('./babel-bundle.cjs');
  const parse = expression => {
    try { return transformSync(expression, { ast: true, code: false, babelrc: false, configFile: false }).ast.program.body[0].expression; }
    catch { return undefined; }
  };
  const callback = parse('(' + source + '\n)') ?? parse('({' + source + '\n})')?.properties[0];
  const pattern = callback?.params?.[0];
  if (pattern?.type !== 'ObjectPattern') throw new Error('Unsupported fixture callback parameters');
  return pattern.properties.map(property => {
    if (property.type === 'RestElement') throw new Error('Unsupported fixture binding: ...' + property.argument.name);
    if (property.computed || property.key?.type !== 'Identifier') {
      throw new Error('Unsupported fixture callback parameters');
    }
    return property.key.name;
  });
}

function fixtureNames(callback) {
  if (parameterNames.has(callback)) return parameterNames.get(callback);
  const original = Function.prototype.toString.call(callback);
  const source = original.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '').trim();
  const match = /^[^(=]*\(\s*(?:\{([^{}]*)\}\s*(?=[,)])|\))/.exec(source);
  const named = /^(?:async\s+)?[$\w]+\s*=>/.test(source) || /^[^(=]*\(\s*[$\w]+\s*(?=[,)])/.test(source);
  const names = match ? (match[1] ?? '').split(',').map(part => part.trim()).filter(Boolean).map(part => {
    const binding = /^([$\w]+)(?:\s*:\s*[$\w]+)?$/.exec(part);
    if (!binding) throw new Error('Unsupported fixture binding: ' + part);
    return binding[1];
  }) : named ? null : nestedFixtureNames(original);
  parameterNames.set(callback, names);
  return names;
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function startFixture(name, setup, deps, info) {
  const ready = deferred();
  const released = deferred();
  let used = false;
  let stopped = false;
  let phase = runtime.getStore();
  const scope = {
    get signal() { return phase.signal; },
    get timers() { return phase.timers; },
    get timedOut() { return phase.timedOut; },
    get pendingSteps() { return phase.pendingSteps; },
    get info() { return phase.info; },
    get softErrors() { return phase.softErrors; },
    get finished() { return phase.finished; },
    get deadline() { return phase.deadline; },
  };
  const done = Promise.resolve().then(() => runtime.run(scope, setup, deps, async value => {
    if (used || stopped) throw new Error('Fixture ' + name + ' called use after setup or more than once');
    used = true;
    ready.resolve(value);
    await released.promise;
  }, info)).then(() => {
    if (!used) throw new Error('Fixture ' + name + ' did not call use()');
  });
  done.catch(error => ready.reject(error));
  return {
    value: ready.promise,
    /** Runs what the fixture does from now on as part of `next`. */
    enter(next) { phase = next; },
    async close() {
      stopped = true;
      phase = runtime.getStore();
      released.resolve();
      if (used) await done;
    },
  };
}

function checkErrors(errors) {
  if (errors.length > 1) throw new Error(errors.map(errorText).join('\n'));
  if (errors.length) throw errors[0];
}

async function withSignalCleanup(run, worker = false) {
  const controller = new AbortController();
  const cleanups = [];
  let stopping;
  function stop(signal, exitCode) {
    if (stopping) return;
    controller.abort();
    stopping = (async () => {
      const results = await Promise.allSettled(cleanups.map(async cleanup => cleanup(signal)));
      for (const result of results) {
        if (result.status === 'rejected') console.error('Shutdown failed: ' + closeErrorText(result.reason));
      }
      // The run still reports its results and runs global teardowns.
      if (!worker) await finished.promise;
      exitProcess(exitCode);
    })();
  }
  const finished = Promise.withResolvers();
  const interrupt = () => stop('SIGINT', 130);
  const terminate = () => stop('SIGTERM', 143);
  const hangUp = () => stop('SIGTERM', 129);
  function onMessage(message) {
    if (message?.type !== 'shutdown') return;
    if (message.signal === 'SIGINT') interrupt();
    else if (message.signal === 'SIGTERM') terminate();
  }
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  process.on('SIGHUP', hangUp);
  if (worker) process.on('message', onMessage);
  try {
    return await run({ signal: controller.signal, cleanups });
  } finally {
    finished.resolve();
    await stopping;
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
    process.off('SIGHUP', hangUp);
    if (worker) process.off('message', onMessage);
  }
}

const closeErrorText = error => error?.message ?? String(error);

function browserOptions({ timeout, shareBrowser: _, expect: _expect, retries: _retries, use, cliHeadless: _headless, cliTrace: _trace,
  config: _config, projectIndex: _project, ...options }) {
  const given = Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined));
  return { timeout: timeout && Math.max(timeout, 30_000), ...launchSettings(use), ...given, [sandboxOptional]: true };
}

function checkGeolocation(value) {
  if (value === undefined || value === null) return null;
  const { latitude, longitude, accuracy = 0 } = value;
  const within = (name, number, min, max) => {
    if (typeof number !== 'number' || !(Number.isFinite(number) && number >= min && number <= max)) {
      throw new TypeError('geolocation.' + name + ' must be a number ' + (max === Infinity ? 'of at least ' + min : 'from ' + min + ' to ' + max));
    }
  };
  within('latitude', latitude, -90, 90);
  within('longitude', longitude, -180, 180);
  within('accuracy', accuracy, 0, Infinity);
  return { latitude, longitude, accuracy };
}

const networkEvents = new Set(['request', 'response', 'requestfinished', 'requestfailed']);

// A recycled page keeps its emulation, so a context with one of these gets a page of its own.
const ownPageOptions = ['storageState', 'extraHTTPHeaders', 'geolocation', 'permissions', 'httpCredentials', 'proxy'];
// Playwright applies these again to a page it reuses. A change in any other context option needs a new context.
const reappliedOptions = new Set(['colorScheme', 'forcedColors', 'reducedMotion', 'contrast', 'screen', 'userAgent', 'viewport', 'testIdAttribute',
  'timeout', 'actionTimeout', 'navigationTimeout', 'contextOptions', ...workerBuiltIns]);
const canReuseOptions = options => Boolean(options.reuseContext) && !options.clientCertificates?.length && !options.recordHar;
// A Playwright server applies the options it got to popups itself, so there none of them may change.
const sameReuseOptions = ({ pageOptions, remote }, options) => {
  const fixed = options => Object.fromEntries(Object.entries(defined(options)).filter(([key]) => remote || !reappliedOptions.has(key)));
  return isDeepStrictEqual(fixed(pageOptions), fixed(options));
};
const canRecycleOptions = options => ownPageOptions.every(key => options[key] === undefined) && options.javaScriptEnabled !== false
  && !options.clientCertificates?.length && !options.recordHar && !options.recordVideo && !options.ignoreHTTPSErrors && !options.offline && !options.bypassCSP && options.serviceWorkers !== 'block';

function sameEmulationOptions(a = {}, b = {}) {
  const va = a.viewport, vb = b.viewport;
  const sameVp = (va === vb) || (Boolean(va && vb) && va.width === vb.width && va.height === vb.height);
  return sameVp && a.colorScheme === b.colorScheme && a.reducedMotion === b.reducedMotion && a.timezoneId === b.timezoneId && a.locale === b.locale
    && a.contrast === b.contrast && a.forcedColors === b.forcedColors
    && a.userAgent === b.userAgent && Boolean(a.isMobile) === Boolean(b.isMobile) && Boolean(a.hasTouch) === Boolean(b.hasTouch)
    && (a.deviceScaleFactor ?? 1) === (b.deviceScaleFactor ?? 1)
    && a.screen?.width === b.screen?.width && a.screen?.height === b.screen?.height;
}

async function createRunnerContext(client, browserValue, settings, activeDownloads, {
  ownsPage, slot, existing, onClosed, isDisconnected,
} = {}) {
  let geolocation = checkGeolocation(settings.geolocation);
  checkContextOptions(settings);
  const { frameId } = slot ? await slot.ready : {};
  // Certificates and HAR files load on demand, because few suites use them and every worker would pay for the import.
  const { checkRecordHar } = settings.recordHar ? await import('./runner-har.js') : {};
  checkRecordHar?.(settings.recordHar);
  const { certificateProxy, loadCertificates } = settings.clientCertificates ? await import('./runner-certificates.js') : {};
  const certificates = settings.certificates = await loadCertificates?.(settings.clientCertificates);
  const tunnel = certificates && await certificateProxy({ contexts: certificates, ignoreHTTPSErrors: settings.ignoreHTTPSErrors, proxy: settings.proxy });
  const proxyParams = tunnel?.params ?? contextProxyParams(settings.proxy);
  const remote = slot || existing ? slot?.remote
    : await client.server?.createContext(proxyParams, tunnel ? { ...settings, ignoreHTTPSErrors: true } : settings).catch(error => { tunnel?.close(); throw error; });
  const { browserContextId } = slot ?? existing ?? remote ?? await client.send('Target.createBrowserContext',
    { disposeOnDetach: true, ...proxyParams }).catch(error => { tunnel?.close(); throw error; });
  // The tunnel checks the server's certificate itself.
  const pageSettings = tunnel ? Object.create(settings, { ignoreHTTPSErrors: { value: true, enumerable: true } }) : settings;
  const getScope = () => runtime.getStore();
  const pages = new Set();
  const livePages = () => [...pages].filter(page => !page.isClosed());
  let recordings, serviceWorkers;
  const loadRecordings = async () => {
    const { HarRecordings } = await import('./runner-har.js');
    await watchTargets(client).watchDocuments();
    return recordings ??= new HarRecordings(() => [...livePages(), ...serviceWorkers?.targets() ?? []], client, settings.baseURL);
  };
  if (settings.recordHar) await (await loadRecordings()).start(settings.recordHar);
  const webSocketRoutes = new WebSocketRoutes(settings.baseURL);
  const routes = new Routes(settings.baseURL, () => Promise.all([
    routes.entries.length && targets.watchDocuments(), ...livePages().map(page => page.routing.update()), serviceWorkers?.updateRoutes(),
  ]));
  const downloads = new DownloadStore(client, browserContextId, livePages, settings);
  const scripts = new Set();
  const bindings = new Map();
  const sessions = new Set();
  const grantedPermissions = new Map();
  let granting = Promise.resolve();
  let offline = settings.offline || undefined, primary, touched = false;
  let closing, closeReason;
  let requestContext;
  let tracing;
  let opened = 0;
  const restoredOrigins = new Set();
  const storageOrigins = () => new Set([...restoredOrigins, ...[...pages].flatMap(page => page.sessionInfo().origins)]);
  // Reading and restoring storage needs scripts.
  const createStoragePage = () => Page.create(client, browserContextId, { ...settings, ...(tunnel && { ignoreHTTPSErrors: true }), javaScriptEnabled: true }, getScope);
  const closeServices = () => {
    serviceWorkers.close();
    activeDownloads.delete(downloads);
    return downloads.close();
  };
  const assertOpen = () => { if (closing) throw new Error(closedMessage(closeReason)); };
  function adopt(page) {
    if (settings.slowMo || settings.logger) observePage(page);
    reportInputs(page);
    pages.add(page);
    page.context = () => context;
    page.getTracing = () => tracing;
    page.enableDownloads = () => {
      if (settings.noDefaults) return;
      activeDownloads.add(downloads);
      return downloads.enable();
    };
  }
  /** Installs a script in each page now and later. `install` returns a function that removes it from the page. */
  async function addScript(install) {
    assertOpen();
    const removals = [];
    const script = { install: async page => { removals.push(await install(page)); } };
    scripts.add(script);
    await Promise.all(livePages().map(script.install));
    return disposable(async () => {
      scripts.delete(script);
      await Promise.all(removals.map(remove => remove()));
    });
  }
  const applySettings = page => Promise.all([
    tracing?.addPage(page),
    ...recordings?.addPage(page) ?? [],
    ...(settings.recordVideo ? [page.screencast.startVideo(settings.recordVideo)] : []),
    ...[...scripts].map(script => script.install(page)),
    ...(offline === undefined ? [] : [page.setOffline(offline)]),
    ...(geolocation ? [page.setGeolocation(geolocation)] : []),
    page.routing.update(),
  ]);
  async function openPopup({ targetId, sessionId, openerId, created }) {
    touched = true;
    const opener = [...pages].find(page => page.targetId === openerId);
    const page = await Page.open(client, { targetId, session: sessionId }, pageSettings, getScope, routes, undefined, page => {
      page.setOpener(opener);
      adopt(page);
      return applySettings(page);
    }, page => {
      page.context = () => context;
      for (const added of recordings?.addPage(page) ?? []) void added.catch(() => {});
      created(page);
    });
    context.emit('page', page);
    opener?.emit('popup', page);
  }
  const targets = watchTargets(client);
  targets.watch(browserContextId, async target => { if (!closing) await openPopup(target).catch(() => {}); }, worker => {
    touched = true;
    if (!closing) serviceWorkers.attached(worker);
  });
  const context = Object.defineProperties(manageListeners(new EventEmitter()), Object.getOwnPropertyDescriptors({
    browser: () => browserValue,
    pages: livePages,
    isClosed: () => Boolean(closing),
    setDefaultTimeout(timeout) { settings.timeout = timeout; },
    setDefaultNavigationTimeout(timeout) { settings.navigationTimeout = timeout; },
    async waitForEvent(event, options = {}) {
      const { predicate, timeout = settings.timeout, signal } = typeof options === 'function' ? { predicate: options } : options;
      const closed = () => new Error(closedMessage(closeReason));
      if (closing) throw closed();
      return waitForEvent(context, event, { predicate, timeout, signal, scope: getScope()?.signal, failures: [[context, 'close', closed]] }).promise;
    },
    get request() {
      assertOpen();
      return requestContext ??= new APIRequestContext(settings, undefined, {
        get: async () => (await client.send('Storage.getCookies', { browserContextId })).cookies
          .map(cookie => ({ ...cookie, domain: cookie.domain.toLowerCase() })),
        set: cookies => client.send('Storage.setCookies', { browserContextId, cookies }),
        storageState: options => context.storageState(options),
        cookies: urls => context.cookies(urls),
        addCookies: cookies => context.addCookies(cookies),
        clearCookies: options => context.clearCookies(options),
        userAgent: async () => (await client.send('Browser.getVersion')).userAgent,
      }, () => getScope()?.signal, () => tracing);
    },
    async newPage() {
      assertOpen();
      if (ownsPage && opened) throw new Error('Please use browser.newContext()');
      const first = opened++ === 0;
      const page = first && slot?.reuse
        ? await Page.open(client, slot, pageSettings, getScope, routes)
        : first && slot ? Page.fromSession(client, slot.targetId, slot.sessionId, frameId, pageSettings, getScope, routes,
          slot.motionEv, slot.motionPromise, slot.isoWorld, slot.isoInstalled)
        : await Page.create(client, browserContextId, pageSettings, getScope, routes, ownsPage ? () => context.close() : undefined);
      if (first) primary = page;
      if (closing) {
        page.dispose();
        assertOpen();
      }
      adopt(page);
      try { await applySettings(page); }
      catch (error) {
        await page.close().catch(() => {});
        throw error;
      }
      if (!(first && slot?.reuse)) context.emit('page', page);
      return page;
    },
    async newCDPSession(target) {
      if (!(target instanceof Page) && !(target instanceof Frame)) throw new Error('browserContext.newCDPSession: page: expected Page or Frame');
      assertOpen();
      touched = true;
      const session = await CDPSession.attach(client, target instanceof Page ? target.targetId : await target.ownTargetId());
      sessions.add(session);
      session.once('close', () => sessions.delete(session));
      return session;
    },
    backgroundPages: () => [],
    serviceWorkers: () => serviceWorkers.list(),
    get debugger() { return contextDebugger; },
    get credentials() { return credentials; },
    async setOffline(value) {
      assertOpen();
      offline = Boolean(value);
      await Promise.all([remote?.setOffline(offline), ...livePages().map(page => page.setOffline(offline)),
        serviceWorkers.send('Network.emulateNetworkConditions', { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })]);
    },
    async setGeolocation(value) {
      assertOpen();
      geolocation = checkGeolocation(value);
      await Promise.all([remote?.setGeolocation(geolocation), ...livePages().map(page => page.setGeolocation(geolocation))]);
    },
    async grantPermissions(permissions, { origin } = {}) {
      assertOpen();
      const key = origin === undefined ? undefined : new URL(origin).origin;
      const requested = permissions.map(permission => {
        if (!permissionTypes.has(permission)) throw new Error('Unknown permission: ' + permission);
        return permissionTypes.get(permission);
      });
      const operation = granting.then(async () => {
        const combined = [...new Set([...(grantedPermissions.get(key) ?? []), ...requested])];
        await client.send('Browser.grantPermissions', { permissions: combined, browserContextId, origin: key });
        grantedPermissions.set(key, combined);
      });
      granting = operation.catch(() => {});
      return operation;
    },
    async addInitScript(script, arg) {
      const source = await initScriptSource(script, arg);
      if (!remote) return addScript(page => page.installScript(source));
      assertOpen();
      touched = true;
      return disposable(await remote.addInitScript(source));
    },
    bindings,
    async exposeBinding(name, callback) {
      if (bindings.has(name)) throw new Error('Function "' + name + '" has been already registered');
      if (livePages().some(page => page.hasBinding(name))) throw new Error('Function "' + name + '" has been already registered in one of the pages');
      bindings.set(name, callback);
      const removeEarly = await remote?.addInitScript(exposeSource(name));
      const { dispose } = await addScript(page => installBinding(page, name));
      return disposable(async () => {
        if (bindings.get(name) !== callback) return;
        bindings.delete(name);
        await Promise.all([removeEarly?.(), dispose()]);
      });
    },
    exposeFunction: (name, callback) => context.exposeBinding(name, (source, ...args) => callback(...args)),
    webSocketRoutes,
    async routeWebSocket(url, handler) {
      touched = true;
      webSocketRoutes.add(url, handler);
      if (webSocketRoutes.size === 1) await Promise.all([remote?.addInitScript(webSocketSource), addScript(page => page.webSockets.install())]);
      else await Promise.all(livePages().map(page => page.webSockets.install()));
    },
    route: (...args) => { touched = true; return routes.route(...args); },
    unroute: (...args) => { touched = true; return routes.unroute(...args); },
    unrouteAll: () => { touched = true; return routes.unrouteAll(); },
    async routeFromHAR(path, options = {}) {
      assertOpen();
      touched = true;
      if (options.update) await (await loadRecordings()).update(path, options);
      else await routes.route(options.url ?? '**/*', await (await import('./runner-har-router.js')).harHandler(path, options));
    },
    recordHar: async (path, options, page) => (await loadRecordings()).update(path, options, page),
    get tracing() {
      return tracing ??= Object.assign(new Tracing({ pages: livePages, settings }, () => { assertOpen(); touched = true; }), {
        startHar: async (path, options) => { assertOpen(); touched = true; return (await loadRecordings()).startHar(path, options); },
        stopHar: async () => (await loadRecordings()).stopHar(),
      });
    },
    async clearPermissions() {
      assertOpen();
      const operation = granting.then(async () => {
        grantedPermissions.clear();
        await client.send('Browser.resetPermissions', { browserContextId });
      });
      granting = operation.catch(() => {});
      return operation;
    },
    async setExtraHTTPHeaders(headers) {
      assertOpen();
      touched = true;
      settings.extraHTTPHeaders = checkHeaders(headers);
      await Promise.all([remote?.setExtraHTTPHeaders(settings.extraHTTPHeaders), ...livePages().map(page => page.updateExtraHeaders()),
        serviceWorkers.send('Network.setExtraHTTPHeaders', { headers: settings.extraHTTPHeaders })]);
    },
    async setHTTPCredentials(credentials) {
      assertOpen();
      touched = true;
      settings.httpCredentials = credentials ?? undefined;
      await Promise.all([remote?.setHTTPCredentials(credentials), ...livePages().map(page => page.routing.update()), serviceWorkers.updateRoutes()]);
    },
    async storageState(options) {
      assertOpen();
      return saveStorageState(client, browserContextId,
        { pages: livePages(), origins: storageOrigins(), createPage: createStoragePage }, options);
    },
    async setStorageState(state) {
      assertOpen();
      touched = true;
      await Promise.all(livePages().map(page => page.clearCache()));
      const origins = await applyStorageState(client, browserContextId, createStoragePage, state, { replace: storageOrigins() });
      restoredOrigins.clear();
      for (const origin of origins) restoredOrigins.add(origin);
    },
    async cookies(urls) {
      assertOpen();
      const { cookies } = await client.send('Storage.getCookies', { browserContextId });
      return filterCookies(cookies.map(fromProtocolCookie), urls);
    },
    async addCookies(cookies) {
      assertOpen();
      await client.send('Storage.setCookies', { browserContextId, cookies: cookies.map(toProtocolCookie) });
    },
    async clearCookies({ name, domain, path } = {}) {
      assertOpen();
      if (name === undefined && domain === undefined && path === undefined) {
        await client.send('Storage.clearCookies', { browserContextId });
        return;
      }
      const { cookies } = await client.send('Storage.getCookies', { browserContextId });
      const expired = cookies.filter(cookieFilter({ name, domain, path })).map(({ name, value, domain, path, secure, httpOnly, sameSite, partitionKey,
          sourceScheme, sourcePort }) => ({
        name, value, domain, path, secure, httpOnly, sameSite, partitionKey, sourceScheme, sourcePort, expires: 0,
      }));
      if (expired.length) await client.send('Storage.setCookies', { browserContextId, cookies: expired });
    },
    close({ reason } = {}) {
      closeReason ??= reason;
      // As in Playwright, the browser's own context closes with the browser.
      if (existing && !existing.closing) return browserValue.close({ reason });
      return closing ??= (async () => {
        await requestContext?.dispose();
        await tracing?.stop();
        let harError;
        if (!isDisconnected?.()) await recordings?.saveAll().catch(error => { harError = error; });
        const videoResults = await Promise.allSettled([...pages].map(page => page.closeRecordings()));
        for (const page of pages) {
          page.closeReason ??= reason;
          page.dispose();
        }
        try {
          if (!existing && !isDisconnected?.()) {
            await (remote ? remote.close() : client.send('Target.disposeBrowserContext', { browserContextId }));
          }
          if (harError) throw harError;
          const videoError = videoResults.find(result => result.status === 'rejected');
          if (videoError) throw videoError.reason;
        } finally {
          targets.unwatch(browserContextId);
          tunnel?.close();
          try { await closeServices(); }
          finally {
            onClosed?.(context);
            context.emit('close', context);
          }
        }
        checkErrors([...[...pages].flatMap(page => page.routing.errors), ...serviceWorkers.errors]);
      })();
    },
    async [Symbol.asyncDispose]() { await context.close(); },
  }));
  context.on('newListener', event => { if (networkEvents.has(event)) void targets.watchDocuments()?.catch(() => {}); });
  const contextDebugger = new Debugger(context);
  const credentials = new Credentials(context);
  serviceWorkers = new ServiceWorkers(client, context, {
    settings, routes, record: target => { for (const recording of recordings?.addPage(target) ?? []) void recording.catch(() => {}); }, getScope, closeReason: () => closeReason,
    emulation: () => [
      ...settings.userAgent || settings.locale ? [['Emulation.setUserAgentOverride', { userAgent: settings.userAgent ?? '', acceptLanguage: settings.locale }]] : [],
      ...settings.timezoneId ? [['Emulation.setTimezoneOverride', { timezoneId: settings.timezoneId }]] : [],
      ...settings.extraHTTPHeaders ? [['Network.setExtraHTTPHeaders', { headers: settings.extraHTTPHeaders }]] : [],
      ...offline ? [['Network.emulateNetworkConditions', { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }]] : [],
    ],
  });
  if (settings.logger) observeContext(context, settings);
  reportContextCalls(context);
  context.on('newListener', event => {
    if (event !== 'download' || settings.noDefaults) return;
    touched = true;
    activeDownloads.add(downloads);
    void downloads.enable().catch(() => {});
  });
  if (existing) {
    await targets.ready;
    const { targetInfos } = await client.send('Target.getTargets');
    const open = targetInfos.filter(target => target.type === 'page' && target.browserContextId === browserContextId);
    await Promise.all(open.map(async ({ targetId }) => {
      await Page.open(client, { targetId, session: targets.session(targetId) }, pageSettings, getScope, routes, undefined, page => {
        adopt(page);
        return applySettings(page);
      });
    }));
  }
  if (settings.storageState !== undefined || settings.permissions?.length) {
    try {
      if (settings.permissions?.length) await context.grantPermissions(settings.permissions);
      if (settings.storageState !== undefined) {
        const origins = await applyStorageState(client, browserContextId, createStoragePage, settings.storageState);
        for (const origin of origins) restoredOrigins.add(origin);
      }
    }
    catch (error) {
      await context.close().catch(() => {});
      throw error;
    }
  }
  // A reused context has its page from the start, as in Playwright.
  if (slot?.reuse) await context.newPage();
  return { context, browserContextId, client, remote,
    canReuse: () => !closing && !tracing?.active && canReuseOptions(settings) && livePages().length > 0,
    /** Ends this context but keeps its first page, and returns that page reset for the next context. */
    reuse() {
      const origins = [...storageOrigins()];
      const [{ targetId }] = livePages();
      const pageSessions = livePages().map(page => page.sessionInfo().sessionId);
      for (const page of pages) page.dispose();
      for (const session of sessions) session.release();
      // Pages that open from now on belong to no test.
      targets.watch(browserContextId, () => {});
      const ended = (async () => {
        await requestContext?.dispose();
        await closeServices();
        await remote?.reset();
      })();
      closing = ended;
      const session = ended.then(() => Page.resetForReuse(client, browserContextId, targetId, pageSessions, origins));
      return { targetId, session, ready: session.then(() => ({})) };
    },
    getPrimary: () => primary,
    canRecycle: () => !closing && !tracing?.active && canRecycleOptions(settings) && !geolocation && opened === 1 && !requestContext && !touched && !scripts.size && !grantedPermissions.size && offline === undefined
      && Boolean(primary?.isRecyclable()) && primary.routing.errors.length === 0 };
}

function createBrowser(open, connection) {
  const browser = browserBase({ browserType: () => chromium, ...connection });
  const createContext = async (...args) => {
    const context = await open(...args);
    browser.contextOpened(context);
    return context;
  };
  return Object.assign(browser, {
    async newContext(pageOptions) {
      checkContextOptions(pageOptions);
      return createContext(pageOptions, false);
    },
    async newPage(pageOptions) {
      checkContextOptions(pageOptions);
      const context = await createContext(pageOptions, true);
      try { return await context.newPage(); }
      catch (error) {
        await context.close().catch(() => {});
        throw error;
      }
    },
  });
}

const attachments = new AsyncLocalStorage();

const launchOptionNames = new Set(['args', 'artifactsDir', 'channel', 'chromiumSandbox', 'downloadsPath', 'env', 'executablePath',
  'handleSIGHUP', 'handleSIGINT', 'handleSIGTERM', 'headless', 'ignoreDefaultArgs', 'logger', 'proxy', 'slowMo', 'timeout', 'tracesDir']);

export const chromium = {
  name: () => 'chromium',
  executablePath: () => browserPath(attachments.getStore()?.launchDefaults?.() ?? {}),
  /** Launches another browser. Options left out come from `use.launchOptions`, as in Playwright Test. */
  async launch(options = {}) {
    if (options.userDataDir) {
      throw new Error('userDataDir option is not supported in `browserType.launch`. Use `browserType.launchPersistentContext` instead');
    }
    if (options.port) throw new Error('Cannot specify a port without launching as a server.');
    const { client, settings } = await launchClient(options);
    return attachedBrowser(client, { launched: launchContext(settings) });
  },
  async launchPersistentContext(userDataDir, options = {}) {
    if (options.port) throw new Error('Cannot specify a port without launching as a server.');
    const entries = Object.entries(options);
    const contextOptions = Object.fromEntries(entries.filter(([key]) => key === 'proxy' || !launchOptionNames.has(key)));
    checkContextOptions(contextOptions);
    const { client, settings } = await launchClient(Object.fromEntries(entries.filter(([key]) => launchOptionNames.has(key))),
      { profile: userDataDir ? resolve(userDataDir) : undefined, startupPage: true });
    const { proxy: _, ...launched } = launchContext(settings);
    const { proxy: __, ...given } = contextOptions;
    const browser = await attachedBrowser(client, { launched, ownContext: given });
    return browser.contexts()[0];
  },
  async launchServer({ port, host, wsPath, ...options } = {}) {
    const { client } = await launchClient(options);
    const server = manageListeners(new EventEmitter());
    const child = client.process;
    const exited = new Promise(resolve => { child.once('exit', (code, signal) => { server.emit('close', code, signal); resolve(); }); });
    const browsers = attachments.getStore()?.browsers;
    let listening;
    const close = async () => {
      browsers?.delete(server);
      await client.close();
      await Promise.all([listening?.close(), exited]);
    };
    try {
      listening = await listenForClients(client, { port, host, path: wsPath && (wsPath.startsWith('/') ? wsPath : '/' + wsPath) });
    } catch (error) {
      await close();
      throw error;
    }
    browsers?.add(server);
    return Object.assign(server, {
      process: () => child,
      wsEndpoint: () => listening.endpoint,
      close,
      async kill() {
        child.kill('SIGKILL');
        await close();
      },
      [Symbol.asyncDispose]: close,
    });
  },
  /** Connects to a browser that `launchServer()` or `browser.bind()` shares, in Bloodwright or in Playwright. */
  async connect(endpoint, options = {}) {
    if (typeof endpoint !== 'string') ({ wsEndpoint: endpoint, ...options } = endpoint);
    if (!endpoint) throw new Error('options.wsEndpoint is required');
    const { exposeNetwork, headers, launchOptions, slowMo, timeout } = options;
    if (exposeNetwork !== undefined && (typeof exposeNetwork !== 'string' || /[^\t\x20-\x7e]/.test(exposeNetwork))) {
      throw new TypeError('exposeNetwork: expected a network rule string');
    }
    const client = await openConnection(endpoint, {
      timeout,
      headers: {
        'x-playwright-browser': 'chromium',
        ...exposeNetwork && { 'x-playwright-proxy': exposeNetwork },
        ...launchOptions && { 'x-playwright-launch-options': asciiJson(launchOptions) },
        ...headers,
      },
      adaptTransport: (transport, signal) => playwrightServerTransport(transport, exposeNetwork, signal),
    }, 'The endpoint did not respond as a browser server');
    return attachedBrowser(client, { launched: defined({ slowMo, remote: true }) });
  },
  async connectOverCDP(endpoint, options = {}) {
    if (endpoint !== null && typeof endpoint === 'object') ({ wsEndpoint: endpoint = endpoint.endpointURL, ...options } = endpoint);
    if (typeof endpoint !== 'string' || !endpoint.trim()) throw new TypeError('Expected a CDP endpoint URL string');
    const unknown = options === null || typeof options !== 'object' ? [] : Reflect.ownKeys(options).filter(key => !connectOptionNames.has(key));
    if (options === null || typeof options !== 'object' || Array.isArray(options) || unknown.length) {
      throw new TypeError('Unsupported CDP connection option' + (unknown.length ? ': ' + unknown.map(String).join(', ') : ''));
    }
    const { headers, slowMo, artifactsDir, isLocal, noDefaults } = options;
    const client = await openConnection(endpoint, { headers, timeout: options.timeout }, 'CDP endpoint did not respond as a browser-level connection');
    return attachedBrowser(client, { launched: defined({ slowMo, downloadsPath: artifactsDir, remoteFiles: !isLocal }), ownContext: { viewport: null, noDefaults } });
  },
};

const unavailable = name => ({
  name: () => name,
  launch: async () => { throw new Error('bloodwright test does not launch ' + name + '. Run this suite with playwright test'); },
});
/** The value of the `playwright` fixture. */
const playwright = { chromium, firefox: unavailable('firefox'), webkit: unavailable('webkit'), devices, request, selectors, errors };

const connectOptionNames = new Set(['artifactsDir', 'headers', 'isLocal', 'noDefaults', 'slowMo', 'timeout']);

const asciiJson = value => JSON.stringify(value).replace(/[^\0-\x7f]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));

function connectionTimeout() {
  const timeout = attachments.getStore()?.timeout;
  return timeout === undefined ? 30_000 : timeout && Math.max(timeout, 30_000);
}

/** Global setup and teardown run outside any worker. */
let runsGlobalScripts = false;

async function launchClient(options, { profile, startupPage } = {}) {
  const unknown = Object.keys(options).filter(key => !launchOptionNames.has(key));
  if (unknown.length) throw new Error('Unsupported browser launch options: ' + unknown.join(', '));
  const worker = attachments.getStore();
  const settings = { ...worker?.launchDefaults?.(), ...defined(options) };
  const signal = AbortSignal.any([runtime.getStore()?.signal, worker?.controller.signal].filter(Boolean));
  const launch = { ...launchSettings({ launchOptions: settings }), engine: settings.engine, headless: settings.headless, ...defined({ profile }),
    [sandboxOptional]: Boolean(worker) || runsGlobalScripts };
  if (startupPage) launch.args = [...launch.args ?? [], 'about:blank'];
  return { client: logProtocol(await openOutside(launch, signal), settings.logger), settings };
}

/** Opens a browser outside the running test or hook, because later events, such as popups, would stop with it. */
const openOutside = (options, signal) => runtime.exit(() => launchDirect(options, signal));

async function openConnection(endpoint, options, silent) {
  const timeout = operationTimeout(options.timeout);
  if (!timeout) throw new TypeError('CDP connection timeout must be greater than zero');
  const baseTimeout = connectionTimeout();
  const deadline = timeoutSignal(timeout);
  const signal = AbortSignal.any([deadline, runtime.getStore()?.signal, attachments.getStore()?.controller.signal].filter(Boolean));
  let client;
  let probing = false;
  const abort = () => { void client.close(); };
  try {
    const adaptTransport = options.adaptTransport && (transport => options.adaptTransport(transport, signal));
    client = await openOutside({ cdpUrl: endpoint, timeout: baseTimeout && Math.max(baseTimeout, timeout), headers: options.headers, adaptTransport }, signal);
    signal.throwIfAborted();
    signal.addEventListener('abort', abort, { once: true });
    probing = true;
    await client.send('Target.getBrowserContexts');
    signal.throwIfAborted();
  } catch (error) {
    await client?.close();
    if (deadline.aborted) throw new Error('CDP connection timed out after ' + timeout + ' ms');
    signal.throwIfAborted();
    if (probing) throw new Error(silent);
    throw error;
  } finally {
    signal.removeEventListener('abort', abort);
  }
  return client;
}

// A page that the next test takes over keeps its process, and with it most of the memory that earlier tests used. Past
// these limits the next test gets a new page, which costs about 40 ms.
const maxPageUses = 50;
const maxPageHeap = 32 * 2 ** 20;

/** How the runner opens a context it can recycle in a browser on its own connection. */
const contextOpeners = new WeakMap();

/** A browser on its own connection. `ownContext` holds the options of the browser's default context, when that one is used too. */
async function attachedBrowser(client, { launched, ownContext }) {
  const timeout = connectionTimeout();
  const workerBrowsers = attachments.getStore()?.browsers;
  let existing, bound;
  const contexts = new Set();
  const downloads = new Set();
  const state = {};
  let closing;
  const openContext = async (pageOptions, contextOptions) => {
    if (closing) throw new Error('CDP browser connection is closed');
    const settings = { timeout, ...launched, ...defined({ ...runtime.getStore()?.pageOptions, ...pageOptions }) };
    const managed = await createRunnerContext(client, browser, { ...settings, ...contextTimeouts(settings) }, downloads, {
      ...contextOptions, onClosed: context => contexts.delete(context), isDisconnected: () => state.disconnected,
    });
    if (closing) {
      await managed.context.close().catch(() => {});
      throw new Error('CDP browser connection is closed');
    }
    contexts.add(managed.context);
    return managed;
  };
  const browser = createBrowser((pageOptions, ownsPage) => openContext(pageOptions, { ownsPage }).then(({ context }) => context),
    { getClient: () => client, state });
  contextOpeners.set(browser, openContext);
  const { contextReleased } = browser;
  browser.contextReleased = context => {
    contexts.delete(context);
    contextReleased(context);
  };
  browser.bind = async (_title, { host, port, wsPath } = {}) => {
    if (bound) throw new Error('Browser is already bound');
    bound = await listenForClients(client, { host, port, path: wsPath && (wsPath.startsWith('/') ? wsPath : '/' + wsPath) });
    return { endpoint: bound.endpoint };
  };
  browser.unbind = async () => {
    await bound?.close();
    bound = undefined;
  };
  browser.close = options => closing ??= (async () => {
    if (existing) existing.closing = true;
    try {
      await browser.unbind();
      const results = await Promise.allSettled([...contexts].map(context => context.close(options)));
      checkErrors(results.filter(result => result.status === 'rejected').map(result => result.reason));
    } finally {
      await client.close();
      workerBrowsers?.delete(browser);
    }
  })();
  reportBrowserCalls(browser);
  await connected(browser, state, client);
  client.once('disconnect', () => {
    void browser.close().catch(() => {});
  });
  workerBrowsers?.add(browser);
  const own = ownContext && (await client.send('Target.getBrowserContexts')).defaultBrowserContextId;
  if (own) {
    existing = { browserContextId: own };
    const settings = { timeout, ...launched, ...defined({ ...ownContext.noDefaults === undefined && runtime.getStore()?.pageOptions, ...ownContext }) };
    try {
      const { context } = await createRunnerContext(client, browser, { ...settings, ...contextTimeouts(settings) }, downloads, {
        existing, onClosed: context => contexts.delete(context), isDisconnected: () => state.disconnected,
      });
      contexts.add(context);
      browser.contextOpened(context);
    } catch (error) {
      await browser.close().catch(() => {});
      throw error;
    }
  }
  return browser;
}

/** `shared` is set when the worker uses the run's browser, and names the files whose tests need one of their own. */
function execute(jobs, options, slot, shutdown, report, shared) {
  const controller = new AbortController();
  const browsers = new Set();
  return attachments.run({ controller, browsers, timeout: options.timeout },
    () => executeWorker(jobs, options, slot, shutdown, report, shared));
}

async function executeWorker(jobs, options, slot, shutdown, report, shared) {
  if (options.reportsSteps) reportApiCalls(playwright);
  const { workerIndex, parallelIndex } = slot;
  const attached = attachments.getStore();
  const { timeout } = options;
  const browsers = new Map();
  const browserFixtures = new Map();
  const activeDownloads = new Set();
  let recycled = null;
  const targets = [];
  /** The browser that these options launch or connect to. Tests with equal options share one. */
  function targetFor({ headless, channel, launchOptions = {}, connectOptions }, isPrivate = false) {
    const known = targets.find(target => target.isPrivate === isPrivate && target.headless === headless && target.channel === channel
      && isDeepStrictEqual(target.launchOptions, launchOptions) && isDeepStrictEqual(target.connectOptions, connectOptions));
    if (known) return known;
    const target = { isPrivate, headless, channel, launchOptions, connectOptions };
    targets.push(target);
    return target;
  }
  const configured = mergeUse(options.use);
  const configTarget = targetFor({ ...configured, headless: options.headless ?? true });
  function getBrowser(target) {
    if (!browsers.has(target)) {
      const { headless, channel, launchOptions } = target;
      const launch = { ...browserOptions({ ...options, use: { channel, launchOptions } }), headless };
      const client = shared && target === configTarget
        ? Promise.resolve(sharedBrowserClient(launch.timeout))
        : launchDirect(launch, shutdown.signal);
      browsers.set(target, launchOptions.logger ? client.then(client => logProtocol(client, launchOptions.logger)) : client);
    }
    return browsers.get(target);
  }
  attached.launchDefaults = () => ({ ...browserOptions(options), headless: configTarget.headless, ...launchContext(configTarget.launchOptions) });
  const disposeRecycled = async slot => {
    if (!slot) return;
    await slot.ready.catch(() => {});
    await (slot.remote ? slot.remote.close() : slot.client.send('Target.disposeBrowserContext', { browserContextId: slot.browserContextId })).catch(() => {});
  };
  /** Opens the browser of the `browser` fixture. */
  async function openBrowser(target) {
    const { headless, channel, launchOptions, connectOptions } = target;
    if (connectOptions) return target.connection ??= chromium.connect({ ...connectOptions, launchOptions: defined({ ...launchOptions, headless, channel }) });
    const browser = browserFor(target);
    await browser.opened();
    return browser;
  }
  function browserFor(target) {
    if (!browserFixtures.has(target)) {
      const createContext = (pageOptions, ownsPage) => newContext(browser, target, {
        ...(runtime.getStore()?.pageOptions ?? configured), ...pageOptions,
      }, { ownsPage }).then(result => result.context);
      const state = {};
      const browser = createBrowser(createContext, { getClient: () => getBrowser(target), state });
      browser.opened = () => state.opening ??= getBrowser(target).then(client => connected(browser, state, client));
      browser.close = async options => {
        await Promise.allSettled(browser.contexts().map(context => context.close(options)));
        await disposeRecycled(recycled);
        recycled = null;
        await (await getBrowser(target)).close();
      };
      reportBrowserCalls(browser);
      browserFixtures.set(target, browser);
    }
    return browserFixtures.get(target);
  }
  async function newContext(browser, target, pageOptions, contextOptions) {
    const client = await getBrowser(target);
    const settings = { engine: options.engine, executablePath: options.executablePath, ...launchContext(target.launchOptions),
      ...defined(pageOptions), ...contextTimeouts({ timeout, ...pageOptions }) };
    return createRunnerContext(client, browser, settings, activeDownloads, contextOptions);
  }
  let closeError;
  const closeBrowser = async () => {
    attached.controller.abort();
    const slot = recycled;
    recycled = null;
    await disposeRecycled(slot);
    const detached = Promise.allSettled([...attached.browsers].map(browser => browser.close()));
    const closed = await Promise.allSettled([...browsers.values()].map(async browser => {
      const client = await browser.catch(error => {
        if (shutdown.signal.aborted && error !== shutdown.signal.reason) throw error;
      });
      await client?.close();
    }));
    const cleaned = await Promise.allSettled([...activeDownloads].map(downloads => downloads.close()));
    activeDownloads.clear();
    checkErrors([...closed, ...cleaned, ...await detached].filter(result => result.status === 'rejected').map(result => result.reason));
  };
  shutdown.cleanups.push(closeBrowser);
  const workerCache = new Map();
  const configuredFixtures = new Map();
  const workerInstances = [];
  const startedBrowsers = new Set();
  const { config } = options.config;
  const workerInfo = { config, project: options.config.projects[options.projectIndex].project, workerIndex, parallelIndex };
  const started = new Map();
  let isStopped = false; // Set when the worker must not run another test.
  let fatalError, failedSuite;

  async function tearDown(instances, errors, slot, message, info) {
    for (const instance of instances.reverse()) {
      const own = instance.slot;
      const close = () => instance.step ? asStep(info ?? activeTest, instance.step, () => instance.close()) : instance.close();
      try { await withTimeout(close, own ?? slot, own ? fixtureTimeout(instance.title, 'teardown') : message, info); }
      catch (error) { errors.push(error); }
    }
  }

  function testScope(entry, info, collectArtifacts = true) {
    const cache = new Map();
    const instances = [];
    let context, opening, page;
    let managedContext = null;
    let uses = 1;
    const builtIns = new Set();
    /** Sets up a built-in fixture as a step. A browser closes with the worker, and a page with its context. */
    const setUpBuiltIn = async (name, body) => {
      if (builtIns.has(name)) return body();
      builtIns.add(name);
      const title = builtInCalls[name];
      const value = await asStep(info, builtInStep(name), () => name === 'context' && pageOptions.reuseContext ? withoutApiSteps(body) : title ? asApiStep(info, title, body) : body());
      if (name !== 'request') (name === 'browser' ? workerInstances : instances).push({ step: builtInStep(name), close: name === 'context' ? closeContext : () => {} });
      return value;
    };
    let closing, teardownErrors = [];
    /** Closes the context, or keeps it for the next test. */
    const releaseContext = async () => {
      if (teardownErrors.length === 0 && ['skipped', info.expectedStatus].includes(info.status) && !shutdown.signal.aborted && managedContext?.canReuse() && !recycled) {
        fixtureBrowser.contextReleased(managedContext.context);
        const slot = managedContext.reuse();
        void slot.ready.catch(() => {});
        recycled = { ...slot, reuse: true, browserContextId: managedContext.browserContextId, client: managedContext.client, remote: managedContext.remote, target, pageOptions };
        return;
      }
      if (!pageOptions.reuseContext && teardownErrors.length === 0 && info.status === 'passed' && !shutdown.signal.aborted && managedContext?.canRecycle() && !recycled && uses < maxPageUses) {
        const primary = managedContext.getPrimary();
        const desc = primary.recycleDescriptor();
        primary.dispose();
        fixtureBrowser.contextReleased(managedContext.context);
        const ready = Page.resetForRecycle(
          managedContext.client, managedContext.browserContextId,
          desc.targetId, desc.sessionId, desc.frameId, desc.origins, { maxHeap: maxPageHeap },
        );
        void ready.catch(() => {});
        recycled = {
          browserContextId: managedContext.browserContextId,
          client: managedContext.client,
          remote: managedContext.remote,
          target,
          pageOptions,
          ...desc,
          ready,
          uses,
        };
        return;
      }
      await context?.close();
    };
    const closeContext = () => closing ??= runtime.exit(async () => {
      if (artifacts && context) await withoutApiSteps(() => artifacts.screenshots(context, info.isFailure() || teardownErrors.length > 0));
      if (pageOptions.reuseContext) return withoutApiSteps(releaseContext);
      return asApiStep(info, 'Close context', releaseContext);
    });

    const pageOptions = { timeout: info.timeout, ...mergeUse(options.use, entry.groups.map(group => group.options)) };
    const { screenshot, trace, video } = pageOptions;
    const artifacts = collectArtifacts && (screenshot || trace || video)
      ? testArtifacts(info, screenshot, options.cliTrace ?? trace, video) : undefined;
    const baseOptions = { ...optionDefaults, ...pageOptions };
    for (const key of artifactOptions) delete pageOptions[key];
    const fixtureOptions = new Map(entry.groups.flatMap(group => [...group.fixtureOptions]));
    selectors.setTestIdAttribute(pageOptions.testIdAttribute || 'data-testid');
    const headless = options.cliHeadless ?? pageOptions.headless ?? pageOptions.launchOptions?.headless ?? true;
    const target = targetFor({ ...pageOptions, headless }, Boolean(shared?.privateFiles.has(entry.file)));
    let fixtureBrowser;
    function getContext(browserFixture) {
      if (opening) return opening;
      const value = runtime.getStore().withoutDeadline(() => runtime.exit(async () => {
        shutdown.signal.throwIfAborted();
        const recyclableOpts = !artifacts?.recordVideo && (canRecycleOptions(pageOptions) || canReuseOptions(pageOptions));
        const isConnected = target.connectOptions && browserFixture === await target.connection;
        if ((isConnected || browserFixture === browserFor(target)) && recyclableOpts) {
          fixtureBrowser = browserFixture;
          const open = async contextOptions => {
            managedContext = isConnected ? await contextOpeners.get(browserFixture)(pageOptions, contextOptions)
              : await newContext(browserFixture, target, pageOptions, contextOptions);
            browserFixture.contextOpened(managedContext.context);
            return context = managedContext.context;
          };
          const slot = recycled;
          recycled = null;
          const fits = slot && slot.target === target && (slot.reuse ? sameReuseOptions(slot, pageOptions)
            : !pageOptions.reuseContext && sameEmulationOptions(slot.pageOptions, pageOptions));
          if (fits) {
            try {
              uses = (slot.uses ?? 0) + 1;
              return await open({ slot });
            } catch {
              uses = 1;
              void disposeRecycled(slot);
            }
          } else if (slot) void disposeRecycled(slot);
          return open();
        }
        return context = await browserFixture.newContext(artifacts?.recordVideo ? { ...pageOptions, recordVideo: artifacts.recordVideo } : pageOptions);
      }));
      return opening = artifacts ? value.then(async context => {
        await artifacts.context(context);
        return context;
      }) : value;
    }

    async function resolveFixture(name, fixtures, chain = [], worker = false) {
      const previous = chain.at(-1);
      const definition = previous?.name === name ? previous.definition.inherited : fixtures.get(name);
      runtime.getStore().signal.throwIfAborted();
      if (!definition) {
        if (worker && (builtInOptions.has(name) || ['request', 'context', 'page'].includes(name)) && !workerBuiltIns.has(name)) {
          throw new Error('Worker fixture cannot depend on test fixture: ' + name);
        }
        if (name === 'playwright') return { instance: playwright, value: playwright };
        if (name === 'browserName' || builtInOptions.has(name)) {
          const value = name === 'headless' ? headless : name === 'browserName'
            ? baseOptions.browserName ?? baseOptions.defaultBrowserType : baseOptions[name];
          return { instance: value, value };
        }
        if (name === 'browser') {
          const open = () => runtime.getStore().withoutDeadline(() => runtime.exit(() => openBrowser(target)));
          const browserValue = await (startedBrowsers.has(target) ? open() : setUpBuiltIn('browser', open));
          startedBrowsers.add(target);
          return { instance: browserValue, value: browserValue };
        }
        if (name === 'request' || name === 'context') {
          if (chain.some(item => item.definition === name)) {
            throw new Error('Fixture dependency cycle: ' + [...chain.map(item => item.name), name].join(' -> '));
          }
          for (const option of builtInOptions) {
            if (artifactOptions.includes(option)) continue;
            if (!fixtures.has(option)) continue;
            pageOptions[option] = (await resolveFixture(option, fixtures, [...chain, { name, definition: name }])).value;
          }
          if (fixtures.has('contextOptions')) Object.assign(pageOptions, { ...pageOptions.contextOptions, ...pageOptions });
          if (name === 'context') selectors.setTestIdAttribute(pageOptions.testIdAttribute || 'data-testid');
        }
        if (name === 'request') {
          let instance = cache.get('request');
          if (!instance) {
            const { baseURL, extraHTTPHeaders, storageState, userAgent, ignoreHTTPSErrors, httpCredentials, proxy, clientCertificates } = pageOptions;
            const value = createRequestContext({ baseURL, extraHTTPHeaders, storageState, userAgent, ignoreHTTPSErrors, httpCredentials, proxy, clientCertificates }, () => runtime.getStore()?.signal);
            instance = { value, step: builtInStep('request'), close: async () => (await value.catch(() => {}))?.dispose() };
            if (artifacts) instance.value = value.then(async request => {
              await artifacts.request(request);
              return request;
            });
            cache.set('request', instance);
            instances.push(instance);
          }
          return { instance, value: await setUpBuiltIn('request', () => instance.value) };
        }
        if (name === 'context' || name === 'page') {
          if (name === 'context') {
            const { value } = await resolveFixture('browser', fixtures, chain);
            const base = await setUpBuiltIn('context', () => getContext(value));
            return { instance: base, value: base };
          }
          const { value } = await resolveFixture('context', fixtures, chain);
          const kept = pageOptions.reuseContext && value.pages()[0];
          page ??= await setUpBuiltIn('page', () => kept || runtime.getStore().withoutDeadline(() => runtime.exit(() => value.newPage())));
          return { instance: page, value: page };
        }
        if (previous?.name === name) {
          throw new Error('Fixture dependency cycle: ' + [...chain.map(item => item.name), name].join(' -> '));
        }
        throw new Error('Unknown fixture: ' + name);
      }
      if (worker && definition.scope !== 'worker') throw new Error('Worker fixture cannot depend on test fixture: ' + name);
      const override = fixtureOptions.get(definition.optionKey);
      if (override?.value !== undefined) return { instance: override, value: override.value };
      if (definition.configurable && options.use?.[name] !== undefined) {
        if (!configuredFixtures.has(name)) configuredFixtures.set(name, { instance: {}, value: options.use[name] });
        return configuredFixtures.get(name);
      }
      if (chain.some(item => item.definition === definition)) {
        throw new Error('Fixture dependency cycle: ' + [...chain.map(item => item.name), name].join(' -> '));
      }
      const isWorker = definition.scope === 'worker';
      const dependencies = [];
      const args = [];
      const names = fixtureNames(definition.setup);
      if (!names) throw new Error('Fixture setup must destructure its dependencies: ' + name);
      for (const dep of names) {
        const { instance, value } = await resolveFixture(dep, fixtures, [...chain, { name, definition }], isWorker);
        dependencies.push(instance);
        args.push([dep, value]);
      }
      runtime.getStore().signal.throwIfAborted();
      const table = isWorker ? workerCache : cache;
      let entries = table.get(definition);
      if (!entries) table.set(definition, entries = []);
      let instance = entries.find(record => record.dependencies.every((dep, index) => dep === dependencies[index]))?.instance;
      if (!instance) {
        const start = () => {
          instance = startFixture(name, definition.setup, Object.fromEntries(args), isWorker ? { ...workerInfo } : info);
          entries.push({ dependencies, instance });
          (isWorker ? workerInstances : instances).push(instance);
          instance.step = definition.step;
          return definition.step ? asStep(info, definition.step, () => instance.value) : instance.value;
        };
        if (definition.timeout === undefined && !isWorker) await start();
        else {
          const outer = runtime.getStore();
          const slot = { timeout: definition.timeout ?? timeout, elapsed: 0 };
          await outer.withoutDeadline(() => withTimeout(() => {
            runtime.getStore().pageOptions = pageOptions;
            const value = start();
            Object.assign(instance, { slot, title: definition.title });
            return value;
          }, slot, fixtureTimeout(definition.title, 'setup'), info));
          instance.enter(outer);
        }
      }
      return { instance, value: await instance.value };
    }

    return {
      async auto(scope, fixtures = entry.fixtures) {
        runtime.getStore().pageOptions = pageOptions;
        for (const [name, definition] of fixtures) {
          if (definition.scope === scope && definition.auto) await resolveFixture(name, fixtures);
        }
      },
      async invoke(callback, fixtures = entry.fixtures, onReady) {
        runtime.getStore().pageOptions = pageOptions;
        const args = [];
        const names = fixtureNames(callback) ?? [...new Set(['page', 'isMobile', 'browserName', 'javaScriptEnabled',
          'baseURL', 'request', ...fixtures.keys()])];
        for (const name of names) args.push([name, (await resolveFixture(name, fixtures)).value]);
        runtime.getStore().signal.throwIfAborted();
        onReady?.();
        return callback(Object.fromEntries(args), info);
      },
      async close(errors, slot) {
        teardownErrors = errors;
        await tearDown(instances, errors, slot, testTimeout(' while tearing down fixtures'), info);
        await opening?.catch(() => {});
        if (closing) await closing.catch(() => {});
        else if (context) await closeContext().catch(error => errors.push(error));
        if (artifacts) await artifacts.finish(info.isFailure() || errors.length > 0).catch(error => errors.push(error));
      },
    };
  }

  function callbackFixtures(entry, fixtures) {
    return fixtures === entry.fixtures || !fixtures.size ? entry.fixtures : new Map([...fixtures, ...entry.fixtures]);
  }

  function invokeHook(scope, entry, { callback, fixtures }) {
    return scope.invoke(callback, callbackFixtures(entry, fixtures));
  }

  function needsOnlyWorkerFixtures({ callback, fixtures }, entry) {
    const available = callbackFixtures(entry, fixtures);
    return fixtureNames(callback)?.every(name => (available.get(name)?.scope ?? (workerBuiltIns.has(name) ? 'worker' : 'test')) === 'worker') ?? false;
  }

  /** The hooks of a suite for `kind`, after its conditional annotations, which run once when worker fixtures decide them. */
  function hooksOf(entry, group, kind) {
    const modifiers = group.modifiers.filter(modifier => kind === (needsOnlyWorkerFixtures(modifier, entry) ? 'beforeAll' : 'beforeEach'));
    return [...modifiers.map(modifier => async scope => {
      const info = activeTestInfo();
      const condition = await invokeHook(scope, entry, modifier);
      info.modify(modifier.type, modifier.location, [Boolean(condition), modifier.description]);
    }), ...group.hooks[kind].map(hook => scope => asStep(activeTestInfo(), { title: hook.title, category: 'hook', location: hook.location },
      () => invokeHook(scope, entry, hook)))];
  }

  async function allHooks(entry, info, group, kind) {
    const hooks = hooksOf(entry, group, kind);
    if (!hooks.length) return true;
    const scope = testScope(entry, info, false);
    const slot = { timeout, elapsed: 0 };
    let passed = true;
    for (const hook of hooks) {
      const error = await attempt(info, () => hook(scope), { timeout, elapsed: 0 }, hookTimeout(kind));
      if (error) passed = false;
      if (error instanceof SkipTest) break;
      if (error && kind === 'beforeAll') failedSuite ??= group;
    }
    const errors = [];
    await scope.close(errors, slot);
    for (const error of errors) info.record(error);
    return passed && !errors.length;
  }

  /** Runs one phase of a test. Records its error in `info` and returns it. */
  async function attempt(info, fn, slot, message) {
    try { await withTimeout(fn, slot, message, info); }
    catch (error) {
      info.record(error);
      return error ?? new Error(String(error));
    }
  }

  async function setUpSuites(entry, info, scope) {
    const { groups } = entry;
    const failed = await attempt(info, async () => {
      await scope.auto('worker');
      for (const group of groups) {
        for (const kind of hookNames) {
          for (const hook of group.hooks[kind]) {
            if (hook.fixtures !== entry.fixtures) await scope.auto('worker', callbackFixtures(entry, hook.fixtures));
          }
        }
      }
    }, { timeout, elapsed: 0 }, testTimeout(' while setting up worker fixtures'));
    if (failed) return false;
    for (const group of groups) {
      if (started.has(group)) continue;
      const annotations = [];
      started.set(group, annotations);
      const known = new Set(info.annotations);
      const passed = await allHooks(entry, info, group, 'beforeAll');
      annotations.push(...info.annotations.filter(annotation => !known.has(annotation)));
      if (!passed) return false;
    }
    return true;
  }

  async function run(entry, info) {
    const { groups, body } = entry;
    const scope = testScope(entry, info);
    const before = info.steps?.begin({ title: 'Before Hooks', category: 'hook' });
    const isSetUp = await setUpSuites(entry, info, scope);
    if (isSetUp) {
      let phase = '';
      await attempt(info, async signal => {
        await scope.auto('test');
        let failed = false;
        phase = ' while running "beforeEach" hook';
        for (const hook of groups.flatMap(group => hooksOf(entry, group, 'beforeEach'))) {
          try { await hook(scope); }
          catch (error) {
            if (signal.aborted) throw error;
            info.record(error);
            failed = true;
            if (error instanceof SkipTest) break;
          }
          signal.throwIfAborted();
        }
        phase = '';
        if (failed) throw recorded;
        await scope.invoke(body, undefined, before?.end);
      }, info.slot, timeout => testTimeout(phase)(timeout));
    }
    before?.end(info.failure);
    info.duration = Math.trunc(info.slot.elapsed);
    const after = info.steps?.begin({ title: 'After Hooks', category: 'hook' });
    const slot = { timeout: timeout && info.timeout && Math.max(timeout, info.timeout), elapsed: 0 };
    if (isSetUp) {
      for (const hook of groups.toReversed().flatMap(group => hooksOf(entry, group, 'afterEach'))) {
        if (exhausted(slot)) break;
        if (await attempt(info, () => hook(scope), slot, testTimeout(' while running "afterEach" hook')) instanceof SkipTest) break;
      }
    }
    const errors = [];
    await scope.close(errors, slot);
    for (const error of errors) info.record(error);
    if (info.errors.length) await attachErrorContext(info);
    info.duration += Math.trunc(slot.elapsed);
    return after;
  }
  /** Attaches a description of the failure, as Playwright does. */
  async function attachErrorContext(info) {
    const { buildErrorContext } = await import('./reporters/error-context.js');
    const content = buildErrorContext(info);
    if (!content) return;
    const path = info.outputPath('error-context.md');
    await mkdir(info.outputDir, { recursive: true });
    await writeFile(path, content);
    info.addAttachment({ name: 'error-context', contentType: 'text/markdown', path }, null);
  }
  /** Ends the suites of `groups` that `isOver` selects, inner ones first. */
  async function endSuites(entry, info, isOver) {
    for (const group of entry.groups.toReversed()) {
      if (!started.has(group) || !isOver(group)) continue;
      started.delete(group);
      await allHooks(entry, info, group, 'afterAll');
    }
  }

  /** Runs a test once, and ends the suites that `next` is not in. A failure also cleans up the whole worker. */
  async function runTest({ entry, ...details }, next) {
    const configuration = Object.assign({}, ...entry.groups.map(group => group.configuration));
    const info = new TestInfo(entry, { config: options.config, projectIndex: options.projectIndex, workerIndex, parallelIndex,
      timeout: configuration.timeout ?? timeout }, details);
    for (const group of entry.groups) for (const annotation of started.get(group) ?? []) info.annotate(annotation);
    report.testBegin({ testId: info.testId, startTime: Date.now() });
    if (options.reportsSteps) {
      const send = Object.fromEntries(['stepBegin', 'stepEnd', 'attach'].map(type => [type, message => report[type]({ testId: info.testId, ...message })]));
      info.reportSteps(new StepLog(send, serializeError));
    }
    const isNext = group => next?.entry.groups.includes(group) ?? false;
    const isSkipped = info.expectedStatus === 'skipped';
    if (isSkipped) info.status = 'skipped';
    if (!isSkipped || !next || entry.groups.some(group => started.has(group) && !isNext(group) && group.hooks.afterAll.length)) {
      activeTest = info;
      setCurrentTestInfo(info);
      let after;
      try {
        if (!isSkipped) {
          if (existsSync(info.outputDir)) await rm(info.outputDir, { recursive: true, force: true });
          after = await run(entry, info);
          // A rejection that nothing handles surfaces only after pending promises settle.
          await settled();
        }
        await endSuites(entry, info, group => !isNext(group) || info.isFailure());
        isStopped ||= info.isFailure() || info.hasStrayError;
        if (isStopped) {
          await endSuites(entry, info, () => true);
          after?.end();
          const errors = [];
          const cleanup = info.steps?.begin({ title: 'Worker Cleanup', category: 'hook' });
          await tearDown(workerInstances.splice(0), errors, { timeout, elapsed: 0 }, workerTimeout);
          cleanup?.end(errors[0]);
          for (const error of errors) info.record(error);
        }
        after?.end();
      } finally {
        setCurrentTestInfo(undefined);
        activeTest = undefined;
      }
    }
    report.testEnd({ testId: info.testId, duration: info.duration, status: info.status, expectedStatus: info.expectedStatus,
      errors: info.errors, annotations: info.annotations, attachments: info.steps ? [] : info.attachments, timeout: info.timeout, canRetry: info.canRetry });
    const { preserveOutput } = config;
    if (preserveOutput === 'never' || preserveOutput === 'failures-only' && !info.isFailure()) {
      await rm(info.outputDir, { recursive: true, force: true });
    }
  }

  timerHook.enable();
  const release = containStrayErrors(error => {
    fatalError ??= serializeError(error);
    isStopped = true;
  });
  slot.interrupt = () => {
    isStopped = true;
    failPhase?.(new Interruption());
  };
  const errors = [];
  try {
    for await (const tests of jobs) {
      let index = 0;
      for (; index < tests.length && !isStopped; index++) await runTest(tests[index], tests[index + 1]);
      await settled();
      const failedSetup = tests.slice(index).filter(({ entry }) => entry.groups.includes(failedSuite)).map(({ testId }) => testId);
      report.done({ errors: fatalError ? [fatalError] : [], failedSetup, isStopped });
      fatalError = undefined;
    }
    await tearDown(workerInstances, errors, { timeout, elapsed: 0 }, workerTimeout);
  } finally {
    timerHook.disable();
    try { await closeBrowser(); }
    catch (error) { errors.push(new Error('Browser teardown failed: ' + closeErrorText(error).replace(/\s*\n\s*/g, ' '))); }
    await settled();
    release();
  }
  return [...(fatalError ? [fatalError] : []), ...errors.map(serializeError)];
}

const builtInCalls = { browser: 'Launch browser', context: 'Create context', request: 'Create request context' };
const builtInStep = name => ({ title: 'Fixture "' + name + '"', category: 'fixture' });

const workerFlag = '--bloodwright-test-worker';
const workerFile = fileURLToPath(new URL('./runner-worker-process.js', import.meta.url));

async function workerExitedWithin(child, timeout) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return true;
  try {
    await once(child, 'exit', { signal: timeoutSignal(timeout) });
    return true;
  } catch (error) {
    if (error.name === 'AbortError') return false;
    throw error;
  }
}

/** Starts a worker process. `env` is the environment it inherited. */
function forkWorker() {
  const env = { ...process.env };
  const child = fork(workerFile, [workerFlag], { execArgv: [], env });
  // An early spawn failure also fails the first send.
  child.on('error', () => {});
  return { child, env };
}

/** Jobs that reach a worker one at a time. */
class JobQueue {
  #waiting = [];
  #wake = Promise.withResolvers();
  push(tests) {
    this.#waiting.push(tests);
    this.#wake.resolve();
  }
  close() { this.push(undefined); }
  async *[Symbol.asyncIterator]() {
    for (;;) {
      while (!this.#waiting.length) {
        await this.#wake.promise;
        this.#wake = Promise.withResolvers();
      }
      const tests = this.#waiting.shift();
      if (!tests) return;
      yield tests;
    }
  }
}

const changedEnv = before => Object.fromEntries([...new Set([...Object.keys(before), ...Object.keys(process.env)])]
  .filter(key => before[key] !== process.env[key]).map(key => [key, process.env[key] ?? null]));
function applyEnv(env) {
  for (const [key, value] of Object.entries(env)) {
    if (value === null) delete process.env[key];
    else process.env[key] = value;
  }
}

const jobTest = test => ({ testId: test.id, tags: test.tags, retry: test.results.length, repeatEachIndex: test.repeatEachIndex,
  annotations: [...test.entry.annotations, ...test.planAnnotations] });

/** What a worker of one project needs from the resolved config and the command line. */
function workerOptions({ cliHeadless, ...options }, config, projectIndex) {
  const { expect, project: { use, timeout } } = config.projects[projectIndex];
  return { ...options, use, cliHeadless, config, projectIndex, timeout,
    headless: cliHeadless ?? use.headless ?? use.launchOptions?.headless,
    expect: { timeout: expect.timeout === undefined ? undefined : operationTimeout(expect.timeout), toPass: expect.toPass } };
}

const eventTypes = ['stepBegin', 'stepEnd', 'attach', 'stdOut', 'stdErr'];
const packAttachment = ({ body, ...attachment }) => ({ ...attachment, body: body && Buffer.from(body).toString('base64') });
const packChunk = chunk => typeof chunk === 'string' ? { text: chunk } : { buffer: Buffer.from(chunk).toString('base64') };

// Node prints these when it loads TypeScript, which Playwright compiles itself.
const typeScriptWarning = /^\(node:\d+\) ExperimentalWarning: (Type Stripping|stripTypeScriptTypes) /;

/** Sends what tests print to `report`, except what reporters print. Returns a function that stops it. */
function captureOutput(report) {
  const restore = [['stdout', 'stdOut'], ['stderr', 'stdErr']].map(([name, type]) => {
    const stream = process[name];
    const { write } = stream;
    stream.write = (chunk, encoding, callback) => {
      if (isReporting() || typeScriptWarning.test(chunk)) return write.call(stream, chunk, encoding, callback);
      const isText = typeof chunk === 'string' && !['hex', 'base64', 'base64url', 'latin1', 'binary', 'ucs2', 'utf16le'].includes(encoding);
      report[type]({ chunk: isText || typeof chunk !== 'string' ? chunk : Buffer.from(chunk, encoding) });
      (typeof encoding === 'function' ? encoding : callback)?.();
      return true;
    };
    return () => { stream.write = write; };
  });
  return () => { for (const undo of restore) undo(); };
}

/** Runs the first jobs of a single-worker run in this process, which already loaded the test files. */
class LocalWorker {
  #jobs = new JobQueue();
  #listener;
  #done;
  #finished;
  #env = { ...process.env };
  #stopping;
  #release;

  constructor({ project, parallelIndex, workerIndex, options, env, shutdown }) {
    Object.assign(this, { project, workerIndex, parallelIndex });
    applyEnv({ ...env, TEST_WORKER_INDEX: String(workerIndex), TEST_PARALLEL_INDEX: String(parallelIndex) });
    this.startEnv = { ...process.env };
    const report = {
      testBegin: message => this.#listener.testBegin(message),
      testEnd: message => this.#listener.testEnd(message),
      ...Object.fromEntries(eventTypes.map(type => [type, message => this.#listener[type](message)])),
      done: message => this.#done.resolve(message),
    };
    const { config, ...rest } = options;
    if (rest.capturesOutput) this.#release = captureOutput(report);
    const own = workerOptions(rest, config, project.index);
    this.#finished = assertions.run(own.expect, () => execute(this.#jobs, own, this, shutdown, report));
    this.#finished.catch(error => this.#done?.reject(error));
  }
  run(job, listener) {
    this.#listener = listener;
    this.#done = Promise.withResolvers();
    this.#jobs.push(job.tests.map(test => ({ ...jobTest(test), entry: test.entry })));
    return this.#done.promise;
  }
  stop() {
    return this.#stopping ??= (async () => {
      this.interrupt();
      this.#jobs.close();
      const errors = await this.#finished.finally(() => this.#release?.());
      const env = changedEnv(this.startEnv);
      applyEnv(changedEnvBack(this.#env));
      return { errors, env };
    })();
  }
}
const changedEnvBack = before => Object.fromEntries(Object.keys(changedEnv(before)).map(key => [key, before[key] ?? null]));

/** Runs jobs in a process of its own. */
class ForkedWorker {
  #child;
  #listener;
  #done;
  #exited = Promise.withResolvers();
  #stopping;
  #result = {};

  constructor({ child, project, parallelIndex, workerIndex, start, shutdown, sharing }) {
    this.lostBrowser = false;
    Object.assign(this, { project, workerIndex, parallelIndex });
    this.#child = child;
    sharing?.serve(child, () => { this.lostBrowser = true; });
    shutdown.cleanups.push(async signal => {
      if (child.connected) child.send({ type: 'shutdown', signal }, () => {});
      if (await workerExitedWithin(child, 2500)) return;
      child.kill('SIGKILL');
      if (!await workerExitedWithin(child, 500)) throw new Error('Test worker did not exit: ' + child.pid);
    });
    child.on('message', message => {
      switch (message.type) {
        case 'testBegin': case 'stepBegin': case 'stepEnd': return this.#listener[message.type](message);
        case 'stdOut': case 'stdErr':
          return this.#listener?.[message.type]({ chunk: message.text ?? Buffer.from(message.buffer, 'base64') });
        case 'attach':
          if (message.attachment.body !== undefined) message.attachment.body = Buffer.from(message.attachment.body, 'base64');
          return this.#listener.attach(message);
        case 'testEnd':
          for (const attachment of message.attachments) if (attachment.body !== undefined) attachment.body = Buffer.from(attachment.body, 'base64');
          return this.#listener.testEnd(message);
        case 'done': return this.#done.resolve(message);
        case 'sandboxOff': return warnSandboxOff();
        case 'stopped': this.#result = message;
      }
    });
    child.once('error', error => this.#exit({ message: 'Error: ' + error.message }));
    child.once('exit', (code, signal) => this.#exit({ message: 'Error: worker process exited unexpectedly (code=' + code + ', signal=' + signal + ')' }));
    this.#send({ type: 'start', ...start });
  }
  #send(message) { if (this.#child.connected) this.#child.send(message, () => {}); }
  #exit(error) {
    this.exited = true;
    this.#done?.resolve(this.#stopping ? { isStopped: true } : { exitError: error });
    this.#exited.resolve();
  }
  run(job, listener) {
    this.#listener = listener;
    this.#done = Promise.withResolvers();
    if (this.exited) this.#exit({ message: 'Error: worker process exited unexpectedly' });
    this.#send({ type: 'run', file: job.file, tests: job.tests.map(test => ({ ...jobTest(test), key: test.entry.id })) });
    return this.#done.promise;
  }
  stop() {
    return this.#stopping ??= (async () => {
      this.#send({ type: 'stop' });
      await this.#exited.promise;
      return this.#result;
    })();
  }
}

async function workerMain() {
  const jobs = new JobQueue();
  const slot = {};
  const { promise: started, resolve: start } = Promise.withResolvers();
  process.on('message', message => {
    if (message?.type === 'start') start(message);
    else if (message?.type === 'run') jobs.push(message);
    else if (message?.type === 'stop') {
      slot.interrupt?.();
      jobs.close();
    }
  });
  process.once('disconnect', () => process.kill(process.pid, 'SIGTERM'));
  const send = message => process.connected && process.send(message, () => {});
  onSandboxOff(() => send({ type: 'sandboxOff' }));
  const { config: packed, options, projectIndex, knownFiles, privateFiles, env, ...indexes } = await started;
  const shared = privateFiles && { privateFiles: new Set(privateFiles) };
  Object.assign(slot, indexes);
  await withSignalCleanup(async shutdown => {
    applyEnv({ ...env, TEST_WORKER_INDEX: String(slot.workerIndex), TEST_PARALLEL_INDEX: String(slot.parallelIndex) });
    const before = { ...process.env };
    const config = await decodeConfig(packed);
    const roots = createSpecRoots(knownFiles, config.config.rootDir);
    const loaded = new Map();
    async function* loadedJobs() {
      for await (const { file, tests } of jobs) {
        if (!loaded.has(file)) {
          try { loaded.set(file, new Map((await collectSpecs([file], roots)).map(entry => [entry.id, entry]))); }
          catch (error) {
            send({ type: 'done', errors: [serializeError(error)], isStopped: true });
            continue;
          }
        }
        const found = tests.map(({ key, ...test }) => ({ ...test, entry: loaded.get(file).get(key) }));
        if (found.every(({ entry }) => entry)) yield found;
        else send({ type: 'done', errors: [{ message: 'Error: Test not found in the worker process. Make sure test title does not change.' }], isStopped: true });
      }
    }
    const own = workerOptions(options, config, projectIndex);
    const report = {
      testBegin: message => send({ type: 'testBegin', ...message }),
      testEnd: message => send({ type: 'testEnd', ...message, attachments: message.attachments.map(packAttachment) }),
      stepBegin: message => send({ type: 'stepBegin', ...message }),
      stepEnd: message => send({ type: 'stepEnd', ...message }),
      attach: message => send({ type: 'attach', ...message, attachment: packAttachment(message.attachment) }),
      stdOut: ({ chunk }) => send({ type: 'stdOut', ...packChunk(chunk) }),
      stdErr: ({ chunk }) => send({ type: 'stdErr', ...packChunk(chunk) }),
      done: message => send({ type: 'done', ...message }),
    };
    if (options.capturesOutput) captureOutput(report);
    const errors = await assertions.run(own.expect, () => execute(loadedJobs(), own, slot, shutdown, report, shared))
      .catch(error => [serializeError(error)]);
    if (shutdown.signal.aborted || !process.connected) return;
    await new Promise(resolve => process.send({ type: 'stopped', errors, env: changedEnv(before) }, resolve));
    process.removeAllListeners('disconnect');
    process.disconnect();
  }, true);
}

/** Runs tests and reports them. `error` is the first error outside any test, which the report also has. */
export function runSuite(paths = [], options = {}) {
  return withSignalCleanup(shutdown => run(paths, options, shutdown)).finally(() => configureLoader({ active: false }));
}

/** Merges the blob reports in `dir` into the reports of `reporter`, as `playwright merge-reports` does. */
export async function mergeReports(dir = '.', { config: configPath, reporter } = {}) {
  const folder = resolve(dir);
  const stats = await stat(folder).catch(() => undefined);
  if (!stats) throw new Error('Directory does not exist: ' + folder);
  if (!stats.isDirectory()) throw new Error('"' + folder + '" is not a directory');
  const loaded = configPath ? await loadConfig(configPath) : { config: {}, root: process.cwd() };
  const resolved = resolveConfig(loaded);
  const reporters = await createMergeReporters(resolved.configDir, reporter ?? resolved.config.reporter, path => importDefault(path, 'class'));
  const { createMergedReport } = await import('./reporters/merge.js');
  return createMergedReport(reporters, folder, resolved.config, configPath && resolved.config.rootDir);
}

export async function runTests(paths, options) {
  const { error, ...result } = await runSuite(paths, options);
  if (error) throw error;
  return result;
}

const titlePattern = value => {
  const literal = typeof value === 'string' && /^\/(.*)\/([a-z]*)$/.exec(value);
  return literal ? new RegExp(literal[1], literal[2]) : typeof value === 'string' ? new RegExp(value, 'i') : new RegExp(value);
};
/** Whether `patterns` match the project, file, suites, title and tags of a test. */
function titleFilter(patterns, project, file, tags) {
  const matchers = [patterns].flat().map(titlePattern);
  return entry => matchers.some(matcher => {
    matcher.lastIndex = 0;
    return matcher.test(['', project, file(entry), ...tags, ...entry.grepPath].join(' '));
  });
}

/** Finds the test files of each project that runs: the selected ones, and the setups and teardowns they need. */
async function findFiles(projects, filters, paths, configured) {
  const filesOf = createFileFinder();
  const found = new Map();
  const given = await filters?.resolvePaths() ?? [];
  const isOutside = path => projects.every(({ project }) => relative(project.testDir, path).startsWith('..'));
  // Without a config, a path outside the working directory is the place to search.
  const searched = configured || !given.length || !given.every(isOutside) || given.length < paths.length;
  for (const project of projects) {
    let files = searched ? (await filesOf(project)).filter(file => !filters || filters.matchesFile(file)) : [];
    if (!configured) {
      for (const path of given) {
        if (statSync(path).isFile()) files.push(path);
        else if (isOutside(path)) files.push(...(await filesOf({ ...project, project: { ...project.project, testDir: path } })));
      }
      files = [...new Set(files)];
    }
    found.set(project, files);
  }
  for (const [project, kind] of projectClosure(projects)) if (kind === 'dependency') found.set(project, await filesOf(project));
  return found;
}

/** Builds the tree of tests to run, and applies `only`, filters, a reporter's changes, and the shard. */
async function planTests({ resolved, projects, files, filters, options, reporter, configured }) {
  const { config } = resolved;
  const known = [...new Set([...files.values()].flat())];
  const discovered = await collect(known, config.rootDir);
  const fileTitle = entry => relative(config.rootDir, entry.file);
  const build = (project, cases, repeatEach) => projectSuite(project, cases, { rootDir: config.rootDir, tags: config.tags, splitFiles: !configured && !resolved.choosesWorkers, repeatEach });
  const casesOf = project => {
    const { name, grep, grepInvert } = project.project;
    const wanted = titleFilter(grep, name, fileTitle, config.tags);
    const unwanted = grepInvert ? titleFilter(grepInvert, name, fileTitle, config.tags) : () => false;
    const own = new Set(files.get(project));
    return discovered.filter(entry => own.has(entry.file) && wanted(entry) && !unwanted(entry));
  };
  const affected = options.onlyChanged && await filesAffectedBy(await changedFiles(options.onlyChanged, resolved.configDir), known);
  const selected = new Map(projects.map(project => {
    const { name } = project.project;
    const wanted = options.grep === undefined ? () => true : titleFilter(options.grep, name, fileTitle, config.tags);
    const unwanted = options.grepInvert === undefined ? () => false : titleFilter(options.grepInvert, name, fileTitle, config.tags);
    return [project, casesOf(project).filter(entry => (!filters || filters.matchesTest(entry) || !configured && filters.matchesFile(entry.file))
      && wanted(entry) && !unwanted(entry) && (!affected || affected.has(entry.file)) && options.testFilters.every(filter => filter(entry, name)))];
  }));
  const focused = [...selected.values()].flat().filter(entry => entry.focused);
  if (focused.length && config.forbidOnly) {
    throw new Error('test.only and test.describe.only are forbidden:\n' + focused.map(({ name }) => '  ' + name).join('\n'));
  }
  if (focused.length && !options.list) for (const [project, cases] of selected) selected.set(project, cases.filter(entry => entry.focused));
  const closure = projectClosure(projects, project => selected.get(project).length > 0);
  const root = new Suite('', 'root');
  const fixed = new Map();
  for (const [project, kind] of closure) {
    if (kind === 'top-level') root.add(build(project, selected.get(project), resolved.repeatEach ?? project.project.repeatEach));
    else fixed.set(project, build(project, casesOf(project), project.project.repeatEach));
  }
  for (const suite of fixed.values()) root.add(suite, true);
  const plan = new TestPlan(root, new Set(fixed.values()));
  await reporter.preprocess({ config, suite: root, testRun: plan });
  const { skipsSharding } = plan.close();
  for (const suite of fixed.values()) root.detach(suite);
  const count = root.allTests().length;
  const suiteProject = suite => resolved.projects.find(({ project }) => project === suite.project());
  if (config.shard && !skipsSharding) {
    const jobs = root.suites.flatMap(suite => createJobs(suiteProject(suite), suite, config.shard.total));
    const kept = new Set(shardJobs(jobs, config.shard, options.shardWeights).flatMap(({ tests }) => tests));
    root.keep(test => kept.has(test));
  }
  if (options.lastFailedIds) root.keep(test => options.lastFailedIds.has(test.id));
  for (const [project, kind] of projectClosure(root.suites.map(suiteProject))) if (kind === 'dependency') root.add(fixed.get(project));
  const order = suite => resolved.projects.indexOf(suiteProject(suite));
  root.sort((a, b) => order(a) - order(b));
  return { root, known, count, suites: new Map(root.suites.map(suite => [suiteProject(suite), suite])) };
}

/** Calls the function that a global setup or teardown file exports. */
async function callScript(path, config) {
  runsGlobalScripts = true;
  return (await importDefault(path, 'function'))(config);
}

async function importDefault(path, kind) {
  await configureLoader({ active: true });
  let value = await import(pathToFileURL(path).href);
  for (let depth = 0; depth < 2 && value && typeof value === 'object' && 'default' in value; depth++) value = value.default;
  if (typeof value !== 'function') throw new Error(relative(process.cwd(), path) + ': file must export a single ' + kind + '.');
  return value;
}

async function removeOutput(projects, configDir) {
  for (const folder of new Set(projects.map(({ project }) => project.outputDir))) {
    // A folder that holds the config also holds the tests.
    if (!relative(folder, configDir).startsWith('..')) continue;
    await rm(folder, { recursive: true, force: true });
  }
}

/** Splits the projects that run into phases, and their tests into jobs. */
function planPhases(resolved, suites) {
  const { config } = resolved;
  const phases = projectPhases([...suites.keys()]).flatMap(phase => [false, true].map(isTeardown => ({ isTeardown,
    projects: phase.filter(project => (setupsOf(project, resolved.projects).length > 0) === isTeardown) })))
    .filter(({ projects }) => projects.length)
    .map(phase => ({ ...phase, jobs: new Map(phase.projects.map(project => [project, createJobs(project, suites.get(project), config.workers)])) }));
  const concurrent = phases.map(({ jobs }) => [...jobs].reduce((sum, [{ project }, { length }]) => sum + Math.min(project.workers ?? Infinity, length), 0));
  config.metadata.actualWorkers = Math.min(config.workers, Math.max(0, ...concurrent));
  return phases;
}

/**
 * How many workers the first tests can use, guessed before the files are loaded: each file takes one, and each test of
 * a file that runs in parallel. A wrong guess only changes how many workers start early.
 */
async function usefulWorkers(files, workers) {
  let most = 0;
  for (const [{ project }, paths] of files) {
    most = Math.max(most, paths.length && project.fullyParallel ? workers : paths.length);
    if (most >= workers) return workers;
    const sources = await Promise.all(paths.map(path => readFile(path, 'utf8')));
    if (sources.some(source => /\bparallel\b/.test(source))) return workers;
  }
  return most;
}

/** Code that reaches what the contexts of a browser have in common: the clipboard, and commands to the browser itself. */
const usesWholeBrowser = /[cC]lipboard|[pP]aste|execCommand|\+(?:Key)?[cCvVxX]['"`]|\+Insert\b|startTracing|newBrowserCDPSession|['"`](?:Browser|SystemInfo|Target|Tracing)\./;

/**
 * Whether the workers of a project share a browser unless told otherwise. Only the headless shell gains from it: full
 * Chrome spends 5 to 10 ms of its one UI thread on every navigation, so there workers that share it wait for each other.
 */
async function canShareBrowser({ use, ...options }) {
  const permissions = [use.permissions, use.contextOptions?.permissions].flat();
  if (permissions.some(permission => /clipboard/.test(permission))) return false;
  const found = await discoverBrowser(browserOptions({ ...options, use })).catch(() => undefined);
  return found !== undefined && /^(?:chrome-)?headless[-_]shell(?:\.exe)?$/.test(basename(found.executablePath));
}

/** With more, the shell's UI thread becomes the bottleneck of tests that mostly navigate. */
const workersPerBrowser = 4;

/** The shared browser of each project that has one. Projects with equal launch options use the same one. */
async function shareBrowsers(projects, { resolved, options, shutdown }) {
  const sharings = [];
  const byProject = new Map();
  for (const project of projects) {
    const own = workerOptions(options, resolved, project.index);
    if (!(options.shareBrowser ?? await canShareBrowser(own))) continue;
    const { timeout, ...launch } = browserOptions(own);
    let sharing = sharings.find(({ launch: other }) => isDeepStrictEqual(other, launch));
    if (!sharing) {
      sharing = { launch, ...shareBrowser({ ...launch, timeout }, shutdown.signal, options.shareBrowser ? Infinity : workersPerBrowser) };
      shutdown.cleanups.push(sharing.close);
      sharings.push(sharing);
    }
    byProject.set(project, sharing);
  }
  return byProject;
}

/** Runs the phases of a plan: setups before the projects that need them, and teardowns after. */
async function runPhases({ resolved, overrides, known, suites, phases, options, state, shutdown, booted }) {
  const { config } = resolved;
  const successful = new Set(), envs = new Map();
  const packed = encodeConfig(resolved, overrides);
  let workerIndex = 0;
  const isParallel = config.workers > 1 && !(resolved.choosesWorkers && config.metadata.actualWorkers === 1);
  const privateFiles = isParallel && options.shareBrowser === undefined ? [...await filesMatching(usesWholeBrowser, known)] : [];
  const sharings = isParallel ? await shareBrowsers(suites.keys(), { resolved, options, shutdown }) : new Map();
  function createWorker({ project, isAlone }, parallelIndex) {
    const common = { project, parallelIndex, workerIndex: workerIndex++, shutdown };
    const env = envs.get(project);
    if (!isParallel && common.workerIndex === 0) return new LocalWorker({ ...common, env, options: { ...options, config: workerConfig(resolved) } });
    const sharing = isAlone ? undefined : sharings.get(project);
    const { child, env: known_ } = booted.shift() ?? forkWorker();
    return new ForkedWorker({ ...common, child, sharing, start: { config: packed, options, projectIndex: project.index, knownFiles: known,
      privateFiles: sharing && privateFiles, env: { ...changedEnv(known_), ...env }, workerIndex: common.workerIndex, parallelIndex } });
  }
  const isReady = project => project.deps.every(dep => successful.has(dep));
  try {
    for (const { isTeardown, projects, jobs: jobsOf } of phases) {
      for (const project of projects) {
        envs.set(project, Object.assign({}, ...[...project.deps, ...setupsOf(project, resolved.projects)].map(dep => envs.get(dep))));
      }
      let jobs = projects.filter(isReady).flatMap(project => jobsOf.get(project));
      if (resolved.shuffle) jobs = shuffleJobs(jobs, resolved.shuffle);
      else if (config.workers > 1) jobs.sort((a, b) => b.tests.length - a.tests.length);
      if (jobs.length && !state.stopReason) {
        const dispatcher = new Dispatcher(config.workers, state, createWorker, { ignoresMaxFailures: isTeardown && config.maxFailures > 0 });
        state.dispatcher = dispatcher;
        await dispatcher.run(jobs);
        state.dispatcher = undefined;
        for (const [project, env] of dispatcher.producedEnv) envs.set(project, { ...envs.get(project), ...env });
      }
      if (!state.error) for (const project of projects) {
        if (isReady(project) && suites.get(project).allTests().every(test => test.ok())) successful.add(project);
      }
    }
  } finally {
    await Promise.all([...sharings.values()].map(sharing => sharing.close()));
  }
}

async function run(paths, { config: configPath, list = false, lastFailed, lastFailedFile, testList, testListInvert, passWithNoTests, onlyChanged, noDeps,
  project: selected, grep, grepInvert, shardWeights, durations = false, headless: cliHeadless, overrides: given = {}, workers, timeout,
  updateSnapshots, ignoreSnapshots, ...launch }, shutdown) {
  const overrides = { ...given, ...defined({ workers, timeout, updateSnapshots, ignoreSnapshots }) };
  const loaded = await loadConfig(configPath, overrides);
  const resolved = resolveConfig(loaded, overrides);
  await applyLoaderSettings(resolved);
  resolved.repeatEach = overrides.repeatEach;
  if (noDeps) for (const project of resolved.projects) {
    Object.assign(project, { deps: [], teardown: undefined });
    Object.assign(project.project, { dependencies: [], teardown: undefined });
  }
  const { config } = resolved;
  const { projects, closure } = filterBrowserProjects(filterProjects(resolved.projects, selected === undefined ? undefined : [selected].flat()));
  config.filteredProjects = projects.map(({ project }) => project);
  const { reporter, isReported } = await createReporters(resolved, { durations, list, load: path => importDefault(path, 'class'),
    selection: { project: selected, paths, grep, grepInvert, onlyChanged, testList, testListInvert } });
  const ignored = checkSettings(loaded.config, [...closure.keys()]
    .map(({ index, project: { use } }) => ({ ...loaded.config.projects?.[index], use })));
  if (ignored.length) console.warn('bloodwright test ignores these config settings: ' + ignored.join(', '));

  const state = { reporter, maxFailures: config.maxFailures, failedCount: 0, retryStrategy: resolved.retryStrategy,
    hasMaxFailures: () => config.maxFailures > 0 && state.failedCount >= config.maxFailures,
    fullConfig: config,
    addError({ message, stack, value }, worker) {
      state.error ??= Object.assign(new Error(message ?? value), stack && { stack });
      reporter.onError({ message, stack, value }, worker);
    } };
  const lastRunFile = resolve(lastFailedFile ?? process.env.PLAYWRIGHT_LAST_RUN_OUTPUT_FILE ?? join(projects[0].project.outputDir, '.last-run.json'));
  const options = { ...launch, cliHeadless, cliTrace: overrides.use?.trace, reportsSteps: isReported, capturesOutput: isReported || config.quiet };
  const stopped = Promise.withResolvers();
  stopped.promise.catch(() => {});
  const stop = (reason, error) => {
    state.stopReason ??= reason;
    stopped.reject(error);
  };
  shutdown.signal.addEventListener('abort', () => {
    stop('interrupted', shutdown.signal.reason);
    state.dispatcher?.abandon();
  }, { once: true });
  const globalTimer = config.globalTimeout ? setTimeout(() => {
    stop('timedout', new Error('Timed out waiting ' + config.globalTimeout / 1000 + 's for the test suite to run'));
    void state.dispatcher?.stop();
  }, config.globalTimeout) : undefined;
  /** Runs a step before the tests, unless the run stops first. */
  const step = task => Promise.race([task(), stopped.promise]);
  const teardowns = [];
  const booted = [];
  let plan;
  const fail = error => {
    if (shutdown.signal.aborted) return;
    state.error ??= error;
    reporter.onError(serializeError(error));
  };
  try {
    const testFilters = [];
    const filters = paths.length ? locationFilters(paths) : undefined;
    const lists = await Promise.all([testList, testListInvert].map(path => path && loadTestList(resolve(path), config.rootDir)));
    if (lists[0]) testFilters.push(lists[0].matchesTest);
    if (lists[1]) testFilters.push((entry, project) => !lists[1].matchesTest(entry, project));
    const lastFailedIds = lastFailed ? await readLastFailed(lastRunFile) : undefined;
    const files = await findFiles(projects, filters, paths, loaded.configured);
    if (!list) {
      await removeOutput(projects, resolved.configDir);
      await step(() => addGitInfo(config.metadata, resolved.captureGitInfo, resolved.configDir));
      if (resolved.webServers.length && config.workers > 1) {
        const count = await usefulWorkers(files, config.workers);
        if (count > 1) booted.push(...Array.from({ length: count }, forkWorker));
      }
      teardowns.push(await step(() => startWebServers(resolved.webServers, resolved.configDir, shutdown)));
      for (const path of resolved.globalTeardowns) teardowns.push(() => callScript(path, config));
      for (const path of resolved.globalSetups) {
        const teardown = await step(() => callScript(path, config));
        if (typeof teardown === 'function') teardowns.push(teardown);
      }
      for (const project of projectClosure(projects).keys()) {
        teardowns.push(await step(() => startWebServers(project.project.webServer, resolved.configDir, shutdown)));
      }
    }
    plan = await step(() => planTests({ resolved, projects, files, filters, reporter, configured: loaded.configured,
      options: { grep, grepInvert, list, testFilters, lastFailedIds, shardWeights, onlyChanged } }));
    if (!(config.shard ? plan.count : plan.root.allTests().length) && !passWithNoTests && !onlyChanged && !testList && !testListInvert) {
      throw new Error('No tests found');
    }
    const phases = list ? [] : planPhases(resolved, plan.suites);
    for (const { child } of booted.splice(config.metadata.actualWorkers ?? 0)) child.kill();
    reporter.onBegin(config, plan.root);
    if (!list) await runPhases({ resolved, overrides, known: plan.known, suites: plan.suites, phases, options, state, shutdown, booted });
    if (state.stopReason === 'timedout') fail(await stopped.promise.catch(error => error));
  } catch (error) { fail(error); }
  finally {
    clearTimeout(globalTimer);
    for (const { child } of booted) child.kill();
    for (const teardown of teardowns.reverse()) {
      try { await teardown(); }
      catch (error) { fail(error); }
    }
  }
  const tests = plan?.root.allTests() ?? [];
  const isFlaky = config.failOnFlakyTests && tests.some(test => test.outcome() === 'flaky');
  const status = state.stopReason ?? (state.error || reporter.hasErrors() || state.hasMaxFailures() || isFlaky || tests.some(test => !test.ok())
    ? 'failed' : 'passed');
  if (!list && plan) await writeLastRun(lastRunFile, status, tests);
  const result = await reporter.onEnd({ status });
  await reporter.onExit();
  return { ...result, ...(state.error && { error: state.error }) };
}

provideTestPackage(testPackage);
if (process.send && process.argv[2] === workerFlag && process.argv[1] === workerFile) void workerMain();
