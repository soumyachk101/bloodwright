import { EventEmitter } from 'node:events';
import { closedMessage, waitForEvent } from './runner-events.js';
import { callSource, evaluateIn } from './runner-handles.js';

/** A web worker of a page. Handles treat it as the frame they belong to. */
export class Worker extends EventEmitter {
  #page;
  #sessionId;
  #url;
  #started = Promise.withResolvers();
  #closed = false;

  constructor(page, sessionId, url) {
    super();
    this.#page = page;
    this.#sessionId = sessionId;
    this.#url = url;
    void this.#started.promise.catch(() => {});
  }

  url() { return this.#url; }
  #closedError() { return new Error(closedMessage(this.#page.closeReason)); }

  async target() {
    await this.#started.promise;
    return { sessionId: this.#sessionId };
  }

  async #evaluate(fn, arg, byValue) {
    return evaluateIn(this.#page, { ...await this.target(), frame: this, arg, byValue }, argument => callSource(fn, argument));
  }
  evaluate(fn, arg) { return this.#evaluate(fn, arg, true); }
  evaluateHandle(fn, arg) { return this.#evaluate(fn, arg, false); }

  async waitForEvent(event, options = {}) {
    const { predicate, timeout = this.#page.options.timeout, signal } = typeof options === 'function' ? { predicate: options } : options;
    if (this.#closed) throw this.#closedError();
    return waitForEvent(this, event, {
      predicate, timeout, signal, scope: this.#page.signal, failures: [[this, 'close', () => this.#closedError()]],
    }).promise;
  }

  /** The worker can evaluate once its script has loaded. */
  started() { this.#started.resolve(); }
  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#started.reject(this.#closedError());
    this.emit('close', this);
  }
}
