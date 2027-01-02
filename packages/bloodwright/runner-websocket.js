import { globUrlMatcher } from './runner-route.js';

const channel = '__bwWebSocket';

// Runs in the page before its scripts. Each new socket waits for Node to route it or to let it through.
function mockWebSockets(channel) {
  const key = Symbol.for('bloodwright.websockets');
  if (globalThis[key]) return;
  const Native = globalThis.WebSocket;
  const later = globalThis.setTimeout;
  // On a Playwright server, a popup can run before the channel is there.
  const notify = message => { if (globalThis[channel]) globalThis[channel](message); else later(() => notify(message)); };
  const sockets = new Map();
  const report = (socket, type, details) => notify(JSON.stringify({ id: socket.id, type, ...details }));
  const pack = bytes => {
    let text = '';
    for (const byte of bytes) text += String.fromCharCode(byte);
    return { data: btoa(text), binary: true };
  };
  // Calls back at once unless a Blob has to be read, so that messages keep their order.
  const encode = (message, send) => {
    if (message instanceof Blob) void message.arrayBuffer().then(buffer => send(pack(new Uint8Array(buffer))));
    else if (ArrayBuffer.isView(message)) send(pack(new Uint8Array(message.buffer, message.byteOffset, message.byteLength)));
    else if (message instanceof ArrayBuffer) send(pack(new Uint8Array(message)));
    else send({ data: String(message), binary: false });
  };
  const decode = ({ data, binary }, type) => {
    if (!binary) return data;
    const { buffer } = Uint8Array.from(atob(data), char => char.charCodeAt(0));
    return type === 'arraybuffer' ? buffer : new Blob([buffer]);
  };
  const states = { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 };

  class Mock {
    server;
    direct = false;
    buffered = [];

    constructor(socket, protocols) {
      this.socket = socket;
      this.protocols = protocols;
      this.id = crypto.getRandomValues(new Uint32Array(4)).join('-');
      this.state = states.CONNECTING;
      this.binaryType = 'blob';
      this.protocol = this.extensions = '';
      sockets.set(this.id, this);
    }

    open() {
      if (this.state !== states.CONNECTING) return;
      this.extensions = this.server?.extensions ?? '';
      this.protocol = this.server ? this.server.protocol : [this.protocols ?? []].flat()[0] ?? '';
      this.state = states.OPEN;
      this.socket.dispatchEvent(new Event('open', { cancelable: true }));
    }
    receive(data) {
      this.open();
      if (this.state !== states.OPEN) return;
      const { origin } = new URL(this.socket.url);
      this.socket.dispatchEvent(new MessageEvent('message', { data, origin, cancelable: true }));
    }
    forward(message) {
      if (this.server?.readyState === states.CONNECTING) this.buffered.push(message);
      else this.server?.send(message);
    }
    connect() {
      const server = this.server = new Native(this.socket.url, this.protocols);
      server.binaryType = this.binaryType;
      server.onopen = () => {
        for (const message of this.buffered.splice(0)) server.send(message);
        this.open();
      };
      server.onmessage = ({ data }) => {
        if (this.direct) this.receive(data);
        else encode(data, message => report(this, 'server-message', { message }));
      };
      server.onerror = () => this.socket.dispatchEvent(new Event('error', { cancelable: true }));
      server.onclose = ({ code, reason, wasClean }) => this.serverClosed(code, reason, wasClean);
    }
    serverClosed(code, reason, wasClean) {
      if (this.server) this.server.onopen = this.server.onmessage = this.server.onerror = this.server.onclose = null;
      this.server = undefined;
      this.buffered = [];
      if (this.direct) this.closePage(code, reason, wasClean);
      else report(this, 'server-close', { code, reason, wasClean });
      this.release();
    }
    closeServer(code, reason, wasClean) {
      if (!this.server) this.serverClosed(code, reason, wasClean);
      else if (this.server.readyState <= states.OPEN) this.server.close(code, reason);
    }
    closePage(code, reason, wasClean) {
      if (this.state === states.CLOSED) return;
      this.state = states.CLOSED;
      this.socket.dispatchEvent(new CloseEvent('close', { code, reason, wasClean, cancelable: true }));
      if (this.direct) this.closeServer(code, reason, wasClean);
      else report(this, 'page-close', { code, reason, wasClean });
      this.release();
    }
    release() { if (this.state === states.CLOSED && !this.server) sockets.delete(this.id); }
  }

  const mocks = new WeakMap();
  const listeners = new WeakMap();
  class WebSocket extends EventTarget {
    constructor(url, protocols) {
      super();
      const href = new URL(url, document.baseURI).href.replace(/^http/, 'ws');
      Object.defineProperty(this, 'url', { value: href, enumerable: true });
      const mock = new Mock(this, protocols);
      mocks.set(this, mock);
      report(mock, 'create', { url: href, protocols: [protocols ?? []].flat() });
    }
    get readyState() { return mocks.get(this).state; }
    get protocol() { return mocks.get(this).protocol; }
    get extensions() { return mocks.get(this).extensions; }
    get bufferedAmount() { return 0; }
    get binaryType() { return mocks.get(this).binaryType; }
    set binaryType(type) {
      const mock = mocks.get(this);
      mock.binaryType = type;
      if (mock.server) mock.server.binaryType = type;
    }
    send(message) {
      const mock = mocks.get(this);
      if (mock.state === states.CONNECTING) throw new DOMException("Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.", 'InvalidStateError');
      if (mock.state !== states.OPEN) throw new DOMException('WebSocket is already in CLOSING or CLOSED state.');
      if (mock.direct) mock.forward(message);
      else encode(message, message => report(mock, 'page-message', { message }));
    }
    close(code, reason) {
      if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) {
        throw new DOMException(`Failed to execute 'close' on 'WebSocket': The close code must be either 1000, or between 3000 and 4999. ${code} is neither.`, 'InvalidAccessError');
      }
      const mock = mocks.get(this);
      if (mock.state <= states.OPEN) mock.state = states.CLOSING;
      if (mock.direct) mock.closeServer(code, reason, true);
      else report(mock, 'page-close', { code, reason, wasClean: true });
    }
  }
  for (const [name, value] of Object.entries(states)) for (const target of [WebSocket, WebSocket.prototype]) Object.defineProperty(target, name, { value, enumerable: true });
  for (const type of ['open', 'message', 'error', 'close']) {
    Object.defineProperty(WebSocket.prototype, 'on' + type, {
      enumerable: true, configurable: true,
      get() { return listeners.get(this)?.[type] ?? null; },
      set(listener) {
        const own = listeners.get(this) ?? {};
        listeners.set(this, own);
        if (own[type]) this.removeEventListener(type, own[type]);
        own[type] = typeof listener === 'function' ? listener : null;
        if (own[type]) this.addEventListener(type, listener);
      },
    });
  }
  Object.defineProperty(globalThis, 'WebSocket', { value: WebSocket, writable: true, configurable: true });

  Object.defineProperty(globalThis, key, { value({ id, type, message, code, reason, wasClean }) {
    const mock = sockets.get(id);
    if (!mock) return;
    if (type === 'direct') mock.direct = true;
    if (type === 'direct' || type === 'connect') mock.connect();
    else if (type === 'open' && !mock.server) mock.open();
    else if (type === 'to-page') mock.receive(decode(message, mock.binaryType));
    else if (type === 'to-server') mock.forward(decode(message, mock.binaryType));
    else if (type === 'close-page') mock.closePage(code, reason, wasClean);
    else if (type === 'close-server') mock.closeServer(code, reason, wasClean);
  } });
}

export const webSocketSource = '(' + mockWebSockets + ')(' + JSON.stringify(channel) + ')';
const pack = message => typeof message === 'string' ? { data: message, binary: false } : { data: Buffer.from(message).toString('base64'), binary: true };
const unpack = ({ data, binary }) => binary ? Buffer.from(data, 'base64') : data;

/** The page side of a routed WebSocket, as the handler gets it. */
class WebSocketRoute {
  #post;
  #url;
  #protocols;
  #connected = false;
  #page = {};
  #server = {};

  constructor({ url, protocols }, post) {
    this.#url = url;
    this.#protocols = protocols;
    this.#post = post;
  }

  url() { return this.#url; }
  protocols() { return [...this.#protocols]; }
  send(message) { void this.#post({ type: 'to-page', message: pack(message) }); }
  onMessage(handler) { this.#page.message = handler; }
  onClose(handler) { this.#page.close = handler; }
  async close({ code, reason } = {}) { await this.#post({ type: 'close-page', code, reason, wasClean: true }); }
  [Symbol.asyncDispose]() { return this.close(); }

  connectToServer() {
    if (this.#connected) throw new Error('Already connected to the server');
    this.#connected = true;
    void this.#post({ type: 'connect' });
    const close = async ({ code, reason } = {}) => { await this.#post({ type: 'close-server', code, reason, wasClean: true }); };
    return {
      url: () => this.url(),
      protocols: () => this.protocols(),
      send: message => { void this.#post({ type: 'to-server', message: pack(message) }); },
      onMessage: handler => { this.#server.message = handler; },
      onClose: handler => { this.#server.close = handler; },
      close,
      connectToServer: () => { throw new Error('connectToServer must be called on the page-side WebSocketRoute'); },
      [Symbol.asyncDispose]: () => close(),
    };
  }

  /** Lets a socket open that the handler did not connect to the server. */
  async settle() { if (!this.#connected) await this.#post({ type: 'open' }); }

  async receive({ type, message, code, reason, wasClean }) {
    const fromPage = type.startsWith('page');
    const handlers = fromPage ? this.#page : this.#server;
    if (type.endsWith('message')) {
      if (handlers.message) await handlers.message(unpack(message));
      else if (!fromPage) await this.#post({ type: 'to-page', message });
      else if (this.#connected) await this.#post({ type: 'to-server', message });
    } else if (handlers.close) await handlers.close(code, reason);
    else await this.#post({ type: fromPage ? 'close-server' : 'close-page', code, reason, wasClean });
  }
}

/** The WebSocket routes of a page or a context, newest first. */
export class WebSocketRoutes {
  #entries = [];

  constructor(baseURL) { this.baseURL = baseURL?.replace(/^http/, 'ws'); }

  get size() { return this.#entries.length; }
  add(url, handler) {
    if (typeof handler !== 'function') throw new TypeError('Expected a WebSocket route handler');
    let match;
    if (typeof url === 'function') match = href => url(new URL(href));
    else if (url instanceof RegExp) match = href => new RegExp(url).test(href);
    else if (typeof url === 'string') match = globUrlMatcher(url, this.baseURL);
    else throw new TypeError('WebSocket route URL must be a string, RegExp or function');
    this.#entries.unshift({ match, handler });
  }
  find(url) { return this.#entries.find(({ match }) => match(url))?.handler; }
}

/** Replaces WebSocket in every frame of a page, once it has a route. */
export class PageWebSockets {
  #page;
  #installing;
  #sockets = new Map();

  constructor(page) {
    this.#page = page;
    this.routes = new WebSocketRoutes(page.options.baseURL);
  }

  install() {
    return this.#installing ??= (async () => {
      const page = this.#page;
      page.on('protocol', (method, params) => this.#onProtocol(method, params));
      page.on('frameprotocol', (method, params, sessionId) => this.#onProtocol(method, params, sessionId));
      for (const event of ['crash', 'close']) page.on(event, () => this.#drop(() => true));
      await page.installScript(webSocketSource, [['Runtime.addBinding', { name: channel }]]);
      await page.evaluateEverywhere(webSocketSource);
    })();
  }

  #onProtocol(method, params, sessionId) {
    if (method === 'Runtime.bindingCalled') {
      if (params.name === channel) void this.#receive(JSON.parse(params.payload), sessionId, params.executionContextId).catch(this.#fail);
    } else if (method === 'Runtime.executionContextDestroyed') {
      this.#drop(socket => socket.sessionId === sessionId && socket.contextId === params.executionContextId);
    } else if (method === 'Runtime.executionContextsCleared') this.#drop(socket => socket.sessionId === sessionId);
    else if (method === 'Target.detachedFromTarget') this.#drop(socket => socket.sessionId === params.sessionId);
  }

  #fail = error => { if (!this.#page.isClosed()) this.#page.routing.errors.push(error); };

  /** No more messages come from a document that is gone, so its sockets count as closed. */
  #drop(gone) {
    for (const [id, socket] of this.#sockets) {
      if (!gone(socket)) continue;
      this.#sockets.delete(id);
      for (const type of ['page-close', 'server-close']) void socket.route.receive({ type, wasClean: true }).catch(this.#fail);
    }
  }

  async #receive({ id, type, ...details }, sessionId, contextId) {
    if (type !== 'create') return this.#sockets.get(id)?.route.receive({ type, ...details });
    const post = request => this.#page.sendTo(sessionId, 'Runtime.evaluate', {
      expression: 'globalThis[Symbol.for("bloodwright.websockets")]?.(' + JSON.stringify({ id, ...request }) + ')', contextId,
    }).catch(() => {});
    const handler = this.routes.find(details.url) ?? this.#page.context().webSocketRoutes.find(details.url);
    if (!handler) return post({ type: 'direct' });
    const route = new WebSocketRoute(details, post);
    this.#sockets.set(id, { route, sessionId, contextId });
    await handler(route);
    await route.settle();
  }
}
