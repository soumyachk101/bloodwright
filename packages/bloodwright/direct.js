import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { openRawWebSocketTransport, pipeTransport, webSocketTransport } from './cdp-transport.js';
import { discoverBrowser, launchBrowser, launchBrowserPipe, operationTimeout, timeoutSignal } from './launcher.js';
import { sandboxOptional, startBrowser } from './linux-sandbox.js';

const maxDiscoveryBytes = 65_536;

function endpointUrl(input) {
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new Error('Expected a valid CDP URL');
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error('CDP URL must use HTTP(S) or WS(S) without user information or a fragment');
  }
  return url;
}

async function discoveryPayload(body) {
  if (!body) throw new Error('CDP discovery returned invalid JSON');
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let json = '';
  let complete = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxDiscoveryBytes) throw new Error('CDP discovery response was too large');
      json += decoder.decode(value, { stream: true });
    }
    complete = true;
    return JSON.parse(json + decoder.decode());
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function discoverWebSocket(input, timeout, signal, headers) {
  const url = endpointUrl(input);
  if (url.protocol === 'ws:' || url.protocol === 'wss:') return url;
  url.pathname = url.pathname.replace(/\/$/, '') + '/json/version';
  const response = await fetch(url, {
    redirect: 'error',
    headers,
    signal: timeout ? AbortSignal.any([timeoutSignal(timeout), ...(signal ? [signal] : [])]) : signal,
  }).catch(() => {
    signal?.throwIfAborted();
    throw new Error('CDP HTTP discovery failed');
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('CDP discovery returned HTTP ' + response.status);
  }
  const payload = await discoveryPayload(response.body).catch(() => {
    signal?.throwIfAborted();
    throw new Error('CDP discovery returned invalid or oversized JSON');
  });
  const ws = endpointUrl(payload?.webSocketDebuggerUrl);
  if (ws.protocol !== 'ws:' && ws.protocol !== 'wss:') throw new Error('CDP discovery did not return a WebSocket URL');
  if (url.protocol === 'https:' && ws.protocol !== 'wss:') throw new Error('HTTPS discovery returned an insecure WebSocket URL');
  if (ws.hostname !== url.hostname || (ws.port || (ws.protocol === 'wss:' ? '443' : '80'))
      !== (url.port || (url.protocol === 'https:' ? '443' : '80'))) {
    throw new Error('CDP discovery returned a different WebSocket host or port');
  }
  return ws;
}

async function openWebSocket(url, timeout, signal, headers) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const socket = headers ? new WebSocket(url, { headers }) : new WebSocket(url);
    const timer = timeout ? setTimeout(() => fail('CDP WebSocket connection timed out'), timeout) : undefined;
    function cleanup() {
      clearTimeout(timer);
      socket.removeEventListener('open', open);
      socket.removeEventListener('error', error);
      socket.removeEventListener('close', error);
      signal?.removeEventListener('abort', abort);
    }
    function fail(message) {
      cleanup();
      socket.close();
      reject(new Error(message));
    }
    function error() {
      fail('CDP WebSocket connection failed');
    }
    function abort() {
      cleanup();
      socket.close();
      reject(signal.reason);
    }
    function open() {
      cleanup();
      resolve(socket);
    }
    socket.addEventListener('open', open);
    socket.addEventListener('error', error);
    socket.addEventListener('close', error);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export class CDPClient extends EventEmitter {
  #transport;
  #timeout;
  #pending = new Map();
  #id = 0;
  #finished = false;
  #closing;
  #local;

  constructor(transport, timeout, local) {
    super();
    this.#transport = typeof transport.addEventListener === 'function' ? webSocketTransport(transport) : transport;
    this.#timeout = timeout;
    this.#local = local;
    const finish = reason => this.#finish(reason);
    this.#transport.listen({ message: data => this.#handle(data), error: finish, close: finish });
  }

  get pid() {
    return this.#local?.pid;
  }

  /** The Playwright server that carries the messages. It attaches to every page too, and lets new ones run when it is done. */
  get server() { return this.#transport.server; }

  /** The browser's process, when this client launched it. */
  get process() { return this.#local?.child; }

  #finish(reason) {
    if (this.#finished) return;
    this.#finished = true;
    for (const { timer, reject } of this.#pending.values()) {
      clearTimeout(timer);
      reject(new Error(reason));
    }
    this.#pending.clear();
    if (!this.#closing) {
      this.#transport.close();
      if (this.#local) void this.#local.close().catch(() => {});
    }
    this.emit('disconnect');
  }

  #handle(data) {
    let message;
    try {
      if (typeof data !== 'string') throw new Error();
      message = JSON.parse(data);
      if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error();
    } catch {
      this.#finish('Invalid CDP message');
      return;
    }
    if (typeof message.id === 'number') {
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        const error = new Error(typeof message.error.message === 'string' ? message.error.message : 'CDP command failed');
        if (typeof message.error.code === 'number') error.code = message.error.code;
        pending.reject(error);
      } else {
        pending.resolve(message.result ?? {});
      }
    } else if (typeof message.method === 'string') {
      if (message.method === 'Target.detachedFromTarget') this.#rejectSession(message.params?.sessionId);
      this.emit('event', message);
    }
  }

  /** Chrome does not answer the commands that a closed page still had to run. */
  #rejectSession(sessionId) {
    for (const [id, pending] of this.#pending) {
      if (!sessionId || pending.sessionId !== sessionId) continue;
      this.#pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(new Error('CDP session closed: Target page, context or browser has been closed'));
    }
  }

  async send(method, params = {}, sessionId, onDispatch) {
    if (this.#finished || !this.#transport.isOpen()) throw new Error('CDP client is closed');
    const id = ++this.#id;
    const payload = JSON.stringify({ id, method, params, sessionId });
    return new Promise((resolve, reject) => {
      const timer = this.#timeout ? setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error('CDP command timed out: ' + method));
      }, this.#timeout) : undefined;
      this.#pending.set(id, { resolve, reject, timer, sessionId });
      try {
        onDispatch?.();
        this.#transport.send(payload);
      } catch (error) {
        this.#pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  sendBatch(commands, { settled = false } = {}) {
    const combine = list => (settled ? Promise.allSettled(list) : Promise.all(list));
    if (!commands.length) return Promise.resolve([]);
    if (commands.length === 1 || Object.hasOwn(this, 'send') || typeof this.#transport.sendBatch !== 'function') {
      return combine(commands.map(([method, params = {}, sessionId]) => this.send(method, params, sessionId)));
    }
    if (this.#finished || !this.#transport.isOpen()) {
      const err = new Error('CDP client is closed');
      return settled ? Promise.resolve(commands.map(() => ({ status: 'rejected', reason: err }))) : Promise.reject(err);
    }
    const count = commands.length;
    const payloads = new Array(count);
    const ids = new Array(count);
    const baseId = this.#id;
    try {
      for (let i = 0; i < count; i++) {
        const [method, params = {}, sessionId] = commands[i];
        const id = baseId + i + 1;
        ids[i] = id;
        payloads[i] = JSON.stringify({ id, method, params, sessionId });
      }
    } catch (error) {
      return settled ? Promise.resolve(commands.map(() => ({ status: 'rejected', reason: error }))) : Promise.reject(error);
    }
    this.#id = baseId + count;
    const promises = new Array(count);
    const entries = new Array(count);
    for (let i = 0; i < count; i++) {
      const [method, , sessionId] = commands[i];
      const id = ids[i];
      promises[i] = new Promise((resolve, reject) => {
        const timer = this.#timeout ? setTimeout(() => {
          this.#pending.delete(id);
          reject(new Error('CDP command timed out: ' + method));
        }, this.#timeout) : undefined;
        const entry = { resolve, reject, timer, sessionId };
        entries[i] = entry;
        this.#pending.set(id, entry);
      });
    }
    try {
      this.#transport.sendBatch(payloads);
    } catch (error) {
      for (let i = 0; i < count; i++) {
        this.#pending.delete(ids[i]);
        clearTimeout(entries[i].timer);
        entries[i].reject(error);
      }
    }
    return combine(promises);
  }

  // Chrome holds localStorage writes for up to 5 seconds and can quit without saving them. Saving one site's writes
  // saves every site's, so once the pages are closed this makes a write of its own and has Chrome save that.
  async #savePages() {
    await this.send('Target.setDiscoverTargets', { discover: true });
    const pages = new Set((await this.send('Target.getTargets')).targetInfos
      .filter(({ type }) => type === 'page').map(({ targetId }) => targetId));
    if (!pages.size) return;
    let forget;
    const closed = new Promise(resolve => {
      forget = targetId => { if (pages.delete(targetId) && !pages.size) resolve(); };
    });
    // A headed browser quits with its last page, and storage commands need one.
    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank', background: true });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    this.on('event', ({ method, params }) => { if (method === 'Target.targetDestroyed') forget(params.targetId); });
    await Promise.all([...pages].map(id => this.send('Target.closeTarget', { targetId: id }).catch(() => forget(id))));
    await closed;
    // Chrome keeps its own pages out of the browsing history.
    await this.send('Page.navigate', { url: 'chrome://terms/' }, sessionId);
    await this.send('Runtime.evaluate', { expression: 'localStorage.setItem("saved", "")' }, sessionId);
    // Clearing the site saves at once, but the first command can overtake the write. The last one clears a site with no
    // data, which Chrome answers only after the save.
    for (const origin of ['chrome://terms', 'chrome://terms', 'https://bloodwright.invalid']) {
      await this.send('Storage.clearDataForOrigin', { origin, storageTypes: 'local_storage' }, sessionId);
    }
  }

  async close() {
    if (this.#closing) return this.#closing;
    if (this.#local?.persistentProfile && !this.#finished) {
      this.#closing = Promise.resolve().then(async () => {
        const limit = new AbortController();
        const ended = () => limit.abort();
        this.once('disconnect', ended);
        await Promise.race([
          this.#savePages().catch(() => {}),
          delay(4000, undefined, { signal: limit.signal }).catch(() => {}),
        ]);
        this.off('disconnect', ended);
        limit.abort();
        const requested = this.send('Browser.close').catch(() => {});
        try {
          await this.#local.close(true);
        } finally {
          this.#finish('CDP client is closed');
          this.#transport.close();
          await requested;
        }
      });
      return this.#closing;
    }
    this.#finish('CDP client is closed');
    await this.#local?.close();
  }
}

async function connect(endpoint, timeout, local, signal, headers, adapt) {
  const url = await discoverWebSocket(endpoint, timeout, signal, headers);
  const transport = url.protocol === 'ws:'
    ? await openRawWebSocketTransport(url, timeout, signal, headers)
    : webSocketTransport(await openWebSocket(url, timeout, signal, headers));
  if (!adapt) return new CDPClient(transport, timeout, local);
  const abort = () => transport.close();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    return new CDPClient(await adapt(transport), timeout, local);
  } catch (error) {
    transport.close();
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

async function launchWebSocket(options, timeout, signal) {
  const local = await launchBrowser(options, signal);
  try {
    return await connect(local.endpoint, timeout, local, signal);
  } catch (error) {
    await local.close();
    throw error;
  }
}

async function launchPipe(options, timeout, signal, fallbackToWebSocket = false) {
  const local = await launchBrowserPipe(options, signal);
  const client = new CDPClient(pipeTransport(local.pipeIn, local.pipeOut), timeout, local);
  const abort = () => { void client.close().catch(() => {}); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    signal?.throwIfAborted();
    await client.send('Browser.getVersion');
    return client;
  } catch (error) {
    await client.close();
    signal?.throwIfAborted();
    if (fallbackToWebSocket && local.engine === 'blood' && /^CDP pipe (?:closed|failed)$/.test(error.message)) {
      return launchWebSocket(options, timeout, signal);
    }
    throw new Error('Browser exited before its DevTools pipe was ready or did not respond: ' + error.message + local.exitHelp, { cause: error });
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

export async function connectDirect(endpoint, { timeout } = {}) {
  return connect(endpoint, operationTimeout(timeout));
}

export async function launchDirect(options = {}, signal) {
  if (!options[sandboxOptional] || options.cdpUrl !== undefined) return launchOnce(options, signal);
  const browser = await discoverBrowser(options);
  return startBrowser(browser, options, () => {
    signal?.throwIfAborted();
    return launchOnce({ ...options, ...browser }, signal);
  });
}

async function launchOnce(options, signal) {
  const timeout = operationTimeout(options.timeout);
  if (options.profile !== undefined) {
    if (typeof options.profile !== 'string' || !options.profile) throw new TypeError('Profile must be a non-empty directory path');
    if (options.cdpUrl !== undefined) throw new Error('Profile requires a locally launched browser; omit cdpUrl');
  }
  if (options.cdpUrl !== undefined) return connect(options.cdpUrl, timeout, undefined, signal, options.headers, options.adaptTransport);
  if (options.transport === 'pipe' || (options.transport !== 'websocket' && process.platform !== 'win32')) {
    return launchPipe(options, timeout, signal, options.transport === undefined);
  }
  return launchWebSocket(options, timeout, signal);
}
