import { within } from './runner-page.js';

// Runs in the page. Tells whether the next mouse move starts a drag that the page does not cancel.
function watchForDrag() {
  let started = Promise.resolve(false), dragEvent;
  const onDrag = event => { dragEvent = event; };
  const onMove = () => {
    started = new Promise(resolve => {
      window.addEventListener('dragstart', onDrag, { once: true, capture: true });
      setTimeout(() => resolve(Boolean(dragEvent) && !dragEvent.defaultPrevented), 0);
    });
  };
  window.addEventListener('mousemove', onMove, { once: true, capture: true });
  globalThis.dragStarted = async () => {
    const result = await started;
    window.removeEventListener('mousemove', onMove, { capture: true });
    window.removeEventListener('dragstart', onDrag, { capture: true });
    delete globalThis.dragStarted;
    return result;
  };
}

// A frame that does not answer, for example behind a dialog, does not hold up the mouse.
const frameTimeout = 1000;
const interceptTimeout = 5000;

/**
 * Drag and drop of the page's mouse. As in Playwright, Chrome reports a drag instead of starting one of the
 * operating system, and the moves and the drop that follow are sent as drag events.
 */
export class Drag {
  #page;
  #data;
  #position;

  constructor(page) { this.#page = page; }

  get active() { return this.#data !== undefined; }

  #dispatch(type, modifiers, data = this.#data) {
    return this.#page.send('Input.dispatchDragEvent', { type, ...this.#position, data, modifiers });
  }

  #inFrames(expression) {
    return Promise.all(this.#page.frames().map(frame => within((async () => {
      const { sessionId } = await frame.target();
      const { executionContextId: contextId } = await this.#page.sendTo(sessionId, 'Page.createIsolatedWorld', {
        frameId: frame.id, worldName: this.#page.isoWorld + '_drag',
      });
      const { result } = await this.#page.sendTo(sessionId, 'Runtime.evaluate', { contextId, expression, awaitPromise: true, returnByValue: true });
      return result.value;
    })(), frameTimeout).catch(() => {})));
  }

  /** Moves the mouse with `move`, or moves what is dragged. */
  async move(x, y, modifiers, move) {
    this.#position = { x, y };
    if (this.active) {
      await this.#dispatch('dragOver', modifiers);
      return;
    }
    await this.#inFrames('(' + watchForDrag + ')()');
    const { promise: intercepted, resolve } = Promise.withResolvers();
    const onProtocol = (method, params) => { if (method === 'Input.dragIntercepted') resolve(params.data); };
    this.#page.on('protocol', onProtocol);
    try {
      await this.#page.send('Input.setInterceptDrags', { enabled: true });
      try {
        await move();
        const started = (await this.#inFrames('globalThis.dragStarted?.()')).some(Boolean);
        if (started) this.#data = await within(intercepted, interceptTimeout, this.#page.signal);
      } finally { await this.#page.send('Input.setInterceptDrags', { enabled: false }); }
    } finally { this.#page.off('protocol', onProtocol); }
    if (this.active) await this.#dispatch('dragEnter', modifiers);
  }

  async drop(modifiers) {
    await this.#dispatch('drop', modifiers);
    this.#data = undefined;
  }

  async cancel() {
    await this.#dispatch('dragCancel', undefined, { items: [], dragOperationsMask: 0xFFFF });
    this.#data = undefined;
  }
}
