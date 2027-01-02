import { readFile } from 'node:fs/promises';
import { argumentSource, decodeResult, encodeArgument, functionSource, resultSource } from './runner-serialize.js';
import { FrameLocator, Locator, poll, within } from './runner-page.js';
import { operationTimeout } from './launcher.js';
import { TimeoutError } from './runner-events.js';
import {
  DocumentState, checkWaitUntil, documentContent, gotoFrame, insertScriptTag, insertStyleTag, urlMatcher, waitForFrameNavigation, waitForFrameState, writeDocument,
} from './runner-navigation.js';

const lostContext = /Cannot find context|Could not find object with given id|Execution context was destroyed|Inspected target navigated or closed|Promise was collected/;

export function thrown({ exception, text }) {
  return new Error(exception?.description ?? (exception && 'value' in exception ? String(exception.value) : text));
}

function protocolError(error) {
  const say = message => new Error(message, { cause: error });
  if (lostContext.test(error.message)) return say('Execution context was destroyed, most likely because of a navigation.');
  if (/same JavaScript world/.test(error.message)) return say('JSHandles can be evaluated only in the context they were created!');
  if (/Object reference chain is too long/.test(error.message)) return say('Cannot serialize result: object reference chain is too long.');
  return error;
}

// A page function may use any global name, so the names around it must not hide one.
const handleNames = '__bwHandles';
const selfSource = handleNames + '[0]';

/**
 * Evaluates in a frame and returns a value, or a handle when `byValue` is false. `build` gets the source of the
 * argument and returns the expression. With `self`, a handle, the expression can use its object as `selfSource`.
 */
export async function evaluateIn(page, { frame, sessionId, contextId, self, arg, byValue = true }, build) {
  const handles = self ? [self] : [];
  const encoded = encodeArgument(arg, item => {
    if (!(item instanceof JSHandle)) return;
    const { objectId, value } = item.remote();
    return objectId ? { tag: ['h', handles.push(item) - 1] } : { value: encodeArgument(value) };
  });
  const expression = build(argumentSource(encoded, handles.length ? handleNames : '[]'));
  const source = byValue ? resultSource(expression) : expression;
  const options = { awaitPromise: true, userGesture: true, returnByValue: byValue };
  const adopted = [];
  let response;
  try {
    if (handles.length) {
      const objectIds = await Promise.all(handles.map(async handle => {
        const own = handle.remote();
        if (own.frame === frame || !(handle instanceof ElementHandle)) return own.objectId;
        const objectId = await adopt(page, own, { frame, sessionId, contextId });
        adopted.push(objectId);
        return objectId;
      }));
      response = await page.sendTo(sessionId, 'Runtime.callFunctionOn', {
        ...options, objectId: objectIds[0], arguments: objectIds.map(objectId => ({ objectId })),
        functionDeclaration: 'function (...' + handleNames + ') { return ' + source + '; }',
      });
    } else {
      response = await page.sendTo(sessionId, 'Runtime.evaluate', { ...options, expression: source, contextId });
    }
  } catch (error) {
    if (byValue && /Object couldn't be returned by value/.test(error.message)) return undefined;
    throw protocolError(error);
  } finally {
    for (const objectId of adopted) void page.release(objectId, sessionId);
  }
  if (response.exceptionDetails) throw thrown(response.exceptionDetails);
  return byValue ? decodeResult(response.result) : createHandle(page, frame, sessionId, response.result);
}

/** Resolves an element of one frame in the JavaScript world of another. */
async function adopt(page, { objectId, sessionId }, target) {
  const failed = cause => new Error('Unable to adopt element handle from a different document', { cause });
  if (sessionId !== target.sessionId) throw failed();
  try {
    const { node } = await page.sendTo(sessionId, 'DOM.describeNode', { objectId });
    const executionContextId = target.contextId ?? await page.getFrameDefaultContextId(sessionId, target.frame.id);
    const { object } = await page.sendTo(sessionId, 'DOM.resolveNode', { backendNodeId: node.backendNodeId, executionContextId });
    return object.objectId;
  } catch (error) { throw failed(error); }
}

export const callSource = (fn, ...args) => typeof fn === 'function' ? functionSource(fn) + '(' + args.join(', ') + ')'
  : '(0, eval)(' + JSON.stringify(/^(async)?\s*function(\s|\()/.test(fn.trim()) ? '(' + fn.trim() + ')' : String(fn)) + ')';

function preview({ type, subtype, description, value, unserializableValue }) {
  if (type === 'undefined') return 'undefined';
  if (subtype === 'node') return 'JSHandle@node';
  return subtype === 'null' || value !== undefined ? String(value) : unserializableValue ?? description;
}

/** A reference to an object in the page, which stays alive until it is disposed or its frame navigates. */
export class JSHandle {
  #page;
  #frame;
  #sessionId;
  #object;
  #disposed = false;
  #preview;

  constructor(page, frame, sessionId, object) {
    this.#page = page;
    this.#frame = frame;
    this.#sessionId = sessionId;
    this.#object = object;
    this.#preview = preview(object);
  }

  /** What other parts of the runner need to use the object. */
  remote() {
    if (this.#disposed) throw new Error('JSHandle is disposed!');
    const { objectId } = this.#object;
    return { page: this.#page, frame: this.#frame, sessionId: this.#sessionId, objectId, value: objectId ? undefined : decodeResult(this.#object) };
  }

  async #evaluate(fn, arg, byValue) {
    const { objectId, value } = this.remote();
    const self = objectId ? this : undefined;
    const target = self ? { sessionId: this.#sessionId } : await this.#frame.target();
    return evaluateIn(this.#page, { ...target, frame: this.#frame, self, arg, byValue },
      argument => callSource(fn, self ? selfSource : argumentSource(encodeArgument(value)), argument));
  }

  evaluate(fn, arg) { return this.#evaluate(fn, arg, true); }
  evaluateHandle(fn, arg) { return this.#evaluate(fn, arg, false); }

  /** Whether a function or an expression gives a truthy value for the object. The value itself stays in the page. */
  async satisfies(fn, arg) {
    const target = { frame: this.#frame, sessionId: this.#sessionId, self: this, arg };
    return evaluateIn(this.#page, target, argument => '(async value => Boolean(await (typeof value === "function" ? value('
      + selfSource + ', ' + argument + ') : value)))(' + (typeof fn === 'function' ? functionSource(fn) : callSource(fn)) + ')');
  }

  async jsonValue() {
    const { objectId, value } = this.remote();
    if (!objectId) return value;
    const target = { frame: this.#frame, sessionId: this.#sessionId, self: this };
    return (await evaluateIn(this.#page, target, () => '[' + selfSource + ']'))[0];
  }

  async getProperty(name) {
    const holder = await this.evaluateHandle((object, name) => ({ __proto__: null, [name]: object[name] }), name);
    try { return (await holder.getProperties()).get(String(name)); }
    finally { await holder.dispose(); }
  }

  async getProperties() {
    const { objectId } = this.remote();
    const properties = new Map();
    if (!objectId) return properties;
    const { result } = await this.#page.sendTo(this.#sessionId, 'Runtime.getProperties', { objectId, ownProperties: true }).catch(error => { throw protocolError(error); });
    for (const { name, value, enumerable } of result) {
      if (enumerable && value) properties.set(name, createHandle(this.#page, this.#frame, this.#sessionId, value));
    }
    return properties;
  }

  asElement() { return null; }

  async dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    if (this.#object.objectId) await this.#page.release(this.#object.objectId, this.#sessionId);
  }

  [Symbol.asyncDispose]() { return this.dispose(); }
  toString() { return this.#preview; }
}

/** Selector queries from the root of a frame or a handle. */
const queries = Base => class extends Base {
  async waitForSelector(selector, { strict = this.page().options.strictSelectors, state = 'visible', timeout = this.page().options.timeout,
    visibility, waitFor } = {}) {
    if (visibility) throw new Error('options.visibility is not supported, did you mean options.state?');
    if (waitFor && waitFor !== 'visible') throw new Error('options.waitFor is not supported, did you mean options.state?');
    checkWaitUntil('state', state, ['attached', 'detached', 'visible', 'hidden']);
    const all = this.root().locator(selector);
    const locator = strict ? all : all.first();
    await locator.waitFor({ state, timeout });
    return state === 'attached' || state === 'visible' ? locator.elementHandle({ timeout }) : null;
  }

  async $(selector, { strict = this.page().options.strictSelectors } = {}) {
    const all = this.root().locator(selector);
    const handles = await (strict ? all : all.first()).elementHandles();
    if (handles.length > 1) {
      await Promise.all(handles.map(handle => handle.dispose()));
      throw new Error('strict mode violation: ' + selector + ' resolved to ' + handles.length + ' elements');
    }
    return handles[0] ?? null;
  }
  $$(selector) { return this.root().locator(selector).elementHandles(); }

  async $eval(selector, fn, arg) {
    const handle = await this.$(selector);
    if (!handle) throw new Error('Failed to find element matching selector "' + selector + '"');
    try { return await handle.evaluate(fn, arg); }
    finally { await handle.dispose(); }
  }
  $$eval(selector, fn, arg) { return this.root().locator(selector).evaluateAll(fn, arg); }
};

export class ElementHandle extends queries(JSHandle) {
  asElement() { return this; }

  /** The frame inside an iframe element, or null for another element. */
  async contentFrame() {
    const { page, frame, sessionId, objectId } = this.remote();
    const { node } = await page.sendTo(sessionId, 'DOM.describeNode', { objectId });
    return node.frameId && /^I?FRAME$/i.test(node.nodeName) ? page.childFrame(node.frameId, frame) : null;
  }

  /** The frame whose document has the node, or null when no frame does. */
  async ownerFrame() {
    const { page, sessionId } = this.remote();
    const root = await this.evaluateHandle(node => (node.nodeType === Node.DOCUMENT_NODE ? node : node.ownerDocument)?.documentElement);
    try {
      const { objectId } = root.remote();
      if (!objectId) return null;
      const { node } = await page.sendTo(sessionId, 'DOM.describeNode', { objectId });
      return node.frameId ? page.frames().find(frame => frame.id === node.frameId) ?? null : null;
    } finally { await root.dispose(); }
  }

  /** A locator for this element. It gives the handle the actions, reads and waits of `Locator`. */
  root() {
    const { page, frame, sessionId, objectId } = this.remote();
    return new Locator(page, [...frame.path(), { kind: 'element', objectId, sessionId }]);
  }
  page() { return this.remote().page; }

  async waitForElementState(state, options) {
    checkWaitUntil('state', state, ['visible', 'hidden', 'stable', 'enabled', 'disabled', 'editable']);
    await this.root().waitForState(state, options);
  }
}

export function createHandle(page, frame, sessionId, object) {
  return new (object.subtype === 'node' ? ElementHandle : JSHandle)(page, frame, sessionId, object);
}

/** Splits an array in the page into element handles. */
export async function elementHandles(array) {
  try { return [...(await array.getProperties()).values()].map(handle => handle.asElement()).filter(Boolean); }
  finally { await array.dispose(); }
}

// Runs in the page. Settles with the first truthy result, or with undefined once the time is over.
function waitForTruthy(predicate, interval, remaining) {
  const timing = globalThis[Symbol.for('bloodwright.clock')]?.native ?? globalThis;
  return new Promise((resolve, reject) => {
    let over = false;
    if (remaining !== null) timing.setTimeout(() => { over = true; resolve(); }, remaining);
    const check = async () => {
      if (over) return;
      try {
        const value = await predicate();
        if (value) resolve(value);
        else if (interval === null) timing.requestAnimationFrame(check);
        else timing.setTimeout(check, interval);
      } catch (error) { reject(error); }
    };
    void check();
  });
}

/** A frame of a page. It keeps its identity while it navigates. */
export class Frame extends queries(Object) {
  #page;
  #id;
  #parent;
  #url = '';
  #name = '';
  #detached = false;
  document = new DocumentState();
  observers = new Set();

  constructor(page, id, parent = null) {
    super();
    this.#page = page;
    this.#id = id;
    this.#parent = parent;
  }

  page() { return this.#page; }
  parentFrame() { return this.#parent; }
  childFrames() { return this.#page.frames().filter(frame => frame.parentFrame() === this); }
  url() { return this.#parent ? this.#url : this.#page.url(); }
  name() { return this.#name; }
  isDetached() { return this.#detached || this.#page.isClosed(); }

  navigated({ url, urlFragment = '', name, loaderId, unreachableUrl }) {
    if (loaderId) this.document.commit(loaderId);
    for (const observe of this.observers) observe({ url, urlFragment, loaderId, unreachableUrl });
    this.#url = url + urlFragment;
    if (name !== undefined) this.#name = name;
  }
  detach() { this.#detached = true; }

  /** The CDP session of the frame's process, and its main world unless that is the session's default. */
  async target() {
    if (!this.#parent) return {};
    return poll(async () => {
      if (this.isDetached()) throw new Error('Frame was detached');
      // A navigation can move the frame to another process.
      const own = (await this.#page.oopifSessions()).find(({ frameId }) => frameId === this.#id);
      if (own) return { sessionId: own.sessionId };
      const { sessionId } = await this.#parent.target();
      const contextId = await this.#page.getFrameDefaultContextId(sessionId, this.#id);
      return contextId === undefined ? undefined : { sessionId, contextId };
    }, this.#page.options.timeout, 'Timed out waiting for the frame to load', this.#page.signal);
  }

  /** The DevTools target of a frame that runs in a process of its own. */
  async ownTargetId() {
    if (!this.#parent) return this.#page.targetId;
    if ((await this.#page.oopifSessions()).some(({ frameId }) => frameId === this.#id)) return this.#id;
    throw new Error("browserContext.newCDPSession: This frame does not have a separate CDP session, it is a part of the parent frame's session");
  }

  /** A locator for the whole document of the frame. */
  root() { return new Locator(this.#page, this.path()); }
  path() { return this.#parent ? [...this.#parent.path(), { kind: 'frame', id: this.#id }] : []; }

  async frameElement() {
    if (!this.#parent) throw new Error('Frame has been detached.');
    if (this.isDetached()) throw new Error('Frame has been detached.');
    const { sessionId, contextId: executionContextId } = await this.#parent.target();
    const { backendNodeId } = await this.#page.sendTo(sessionId, 'DOM.getFrameOwner', { frameId: this.#id });
    const { object } = await this.#page.sendTo(sessionId, 'DOM.resolveNode', { backendNodeId, executionContextId });
    return createHandle(this.#page, this.#parent, sessionId, object);
  }

  frameLocator(selector) { return selector === undefined ? FrameLocator.any(this.#page, this.path()) : this.root().frameLocator(selector); }

  title() { return this.evaluate(() => document.title); }
  content() { return this.evaluate(documentContent); }

  goto(url, { timeout = this.#page.navigationTimeout, ...options } = {}) {
    const { baseURL } = this.#page.options;
    return gotoFrame(this, baseURL ? new URL(url, baseURL).href : url, { ...options, timeout });
  }

  async setContent(html, { timeout = this.#page.navigationTimeout, waitUntil = 'load' } = {}) {
    checkWaitUntil('waitUntil', waitUntil);
    this.document.reopen();
    await this.evaluate(writeDocument, html);
    await waitForFrameState(this, waitUntil, timeout);
  }

  async waitForLoadState(state = 'load', { timeout = this.#page.navigationTimeout } = {}) {
    await waitForFrameState(this, state, timeout);
  }

  waitForNavigation({ timeout = this.#page.navigationTimeout, ...options } = {}) {
    return waitForFrameNavigation(this, { ...options, timeout });
  }

  async waitForURL(url, { timeout = this.#page.navigationTimeout, waitUntil = 'load' } = {}) {
    if (urlMatcher(url, this.#page.options.baseURL)(this.url())) await waitForFrameState(this, waitUntil, timeout);
    else await waitForFrameNavigation(this, { url, waitUntil, timeout });
  }

  async addScriptTag({ url, path, content, type } = {}) {
    if (path) content = await readFile(path, 'utf8') + '\n//# sourceURL=' + path.replace(/\n/g, '');
    if (!url && !content) throw new Error('Provide an object with a `url`, `path` or `content` property');
    return this.evaluateHandle(insertScriptTag, { url, content, type });
  }

  async addStyleTag({ url, path, content } = {}) {
    if (path) content = await readFile(path, 'utf8') + '/*# sourceURL=' + path.replace(/\n/g, '') + '*/';
    if (!url && !content) throw new Error('Provide an object with a `url`, `path` or `content` property');
    return this.evaluateHandle(insertStyleTag, { url, content });
  }

  waitForTimeout(timeout) { return this.#page.waitForTimeout(timeout); }

  get id() { return this.#id ?? this.#page.sessionInfo().frameId; }

  async #evaluate(fn, arg, byValue) {
    return evaluateIn(this.#page, { ...await this.target(), frame: this, arg, byValue }, argument => callSource(fn, argument));
  }

  evaluate(fn, arg) { return this.#evaluate(fn, arg, true); }
  evaluateHandle(fn, arg) { return this.#evaluate(fn, arg, false); }

  async waitForFunction(fn, arg, { timeout = this.#page.options.timeout, polling = 'raf' } = {}) {
    if (polling !== 'raf' && typeof polling !== 'number') throw new Error('Unknown polling option: ' + polling);
    if (polling <= 0) throw new Error('Cannot poll with non-positive interval: ' + polling);
    const interval = polling === 'raf' ? null : polling;
    const ms = operationTimeout(timeout);
    const deadline = ms ? performance.now() + ms : Infinity;
    for (;;) {
      const remaining = ms ? deadline - performance.now() : null;
      if (ms && remaining <= 0) throw new TimeoutError('Timed out waiting for function');
      try {
        const attempt = this.target().then(target => evaluateIn(this.#page, { ...target, frame: this, arg, byValue: false },
          argument => '(' + waitForTruthy + ')(() => ' + callSource(fn, argument) + ', ' + interval + ', ' + remaining + ')'));
        const handle = await (ms ? within(attempt, remaining, this.#page.signal) : attempt);
        if (handle && String(handle) !== 'undefined') return handle;
      } catch (error) {
        // A navigation starts the wait again in the new document.
        if (!/context was destroyed/.test(error.message)) throw error;
      }
    }
  }
}

for (const name of ['locator', 'getByRole', 'getByText', 'getByLabel', 'getByPlaceholder', 'getByTestId', 'getByAltText', 'getByTitle']) {
  Frame.prototype[name] = function (...args) { return this.root()[name](...args); };
}

// The position of the options, after the selector and the values.
const selectorMethods = {
  click: 1, dblclick: 1, hover: 1, focus: 1, check: 1, uncheck: 1, textContent: 1, innerText: 1, innerHTML: 1, inputValue: 1, isVisible: 1,
  isHidden: 1, isChecked: 1, isDisabled: 1, isEditable: 1, isEnabled: 1, tap: 1, setChecked: 2,
  fill: 2, type: 2, press: 2, selectOption: 2, setInputFiles: 2, getAttribute: 2, dispatchEvent: 3,
};
for (const [name, index] of Object.entries(selectorMethods)) {
  Frame.prototype[name] = async function (selector, ...args) {
    const { strict = this.page().options.strictSelectors } = args[index - 1] ?? {};
    const locator = this.locator(selector);
    return (strict ? locator : locator.first())[name](...args);
  };
}
Frame.prototype.dragAndDrop = async function (source, target, options = {}) {
  const { strict = this.page().options.strictSelectors } = options;
  const [from, to] = [source, target].map(selector => strict ? this.locator(selector) : this.locator(selector).first());
  await from.dragTo(to, options);
};
for (const name of [...Object.keys(selectorMethods), 'boundingBox', 'scrollIntoViewIfNeeded', 'selectText', 'screenshot']) {
  ElementHandle.prototype[name] = async function (...args) { return this.root()[name](...args); };
}
