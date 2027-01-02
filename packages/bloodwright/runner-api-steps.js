import { AsyncLocalStorage } from 'node:async_hooks';
import { callerLocation, subtitle as describe } from './runner-debugger.js';
import { ElementHandle, Frame, JSHandle } from './runner-handles.js';
import { Locator, Page } from './runner-page.js';
import { APIRequestContext } from './runner-request.js';
import { currentTestInfo } from './runner-test-info.js';

// The steps of category pw:api that reporters receive, with the titles of Playwright 1.66.1. As there, calls that only read or
// configure something are not reported. Nothing is wrapped until a run has a reporter.
const maxLength = 200;
const shorten = value => typeof value === 'string' && value.length > maxLength ? value.slice(0, maxLength) + '…' : value;
const oneLine = text => String(text).replaceAll('\n', '\\n');
const pick = (...names) => options => Object.fromEntries(names.map(name => [name, options?.[name]]));
const titled = (title, params) => () => ({ title, params });

function shownUrl(url) {
  try {
    const { protocol, host, pathname, search } = new URL(url);
    if (protocol === 'data:') return protocol;
    return ['about:', 'chrome:', 'edge:'].includes(protocol) ? url : host + pathname + search;
  } catch { return url; }
}
const selectable = value => [value].flat().filter(item => item !== null && !(item instanceof JSHandle))
  .map(item => typeof item === 'string' ? { valueOrLabel: item } : item);
const filePaths = files => {
  const paths = [files].flat();
  return paths.length && paths.every(path => typeof path === 'string') ? paths : undefined;
};

// Each entry makes a step from the arguments after the element.
const text = (title, name) => value => ({ title: title + ' "' + oneLine(value) + '"', params: { [name]: value } });
const pointer = (title, ...names) => options => ({ title, params: pick(...names, 'modifiers', 'position')(options) });
const positioned = title => options => ({ title, params: pick('position')(options) });
const elementActions = {
  click: pointer('Click', 'button', 'clickCount'), dblclick: pointer('Double click', 'button'), hover: pointer('Hover'), tap: pointer('Tap'),
  check: positioned('Check'), uncheck: positioned('Uncheck'),
  setChecked: (checked, options) => positioned(checked ? 'Check' : 'Uncheck')(options),
  fill: text('Fill', 'value'), type: text('Type', 'text'), press: text('Press', 'key'), focus: titled('Focus'),
  dispatchEvent: text('Dispatch', 'type'), selectOption: values => ({ title: 'Select option', params: { options: selectable(values) } }),
  setInputFiles: files => ({ title: 'Set input files', params: { files: filePaths(files) } }),
};
const attached = (title, params) => options => ({ title, params: { state: 'attached', ...params?.(options) } });
const ariaSnapshots = { ariaSnapshot: titled('Aria snapshot'), ariaSnapshotJSON: titled('Aria snapshot JSON') };
const locatorActions = {
  ...elementActions, ...ariaSnapshots, blur: titled('Blur'), clear: titled('Clear', { value: '' }), pressSequentially: text('Type', 'text'),
  count: titled('Query count'), allTextContents: titled('Evaluate'), allInnerTexts: titled('Evaluate'), evaluateAll: titled('Evaluate'),
  evaluate: attached('Evaluate'), evaluateHandle: attached('Evaluate'), boundingBox: attached('Bounding box'),
  screenshot: attached('Screenshot', pick('type')), scrollIntoViewIfNeeded: attached('Scroll into view'), selectText: attached('Select text'),
  waitFor: options => ({ title: 'Wait for selector', params: pick('state')(options) }),
  drop: titled('Drop files or data onto an element'), elementHandle: attached('Wait for selector'), elementHandles: titled('Query selector all'),
};
const handleActions = {
  ...elementActions, type: value => ({ title: 'Type', params: { text: value } }),
  dispatchEvent: type => ({ title: 'Dispatch event', params: { type } }), screenshot: options => ({ title: 'Screenshot', params: pick('type')(options) }),
  scrollIntoViewIfNeeded: titled('Scroll into view'), selectText: titled('Select text'),
  waitForElementState: state => ({ title: 'Wait for state', params: { state } }),
};
const silent = () => undefined;
const evaluations = { evaluate: titled('Evaluate'), evaluateHandle: titled('Evaluate') };
const tag = title => options => ({ title, params: pick('url')(options) });
const documentCalls = {
  ...evaluations, content: titled('Get content'), setContent: titled('Set content'), addScriptTag: tag('Add script tag'), addStyleTag: tag('Add style tag'),
  goto: url => ({ title: 'Navigate', subtitle: shownUrl(url), params: { url } }),
  waitForTimeout: timeout => ({ title: 'Wait for timeout', params: { timeout } }), waitForFunction: titled('Wait for function'),
  waitForLoadState: titled('Wait for load state'), waitForURL: titled('Wait for load state'), waitForNavigation: titled('Wait for navigation'),
  title: silent, dragAndDrop: (source, target) => ({ title: 'Drag and drop', params: { source, target } }),
};
const bySelector = {
  ...elementActions, $: titled('Query selector'), $$: titled('Query selector all'), $eval: titled('Evaluate'), $$eval: titled('Evaluate'),
  waitForSelector: options => ({ title: 'Wait for selector', params: pick('state')(options) }),
};
const pageCalls = {
  ...ariaSnapshots,
  reload: titled('Reload'), goBack: titled('Go back'), goForward: titled('Go forward'), bringToFront: titled('Bring to front'), close: titled('Close page'),
  pdf: titled('PDF'), screenshot: options => ({ title: 'Screenshot', params: pick('type', 'fullPage')(options) }),
  emulateMedia: options => ({ title: 'Emulate media', params: pick('media', 'colorScheme', 'reducedMotion', 'forcedColors', 'contrast')(options) }),
  setViewportSize: size => ({ title: 'Set viewport size', params: pick('width', 'height')(size) }),
  waitForEvent: event => ({ title: 'Wait for event "' + event + '"' }),
};
const point = (title, count) => (x, y, options) => ({ title, params: { x, y, button: options?.button, clickCount: count ?? options?.clickCount } });
const button = title => options => ({ title, params: pick('button', 'clickCount')(options) });
const devices = {
  keyboard: { down: text('Key down', 'key'), up: text('Key up', 'key'), insertText: text('Insert', 'text'), type: text('Type', 'text'), press: text('Press', 'key') },
  mouse: {
    move: point('Mouse move'), click: point('Click'), dblclick: point('Click', 2), down: button('Mouse down'), up: button('Mouse up'),
    wheel: (deltaX, deltaY) => ({ title: 'Mouse wheel', params: { deltaX, deltaY } }),
  },
  touchscreen: { tap: point('Tap') },
};
const contextCalls = {
  newPage: titled('Create page'), close: titled('Close context'), setOffline: offline => ({ title: 'Set offline mode', params: { offline } }),
  waitForEvent: pageCalls.waitForEvent,
};
const requestCall = method => (target, options) => {
  const url = typeof target === 'string' ? target : target.url();
  const shown = method ?? options?.method ?? (typeof target === 'string' ? 'GET' : target.method());
  return { title: shown, subtitle: shownUrl(url), params: { url, method: shown } };
};
const requestCalls = { fetch: requestCall(), ...Object.fromEntries(['get', 'post', 'put', 'patch', 'delete', 'head'].map(name => [name, requestCall(name.toUpperCase())])) };

function userLocation() {
  const location = callerLocation();
  return location.line ? location : undefined;
}

const inside = new AsyncLocalStorage();

function wrap(target, calls, locate) {
  for (const [name, describeCall] of Object.entries(calls)) {
    const original = target[name];
    if (typeof original !== 'function') continue;
    target[name] = function (...args) {
      const steps = currentTestInfo()?.steps;
      if (!steps || inside.getStore()) return original.apply(this, args);
      const locator = locate?.(this, args);
      const described = describeCall(...locate === fromSelector ? args.slice(1) : args);
      if (!described) return inside.run(true, () => original.apply(this, args));
      const { title, subtitle = locator, params } = described;
      const shown = Object.entries({ locator, ...params }).filter(([, value]) => value !== undefined).map(([key, value]) => [key, shorten(value)]);
      const step = steps.begin({ category: 'pw:api', title, subtitle: shorten(subtitle), location: userLocation(), params: shown.length ? Object.fromEntries(shown) : undefined });
      try {
        const result = inside.run(true, () => original.apply(this, args));
        if (typeof result?.then !== 'function') {
          step.end();
          return result;
        }
        return result.then(value => {
          step.end();
          return value;
        }, error => {
          step.end(error);
          throw error;
        });
      } catch (error) {
        step.end(error);
        throw error;
      }
    };
  }
}

/** Runs `body`, in which the runner calls the API for a built-in fixture, as a step. */
export const asApiStep = (info, title, body) => info.steps ? info.steps.run({ category: 'pw:api', title }, () => inside.run(true, body)) : body();
/** Runs the runner's own calls, which are not steps of the test. */
export const withoutApiSteps = body => inside.run(true, body);

const fromLocator = locator => describe(locator).trim() || undefined;
const fromSelector = (target, [selector]) => fromLocator(target.locator(selector));

let isInstalled = false;
/** Reports the API calls of tests as steps. `playwright` holds the browser type and the request factory. */
export function reportApiCalls({ chromium, request }) {
  if (isInstalled) return;
  isInstalled = true;
  wrap(Locator.prototype, locatorActions, fromLocator);
  for (const { prototype } of [Page, Frame]) {
    wrap(prototype, documentCalls);
    wrap(prototype, bySelector, fromSelector);
  }
  wrap(Page.prototype, pageCalls);
  wrap(JSHandle.prototype, evaluations);
  wrap(ElementHandle.prototype, handleActions);
  wrap(APIRequestContext.prototype, requestCalls);
  wrap(chromium, { launch: titled('Launch browser'), launchPersistentContext: titled('Launch persistent context'), connectOverCDP: titled('Connect over CDP') });
  wrap(request, { newContext: titled('Create request context') });
}

/** Reports the calls of a page's input devices, which belong to the page rather than to a class. */
export function reportInputs(page) {
  if (isInstalled) for (const [name, calls] of Object.entries(devices)) if (page[name]) wrap(page[name], calls);
}
export function reportContextCalls(context) {
  if (isInstalled) wrap(context, contextCalls);
}
export function reportBrowserCalls(browser) {
  if (isInstalled) wrap(browser, { newContext: titled('Create context'), newPage: titled('Create page'), close: titled('Close browser') });
}
