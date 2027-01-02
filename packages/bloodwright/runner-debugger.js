import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import { sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ElementHandle, Frame, JSHandle } from './runner-handles.js';

const packageFiles = import.meta.dirname;

export function callerLocation() {
  for (const line of new Error().stack.split('\n').slice(1)) {
    const match = /\(?((?:file:|\/|[A-Z]:\\)[^()]*?):(\d+):(\d+)\)?$/.exec(line);
    if (!match || line.includes('node:')) continue;
    const file = match[1].startsWith('file:') ? fileURLToPath(match[1]) : match[1];
    if (!file.startsWith(packageFiles + sep) || file.startsWith(packageFiles + sep + 'test' + sep)) {
      return { file, line: Number(match[2]), column: Number(match[3]) };
    }
  }
  return { file: '<unknown>' };
}

const url = value => {
  let parsed;
  try { parsed = new URL(value); } catch { return value; }
  if (parsed.protocol === 'data:') return 'data:';
  return ['about:', 'chrome:', 'edge:'].includes(parsed.protocol) ? value : parsed.host + parsed.pathname + parsed.search;
};
const quoted = (verb, index = 0) => args => verb + ' "' + args[index] + '"';

const evaluation = { evaluate: 'Evaluate', evaluateHandle: 'Evaluate' };
const reads = {
  textContent: 'Get text content', innerText: 'Get inner text', innerHTML: 'Get HTML', inputValue: 'Get input value',
  isVisible: 'Is visible', isHidden: 'Is hidden', isEnabled: 'Is enabled', isDisabled: 'Is disabled', isEditable: 'Is editable', isChecked: 'Is checked',
};
const actions = {
  ...reads, click: 'Click', dblclick: 'Double click', hover: 'Hover', focus: 'Focus', check: 'Check', uncheck: 'Uncheck', tap: 'Tap',
  setChecked: args => args[0] ? 'Check' : 'Uncheck', fill: quoted('Fill'), type: quoted('Type'), press: quoted('Press'),
  dispatchEvent: quoted('Dispatch'), getAttribute: quoted('Get attribute'), selectOption: 'Select option', setInputFiles: 'Set input files',
};
const handleActions = { ...actions, fill: quoted('Fill'), dispatchEvent: 'Dispatch event', getAttribute: 'Get attribute', type: 'Type' };
const element = {
  boundingBox: 'Get bounding box', screenshot: 'Screenshot', scrollIntoViewIfNeeded: 'Scroll into view', selectText: 'Select text',
};
const documents = {
  ...evaluation, goto: args => 'Navigate ' + url(args[0]), setContent: 'Set content', content: 'Get content',
  addScriptTag: 'Add script tag', addStyleTag: 'Add style tag', waitForFunction: 'Wait for function', dragAndDrop: 'Drag and drop',
};
// A page or frame names the element in its first argument.
const bySelector = Object.fromEntries(Object.entries(actions).map(([name, title]) => [name,
  (args, target) => (typeof title === 'string' ? title : title(args.slice(1))) + subtitle(target.locator(args[0]))]));
const onLocator = titles => Object.fromEntries(Object.entries(titles).map(([name, title]) => [name,
  (args, target) => (typeof title === 'string' ? title : title(args)) + subtitle(target)]));

export const subtitle = locator => {
  const text = String(locator);
  return text === '[object Object]' ? '' : ' ' + text;
};
const inputs = {
  keyboard: {
    down: quoted('Key down'), up: quoted('Key up'), insertText: quoted('Insert'), type: quoted('Type'), press: quoted('Press'),
  },
  mouse: { move: 'Mouse move', down: 'Mouse down', up: 'Mouse up', click: 'Click', dblclick: 'Click', wheel: 'Mouse wheel' },
  touchscreen: { tap: 'Tap' },
};

const calls = new AsyncLocalStorage();

/** Runs `call`, first pausing if the debugger of `page`'s context stops before it. Calls it makes itself never pause. */
export function debuggable(page, title, call) {
  const debug = page.context?.().debugger;
  if (!debug?.armed || calls.getStore()) return call();
  const location = callerLocation();
  return calls.run(true, async () => {
    await debug.before(title, location);
    return call();
  });
}

function instrument(prototype, titles, pageOf) {
  for (const [name, title] of Object.entries(titles)) {
    const original = prototype[name];
    if (typeof original !== 'function') continue;
    prototype[name] = function (...args) {
      return debuggable(pageOf(this), () => typeof title === 'string' ? title : title(args, this), () => original.apply(this, args));
    };
  }
}

let installed = false;
/** Wraps the calls that can pause. Runs when a test first asks for a pause, so that other tests do not pay for it. */
function install(page) {
  if (installed) return;
  installed = true;
  const Page = Object.getPrototypeOf(page);
  const self = target => target;
  instrument(Page, {
    ...documents, ...bySelector, reload: 'Reload', goBack: 'Go back', goForward: 'Go forward', screenshot: 'Screenshot', close: 'Close page',
  }, self);
  instrument(Object.getPrototypeOf(page.locator('html')), onLocator({
    ...actions, ...element, ...evaluation, evaluateAll: 'Evaluate', blur: 'Blur', clear: () => 'Fill ""', pressSequentially: quoted('Type'),
    count: 'Query count', allTextContents: 'Evaluate', allInnerTexts: 'Evaluate', drop: 'Drop files or data onto an element', dragTo: 'Drag and drop',
  }), locator => locator.page());
  instrument(Frame.prototype, { ...documents, ...bySelector }, frame => frame.page());
  instrument(JSHandle.prototype, evaluation, handle => handle.remote().frame.page());
  instrument(ElementHandle.prototype, { ...handleActions, ...element }, handle => handle.remote().frame.page());
}

const instrumented = new WeakSet();
function instrumentInputs(page) {
  for (const [name, titles] of Object.entries(inputs)) {
    const device = page[name];
    if (!device || instrumented.has(device)) continue;
    instrumented.add(device);
    instrument(device, titles, () => page);
  }
}

const matches = ({ file, line, column }, target) => file.includes(target.file)
  && (target.line === undefined || line === target.line) && (target.column === undefined || column === target.column);

/** Pauses the calls of a context before they run. */
export class Debugger extends EventEmitter {
  #context;
  #stopAt;
  #enabled = false;
  #paused;

  constructor(context) {
    super();
    this.#context = context;
    context.on('page', page => { if (this.#enabled) instrumentInputs(page); });
    context.once('close', () => this.#release());
  }

  get armed() { return Boolean(this.#stopAt); }

  #arm(stopAt) {
    this.#enabled = true;
    this.#stopAt = stopAt;
    const pages = this.#context.pages();
    if (pages.length) install(pages[0]);
    else this.#context.once('page', install);
    pages.forEach(instrumentInputs);
  }

  #release() {
    const paused = this.#paused;
    if (!paused) return;
    this.#paused = undefined;
    paused.resolve();
    this.emit('pausedstatechanged');
  }

  #assertPaused() { if (!this.#paused) throw new Error('Debugger is not paused'); }

  async before(title, location) {
    const stopAt = this.#stopAt;
    if (!stopAt || (!stopAt.next && !matches(location, stopAt.location))) return;
    await this.#pause(title(), location);
  }

  async #pause(title, location) {
    if (this.#paused) return;
    this.#stopAt = undefined;
    const { promise, resolve } = Promise.withResolvers();
    this.#paused = { resolve, details: { location, title } };
    this.emit('pausedstatechanged');
    await promise;
  }

  /** `page.pause()` stops only once the debugger has been used. */
  async pauseCall() { if (this.#enabled) await this.#pause('Pause', callerLocation()); }

  pausedDetails() { return this.#paused?.details ?? null; }
  async requestPause() {
    if (this.#paused) throw new Error('Debugger is already paused');
    this.#arm({ next: true });
  }
  async resume() {
    this.#assertPaused();
    this.#release();
  }
  async next() {
    this.#assertPaused();
    this.#arm({ next: true });
    this.#release();
  }
  async runTo(location) {
    this.#assertPaused();
    this.#arm({ location });
    this.#release();
  }
}
