import { sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { callerLocation, subtitle } from './runner-debugger.js';
import { Locator } from './runner-page.js';
import { inStep } from './runner-steps.js';
import { currentTestInfo } from './runner-test-info.js';
import {
  any, anything, arrayContaining, arrayNotContaining, arrayOf, buildCustomAsymmetricMatcher, closeTo,
  createExpectedPromiseMessage, createExpectedToRejectMessage, createExpectedToResolveMessage, createThrowMatcher, getMessage,
  isPromise, matchers as valueMatchers, notArrayOf, notCloseTo, objectContaining, objectNotContaining, stringContaining,
  stringMatching, stringNotContaining, stringNotMatching, getUtils, validateMatcherResult,
} from './runner-expect-library.js';
import { assertions } from './runner-config.js';
import { toMatchSnapshot } from './runner-snapshots.js';
import { webMatchers } from './runner-web-expect.js';

const packageDirectory = fileURLToPath(new URL('.', import.meta.url));
const defaultIntervals = [100, 250, 500, 1_000];
const expectInfo = Symbol('expectInfo');
let getScope = () => undefined;

/** Connects assertions to the running test, for its deadline and its soft failures. */
export function setExpectScope(getter) { getScope = getter; }

class ExpectError extends Error {
  constructor(matcherResult, customMessage, trace) {
    super((customMessage ? customMessage + '\n\n' : '') + matcherResult.message);
    this.matcherResult = matcherResult;
    this.stack = this.name + ': ' + this.message + userFrames(trace).map(frame => '\n' + frame).join('');
  }
}

// Formatting a stack is slow, so it waits for a failure.
function captureTrace(caller) {
  const trace = {};
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 50;
  Error.captureStackTrace(trace, caller);
  Error.stackTraceLimit = limit;
  return trace;
}

function userFrames({ stack }) {
  return String(stack).split('\n').filter(line => /^\s+at /.test(line) && !line.includes('node:')
    && !(line.includes(packageDirectory) && /[\\/](?:runner[\w-]*|cli)\.js:/.test(line)));
}

function unsupportedEquals() {
  throw new Error('It looks like you are using custom expect matchers that are not compatible with Playwright. '
    + 'See https://aka.ms/playwright/expect-compatibility');
}

function matcherDeadline(scope, timeout) {
  const deadline = timeout ? performance.now() + timeout : Infinity;
  const test = scope?.deadline?.();
  // Ends before the test does, so that the assertion reports the failure.
  const testDeadline = test ? test.deadline - 250 : Infinity;
  return {
    deadline: Math.min(deadline, testDeadline),
    timeoutMessage: testDeadline < deadline ? 'Test timeout of ' + test.timeout + 'ms exceeded'
      : 'Timeout ' + timeout + 'ms exceeded while waiting on the predicate',
  };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Runs `attempt` until it stops asking to continue. A late answer counts as no answer.
async function pollUntil(attempt, deadline, intervals) {
  const expired = Symbol('expired');
  let result;
  for (let index = 0; performance.now() < deadline; index++) {
    let timer;
    const expiry = deadline === Infinity ? [] : [new Promise(resolve => {
      timer = setTimeout(resolve, Math.max(0, deadline - performance.now()), expired);
    })];
    const received = await Promise.race([Promise.resolve().then(attempt), ...expiry]).finally(() => clearTimeout(timer));
    if (received === expired) break;
    ({ result } = received);
    if (!received.continuePolling) return { result, timedOut: false };
    const interval = intervals[index] ?? intervals.at(-1) ?? 1_000;
    if (deadline <= performance.now() + interval) break;
    await sleep(interval);
  }
  return { result, timedOut: true };
}

const ended = scope => Boolean(scope?.finished || scope?.signal?.aborted);

function timedOutMessage(error, timeoutMessage) {
  return error ? [error.message, '', 'Call Log:', '- ' + timeoutMessage].join('\n') : timeoutMessage;
}

async function toPass(callback, options = {}) {
  const scope = getScope();
  const defaults = assertions.getStore()?.toPass;
  const timeout = options.timeout ?? defaults?.timeout ?? 0;
  const intervals = options.intervals ?? defaults?.intervals ?? defaultIntervals;
  const { deadline, timeoutMessage } = matcherDeadline(scope, timeout);
  const { result, timedOut } = await pollUntil(async () => {
    if (ended(scope)) return { continuePolling: false };
    try {
      await callback();
      return { continuePolling: Boolean(this.isNot) };
    } catch (error) {
      return { continuePolling: !this.isNot, result: error };
    }
  }, deadline, intervals);
  return timedOut ? { pass: Boolean(this.isNot), message: () => timedOutMessage(result, timeoutMessage) }
    : { pass: !this.isNot, message: () => '' };
}

const asyncMatchers = { ...webMatchers, toPass };
const builtinMatchers = {
  ...valueMatchers,
  toMatchSnapshot,
  toThrow: createThrowMatcher('toThrow'),
  toThrowError: createThrowMatcher('toThrowError'),
  ...asyncMatchers,
};
const promiseThrowMatchers = {
  toThrow: createThrowMatcher('toThrow', true),
  toThrowError: createThrowMatcher('toThrowError', true),
};

function invoke(name, info, matcher, actual, args, promise) {
  const isNot = Boolean(info.isNot);
  const context = {
    customTesters: [], isNot, promise: promise ?? '', get utils() { return getUtils(); }, equals: unsupportedEquals,
    timeout: info.timeout ?? assertions.getStore()?.timeout ?? 5_000,
    get testInfo() { return getScope()?.info; },
    title: info.message, isSoft: info.isSoft,
  };
  if (!promise) return matcher.call(context, actual, ...args);
  if (typeof actual === 'function') actual = actual();
  if (!isPromise(actual)) return { pass: isNot, message: createExpectedPromiseMessage(name, isNot, promise, actual) };
  return promise === 'resolves'
    ? actual.then(result => matcher.call(context, result, ...args),
      error => ({ pass: isNot, message: createExpectedToResolveMessage(name, isNot, promise, error) }))
    : actual.then(result => ({ pass: isNot, message: createExpectedToRejectMessage(name, isNot, promise, result) }),
      error => matcher.call(context, error, ...args));
}

async function invokePoll(name, info, matcher, actual, args, promise) {
  if (typeof actual !== 'function') throw new Error('`expect.poll()` accepts only function as a first argument');
  if (promise || Object.hasOwn(asyncMatchers, name)) {
    throw new Error('`expect.poll()` does not support "' + (promise ?? name) + '" matcher.');
  }
  const scope = getScope();
  const timeout = info.poll.timeout ?? info.timeout ?? assertions.getStore()?.timeout ?? 5_000;
  const { deadline, timeoutMessage } = matcherDeadline(scope, timeout);
  const { result, timedOut } = await pollUntil(async () => {
    if (ended(scope)) return { continuePolling: false };
    const value = await actual();
    try {
      await call(name, { ...info, poll: undefined, isSoft: false }, value, matcher, args);
      return { continuePolling: false };
    } catch (error) {
      return { continuePolling: true, result: error };
    }
  }, deadline, info.poll.intervals ?? defaultIntervals);
  return timedOut ? { pass: Boolean(info.isNot), message: () => timedOutMessage(result, timeoutMessage) }
    : { pass: !info.isNot, message: () => '' };
}

function screenshotSuffix(nameOrOptions) {
  const name = nameOrOptions?.constructor === Object ? nameOrOptions.name : nameOrOptions;
  return name?.length ? '(' + [name].flat().join(sep) + ')' : '';
}

/** The step that reporters receive for an assertion, with Playwright's title. */
function beginStep(name, info, actual, args) {
  const steps = currentTestInfo()?.steps;
  if (!steps) return;
  const isScreenshot = name === 'toHaveScreenshot';
  const locator = actual instanceof Locator && !isScreenshot ? subtitle(actual).trim() : undefined;
  const title = info.message || 'Expect "' + (info.poll ? 'poll ' : '') + (info.isSoft ? 'soft ' : '') + (info.isNot ? 'not ' : '') + name + (isScreenshot ? screenshotSuffix(args[0]) : '') + '"';
  const params = { ...locator && { locator }, ...args[0] && { expected: args[0] } };
  const location = callerLocation();
  return steps.begin({ category: 'expect', title, subtitle: locator, params: Object.keys(params).length ? params : undefined, location: location.line ? location : undefined });
}

function call(name, info, actual, matcher, args, promise, caller = call) {
  const step = beginStep(name, info, actual, args);
  const trace = captureTrace(caller);
  const soft = info.isSoft ? getScope()?.softErrors : undefined;
  function fail(error) {
    step?.end(error);
    if (!soft) throw error;
    soft.push(error);
  }
  function finish(result) {
    validateMatcherResult(result);
    if (result.softError) {
      const testInfo = getScope()?.info;
      if (testInfo) {
        if (result.shouldNotRetry) testInfo.canRetry = false;
        testInfo.record(result.softError);
      }
    }
    if (result.pass !== Boolean(info.isNot)) {
      step?.end();
      return;
    }
    fail(new ExpectError({ ...result, name, message: getMessage(result.message) }, info.message, trace));
  }
  try {
    const run = () => (info.poll ? invokePoll : invoke)(name, info, matcher, actual, args, promise);
    const result = step ? inStep(step, run) : run();
    if (result instanceof Promise) return result.then(finish, fail);
    finish(result);
  } catch (error) { fail(error); }
}

function bind(info, actual, promise) {
  return Object.fromEntries(Object.entries({ ...builtinMatchers, ...info.matchers }).map(([name, matcher]) => {
    const chosen = promise && Object.hasOwn(promiseThrowMatchers, name) ? promiseThrowMatchers[name] : matcher;
    return [name, function assertion(...args) { return call(name, info, actual, chosen, args, promise, assertion); }];
  }));
}

function bindWithNot(info, actual, promise) {
  const result = bind(info, actual, promise);
  return Object.defineProperty(result, 'not', {
    enumerable: true, get: () => bind({ ...info, isNot: !info.isNot }, actual, promise),
  });
}

function createAssertions(actual, info, messageOrOptions) {
  const message = typeof messageOrOptions === 'string' ? messageOrOptions : messageOrOptions?.message || info.message;
  info = { ...info, message };
  return Object.defineProperties(bindWithNot(info, actual), {
    resolves: { enumerable: true, get: () => bindWithNot(info, actual, 'resolves') },
    rejects: { enumerable: true, get: () => bindWithNot(info, actual, 'rejects') },
  });
}

function createExpect(info) {
  const not = {
    arrayContaining: arrayNotContaining, arrayOf: notArrayOf, closeTo: notCloseTo, objectContaining: objectNotContaining,
    stringContaining: stringNotContaining, stringMatching: stringNotMatching,
  };
  const expect = Object.assign((actual, messageOrOptions) => createAssertions(actual, info, messageOrOptions), {
    any, anything, arrayContaining, arrayOf, closeTo, objectContaining, stringContaining, stringMatching, not,
    getState: () => ({}),
    configure(configuration) {
      const next = { ...info };
      if ('message' in configuration) next.message = configuration.message;
      if ('timeout' in configuration) next.timeout = configuration.timeout;
      if ('soft' in configuration) next.isSoft = configuration.soft;
      return createExpect(next);
    },
    poll(actual, messageOrOptions) {
      const { timeout, intervals } = typeof messageOrOptions === 'string' ? {} : messageOrOptions ?? {};
      return createAssertions(actual, { ...info, poll: { timeout, intervals } }, messageOrOptions);
    },
    extend(matchers) {
      for (const [name, matcher] of Object.entries(matchers)) {
        if (typeof matcher !== 'function') {
          throw new TypeError('expect.extend: `' + name + '` is not a valid matcher. Must be a function, is "' + typeof matcher + '"');
        }
      }
      // As in Playwright, new names also reach this instance, but a built-in name changes only on the returned one.
      for (const [name, matcher] of Object.entries(matchers)) {
        if (name in builtinMatchers) continue;
        info.matchers[name] = matcher;
        addAsymmetric(name, matcher);
      }
      return createExpect({ ...info, matchers: { ...info.matchers, ...matchers } });
    },
  });
  function addAsymmetric(name, matcher) {
    const { positive, inverse } = buildCustomAsymmetricMatcher(name, matcher);
    expect[name] = positive;
    not[name] = inverse;
  }
  for (const [name, matcher] of Object.entries(info.matchers)) addAsymmetric(name, matcher);
  Object.defineProperty(expect, expectInfo, { value: info });
  return Object.defineProperty(expect, 'soft', {
    configurable: true, enumerable: true, get: () => info.isSoft ? expect : createExpect({ ...info, isSoft: true }),
  });
}

export const expect = createExpect({ matchers: {} });

export function mergeExpects(...expects) {
  return expects.reduce((merged, item) => item[expectInfo] ? merged.extend(item[expectInfo].matchers) : merged, expect);
}
