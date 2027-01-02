import { EventEmitter } from 'node:events';
import { AbortError, closedMessage, TimeoutError } from './runner-events.js';
import { operationTimeout } from './launcher.js';

const roots = new WeakMap();

// Sessions attach below one extra browser session, so the runner's own target events stay unchanged.
function rootSession(client) {
  let root = roots.get(client);
  if (!root) {
    roots.set(client, root = client.send('Target.attachToBrowserTarget').then(({ sessionId }) => sessionId));
    root.catch(() => roots.delete(client));
  }
  return root;
}

/** A raw DevTools session of a page, a frame, a service worker or the browser. */
export class CDPSession extends EventEmitter {
  #client;
  #sessionId;
  #parentId;
  #closed = false;
  #pending = new Set();
  #onEvent = ({ method, params, sessionId }) => {
    if (sessionId === this.#sessionId) {
      this.emit(method, params);
      this.emit('event', { method, params });
    } else if (method === 'Target.detachedFromTarget' && params.sessionId === this.#sessionId) this.#close();
  };
  #close = () => {
    if (this.#closed) return;
    this.release();
    this.emit('close', this);
  };

  constructor(client, sessionId, parentId) {
    super();
    this.setMaxListeners(0);
    this.#client = client;
    this.#sessionId = sessionId;
    this.#parentId = parentId;
    client.on('event', this.#onEvent);
    client.once('disconnect', this.#close);
  }

  static async attach(client, targetId) {
    const parentId = targetId && await rootSession(client);
    const { sessionId } = targetId
      ? await client.send('Target.attachToTarget', { targetId, flatten: true }, parentId)
      : await client.send('Target.attachToBrowserTarget');
    return new CDPSession(client, sessionId, parentId);
  }

  /** Ends this object without a `close` event. The browser keeps the session, and so what it changed. */
  release() {
    this.#closed = true;
    this.#client.off('event', this.#onEvent);
    this.#client.off('disconnect', this.#close);
    for (const stop of this.#pending) stop();
  }

  async send(method, params, { timeout = 0, signal } = {}) {
    if (this.#closed) throw new Error('cdpSession.send: ' + closedMessage());
    signal?.throwIfAborted();
    const ms = operationTimeout(timeout);
    const { promise: stopped, reject } = Promise.withResolvers();
    const closed = () => reject(new Error('cdpSession.send: ' + closedMessage()));
    const abort = () => reject(new AbortError('The operation was aborted', { cause: signal.reason }));
    const timer = ms ? setTimeout(() => reject(new TimeoutError('cdpSession.send: Timeout ' + ms + 'ms exceeded.')), ms) : undefined;
    this.#pending.add(closed);
    signal?.addEventListener('abort', abort, { once: true });
    const sent = this.#client.send(method, params, this.#sessionId).catch(error => {
      throw new Error('cdpSession.send: ' + (this.#closed ? closedMessage() : 'Protocol error (' + method + '): ' + error.message));
    });
    try { return await Promise.race([sent, stopped]); }
    finally {
      clearTimeout(timer);
      this.#pending.delete(closed);
      signal?.removeEventListener('abort', abort);
    }
  }

  async detach() {
    if (this.#closed) throw new Error('cdpSession.detach: ' + closedMessage());
    await this.#client.send('Target.detachFromTarget', { sessionId: this.#sessionId }, this.#parentId);
    this.#close();
  }
}
