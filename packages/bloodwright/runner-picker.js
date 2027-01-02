import { setTimeout as delay } from 'node:timers/promises';
import { closedMessage } from './runner-events.js';
import { thrown } from './runner-handles.js';
import {
  asLocator, escapeForTextSelector, getByAltTextSelector, getByLabelSelector, getByPlaceholderSelector, getByTestIdSelector,
  getByTextSelector, getByTitleSelector, pickerSource, stringifySelector,
} from './playwright-picker.js';

const refreshInterval = 1000;
const enterFrame = ' >> internal:control=enter-frame >> ';
const nested = (name, query) => 'internal:' + name + '=' + JSON.stringify(selectorOf(query));
const textOf = ({ text, pattern, flags }) => pattern === undefined ? text : new RegExp(pattern, flags);

const attributeSelectors = { alt: getByAltTextSelector, placeholder: getByPlaceholderSelector, title: getByTitleSelector };

const writers = {
  css: ({ query }) => query,
  engine: ({ part }) => stringifySelector({ parts: [part] }),
  nth: ({ index }) => 'nth=' + index,
  visible: () => 'visible=true',
  or: ({ query }) => nested('or', query),
  and: ({ query }) => nested('and', query),
  chain: ({ query }) => nested('chain', query),
  has: ({ query, negate }) => nested(negate ? 'has-not' : 'has', query),
  frame: () => 'internal:control=enter-frame',
  anyFrame: () => 'internal:control=any-frame',
  filter: ({ query, negate }) => (negate ? 'internal:has-not-text=' : 'internal:has-text=') + escapeForTextSelector(textOf(query), Boolean(query.exact)),
  label: ({ query }) => getByLabelSelector(textOf(query), query),
  text: ({ query }) => getByTextSelector(textOf(query), query),
  attribute: ({ query, attribute }) => attributeSelectors[attribute](textOf(query), query),
  testId: ({ query, attributes }) => getByTestIdSelector(attributes.join(','), textOf(query)),
};

/** The Playwright selector of runner selector steps. */
function selectorOf(steps) {
  return steps.map(step => {
    if (step.kind === 'invalid') throw step.query;
    const write = writers[step.kind];
    if (!write) throw new Error('Cannot highlight a locator with a "' + step.kind + '" step');
    return (step.capture ? '*' : '') + write(step);
  }).join(' >> ');
}

/** Playwright's highlights and element picker for a page, in an isolated world of each of its frames. */
export class Picker {
  #page;
  #settings;
  #world;
  #highlights = new Map();
  #refreshing;
  #picking;

  constructor(page, settings) {
    this.#page = page;
    this.#settings = settings;
    this.#world = page.isoWorld + '_picker';
  }

  /** Calls `fn` with the page side of the picker, `arg`, and `element` if given. */
  async #call(frame, fn, arg, { element, create = true } = {}) {
    const { sessionId } = await frame.target();
    const { executionContextId } = await this.#page.sendTo(sessionId, 'Page.createIsolatedWorld', { frameId: frame.id, worldName: this.#world });
    const { testIdAttribute, engines } = this.#settings();
    const { result: { value: ready } } = await this.#page.sendTo(sessionId, 'Runtime.evaluate', {
      contextId: executionContextId, expression: 'Boolean(globalThis.picker)', returnByValue: true,
    });
    if (!ready && !create) return;
    if (!ready) {
      const { exceptionDetails } = await this.#page.sendTo(sessionId, 'Runtime.evaluate', {
        contextId: executionContextId,
        expression: 'void (globalThis.picker ??= ' + pickerSource + '(' + JSON.stringify(testIdAttribute) + ', ' + JSON.stringify(engines) + '))',
      });
      if (exceptionDetails) throw thrown(exceptionDetails);
    }
    const args = [{ value: arg ?? null }];
    if (element) {
      const { node } = await this.#page.sendTo(sessionId, 'DOM.describeNode', { objectId: element });
      const { object } = await this.#page.sendTo(sessionId, 'DOM.resolveNode', { backendNodeId: node.backendNodeId, executionContextId });
      args.push({ objectId: object.objectId });
    }
    const { result, exceptionDetails } = await this.#page.sendTo(sessionId, 'Runtime.callFunctionOn', {
      executionContextId, functionDeclaration: '(arg, element) => (' + fn + ')(globalThis.picker, arg, element)', arguments: args,
      returnByValue: true, awaitPromise: true,
    });
    if (exceptionDetails) throw thrown(exceptionDetails);
    return result.value;
  }

  async highlight(locator, style) {
    const key = JSON.stringify(locator.selectors);
    const split = locator.selectors.findLastIndex(({ kind }) => kind === 'frame' || kind === 'anyFrame');
    const selector = selectorOf(locator.selectors.slice(split + 1));
    this.#highlights.set(key, { selector, style, locator, split });
    await this.#refresh();
  }

  async unhighlight(locator) {
    if (this.#highlights.delete(JSON.stringify(locator.selectors))) await this.#refresh();
  }

  async clear() {
    this.#highlights.clear();
    await this.#refresh();
    await this.#inFrames(frame => this.#call(frame, ({ injected }) => injected.hideHighlight(), undefined, { create: false }));
  }

  #inFrames(call) { return Promise.all(this.#page.frames().map(frame => call(frame).catch(() => {}))); }

  async #frameOf({ locator, split }) {
    if (split === -1) return this.#page.mainFrame();
    const { id, kind } = locator.selectors[split];
    if (id !== undefined) return this.#page.frameById(id);
    if (kind === 'anyFrame') return (await locator.elementHandles())[0]?.ownerFrame();
    const Locator = locator.constructor;
    const [host] = await new Locator(this.#page, locator.selectors.slice(0, split)).elementHandles();
    return host?.contentFrame();
  }

  /** Draws the highlights, then once a second again for new documents. */
  async #refresh() {
    const refreshing = this.#refreshing = {};
    await this.#draw();
    if (this.#refreshing !== refreshing || !this.#highlights.size) return;
    void (async () => {
      while (this.#refreshing === refreshing && this.#highlights.size && !this.#page.isClosed()) {
        await delay(refreshInterval, undefined, { signal: this.#page.signal, ref: false });
        if (this.#refreshing === refreshing) await this.#draw();
      }
    })().catch(() => {});
  }

  async #draw() {
    const frames = new Map();
    for (const highlight of this.#highlights.values()) {
      const frame = await this.#frameOf(highlight).catch(() => {});
      if (frame) frames.set(frame, [...frames.get(frame) ?? [], { selector: highlight.selector, cssStyle: highlight.style }]);
    }
    await this.#inFrames(frame => this.#call(frame, ({ injected }, list) => injected.setHighlights(
      list.map(({ selector, cssStyle }) => ({ selector: injected.parseSelector(selector), cssStyle }))), frames.get(frame) ?? [], { create: frames.has(frame) }));
  }

  /** Resolves with a selector for the element that is clicked. */
  async pick() {
    await this.cancel();
    const { promise, resolve, reject } = Promise.withResolvers();
    const picking = this.#picking = { reject };
    const watched = new Set();
    const watch = async frame => {
      if (watched.has(frame)) return;
      watched.add(frame);
      try {
        const selector = await this.#call(frame, (picker, testIdAttributeName) => new Promise(picked => {
          picker.recorder ??= picker.createRecorder();
          picker.stop = () => {
            picker.recorder.setUIState({ mode: 'none', language: 'javascript', testIdAttributeName, overlay: { offsetX: 0 } }, {});
            picked(null);
          };
          picker.recorder.setUIState({ mode: 'inspecting', language: 'javascript', testIdAttributeName, overlay: { offsetX: 0 } }, {
            elementPicked: async info => picked(info.selector),
          });
        }), this.#settings().testIdAttribute);
        if (selector) resolve(await this.#fullSelector(frame, selector));
      } catch {
        // A navigation ends the wait in the old document. The next round starts it in the new one.
      } finally { watched.delete(frame); }
    };
    const closed = () => reject(new Error(closedMessage(this.#page.closeReason)));
    this.#page.once('close', closed);
    void (async () => {
      while (this.#picking === picking && !this.#page.isClosed()) {
        for (const frame of this.#page.frames()) void watch(frame);
        await delay(100, undefined, { signal: this.#page.signal, ref: false });
      }
    })().catch(() => {});
    void this.#page.send('Page.bringToFront').catch(() => {});
    try { return await promise; }
    finally {
      this.#page.off('close', closed);
      if (this.#picking === picking) this.#picking = undefined;
      await this.#stop();
    }
  }

  #stop() {
    return this.#inFrames(frame => this.#call(frame, picker => picker.stop?.(), undefined, { create: false }));
  }

  async cancel() {
    const picking = this.#picking;
    if (!picking) return;
    this.#picking = undefined;
    picking.reject(new Error('Locator picking was cancelled'));
    await this.#stop();
  }

  #generate(frame, handle) {
    return this.#call(frame, ({ injected }, _, element) => injected.generateSelectorSimple(element), undefined, { element: handle.remote().objectId });
  }

  /** The selector of the first match, seen from the frame with the id `root` or from the page, and the code for it. */
  async normalize(locator, root) {
    const [element] = await locator.first().elementHandles();
    if (!element) throw new Error('No element matching ' + selectorOf(locator.selectors.filter(({ id }) => id === undefined)));
    try {
      const frame = await element.ownerFrame();
      const selector = await this.#fullSelector(frame, await this.#generate(frame, element), root);
      return { selector, name: asLocator('javascript', selector) };
    } finally { await element.dispose(); }
  }

  async #fullSelector(frame, selector, root) {
    const path = [selector];
    for (let child = frame; child.parentFrame() && child.id !== root; child = child.parentFrame()) {
      const element = await child.frameElement();
      path.unshift(await this.#generate(child.parentFrame(), element));
      await element.dispose();
    }
    return path.join(enterFrame);
  }
}
