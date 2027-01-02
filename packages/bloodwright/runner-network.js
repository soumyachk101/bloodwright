import { EventEmitter } from 'node:events';
import { closedMessage, waitForEvent } from './runner-events.js';
import { lazy } from './runner-lazy.js';

const historyLimit = 100;
const resourceTypes = new Set(['document', 'stylesheet', 'image', 'media', 'font', 'script', 'texttrack', 'xhr', 'fetch', 'eventsource',
  'websocket', 'manifest', 'ping', 'cspreport']);
const withoutFragment = url => url.replace(/#.*$/, '');
const headersSize = headers => headers.reduce((size, { name, value }) => size + name.length + value.length + 4, 0);
const milliseconds = seconds => (seconds * 1e6 | 0) / 1e3;

/** Lists headers, with one entry per line of a value that CDP joined. */
export const headerList = (headers, separator) => Object.entries(headers ?? {}).filter(([, value]) => value !== undefined)
  .flatMap(([name, value]) => (separator ? String(value).split(separator) : [String(value)]).map(line => ({ name, value: line })));
const headerValues = (list, name) => list.filter(header => header.name.toLowerCase() === name.toLowerCase()).map(({ value }) => value);
const joinValues = (name, values) => values.length ? values.join(name.toLowerCase() === 'set-cookie' ? '\n' : ', ') : null;
export function headerObject(list) {
  const grouped = new Map();
  for (const { name, value } of list) {
    const key = name.toLowerCase();
    if (grouped.has(key)) grouped.get(key).push(value);
    else grouped.set(key, [value]);
  }
  return Object.fromEntries([...grouped].map(([name, values]) => [name, joinValues(name, values)]));
}

function parsePostData(data, contentType = '') {
  if (data === null) return null;
  if (contentType.includes('application/x-www-form-urlencoded')) return Object.fromEntries(new URLSearchParams(data));
  try { return JSON.parse(data); }
  catch { throw new Error('POST data is not a valid JSON object: ' + data); }
}

function postDataOf(request) {
  const entries = (request.postDataEntries ?? []).filter(entry => entry.bytes);
  if (entries.length) return Buffer.concat(entries.map(entry => Buffer.from(entry.bytes, 'base64')));
  return request.postData === undefined ? null : Buffer.from(request.postData);
}

export class Request {
  #event;
  #frame;
  #serviceWorker;
  #untilClosed;
  #headers;
  #rawHeaders = Promise.withResolvers();
  /** The body of a mocked response that Chrome does not keep. */
  bodyOverride;
  #postData;
  #overrides = {};
  #redirectedFrom;
  #redirectedTo = null;
  #response = Promise.withResolvers();
  #received = null;
  #failure = null;
  #timing = { startTime: 0, domainLookupStart: -1, domainLookupEnd: -1, connectStart: -1, secureConnectionStart: -1,
    connectEnd: -1, requestStart: -1, responseStart: -1, responseEnd: -1 };

  constructor(event, frame, redirectedFrom = null, untilClosed = promise => promise, serviceWorker = null) {
    this.#event = event;
    this.#frame = frame;
    this.#serviceWorker = serviceWorker;
    this.#untilClosed = untilClosed;
    this.#headers = headerList(event.request.headers);
    this.#postData = postDataOf(event.request);
    this.#redirectedFrom = redirectedFrom;
    if (redirectedFrom) redirectedFrom.#redirectedTo = this;
  }

  url() { return this.#overrides.url ?? withoutFragment(this.#event.request.url); }
  method() { return this.#overrides.method ?? this.#event.request.method; }
  resourceType() {
    const type = (this.#event.type ?? 'Other').toLowerCase();
    return resourceTypes.has(type) ? type : 'other';
  }
  headers() { return headerObject(this.#overrides.headers ?? this.#headers); }
  async headersArray() { return (await this.rawHeaders()).map(header => ({ ...header })); }
  async allHeaders() { return headerObject(await this.rawHeaders()); }
  async headerValue(name) { return joinValues(name, headerValues(await this.rawHeaders(), name)); }
  postDataBuffer() { return this.#overrides.postData ?? this.#postData; }
  postData() { return this.postDataBuffer()?.toString('utf8') ?? null; }
  postDataJSON() { return parsePostData(this.postData(), this.headers()['content-type']); }
  isNavigationRequest() { return this.#event.type === 'Document' && this.#event.requestId === this.#event.loaderId; }
  serviceWorker() { return this.#serviceWorker; }
  redirectedFrom() { return this.#redirectedFrom; }
  redirectedTo() { return this.#redirectedTo; }
  failure() { return this.#failure === null ? null : { errorText: this.#failure }; }
  response() { return this.#untilClosed(this.#response.promise); }
  existingResponse() { return this.#received; }
  timing() { return this.#timing; }
  async sizes() {
    const response = await this.response();
    if (!response) throw new Error('Unable to fetch sizes for failed request');
    return response.measure();
  }
  frame() {
    if (this.#serviceWorker) throw new Error('Service Worker requests do not have an associated frame.');
    if (!this.#frame) throw new Error('Frame for this navigation request is not available');
    return this.#frame;
  }

  get isFavicon() { return withoutFragment(this.#event.request.url).endsWith('/favicon.ico') || Boolean(this.#redirectedFrom?.isFavicon); }
  get event() { return this.#event; }
  /** The headers that JavaScript asked for, before any override. */
  get provisionalHeaders() { return this.#headers; }

  async rawHeaders() {
    return this.#overrides.headers ?? this.#untilClosed(this.#rawHeaders.promise);
  }
  /** Records what the network stack sent. Without it, the provisional headers stand in. */
  setRawHeaders(headers) { this.#rawHeaders.resolve(headers ?? this.#headers); }

  /** A paused request is the most complete view of what will be sent. */
  intercept(paused, headers = headerList(paused.headers)) {
    this.#headers = headers;
    this.#postData = postDataOf(paused);
    this.setRawHeaders(headerList(paused.headers, '\n'));
  }
  override({ url, method, headers, postData }) {
    if (url) this.#overrides.url = url;
    if (method) this.#overrides.method = method;
    if (headers) this.#overrides.headers = headerList(headers);
    if (typeof postData === 'string' || postData instanceof Uint8Array) this.#overrides.postData = Buffer.from(postData);
    else if (postData) this.#overrides.postData = Buffer.from(JSON.stringify(postData));
  }
  get overrides() { return this.#overrides; }

  respond(response, timing) {
    this.#received = response;
    Object.assign(this.#timing, timing);
    this.#response.resolve(response);
  }
  end(timestamp) {
    const elapsed = this.#received && timestamp !== undefined ? milliseconds(timestamp - this.#event.timestamp) : -1;
    const timing = this.#timing;
    timing.responseEnd = Math.max(elapsed, timing.responseStart);
    if (timing.responseStart === -1) timing.responseStart = timing.responseEnd;
  }
  fail(errorText) {
    this.#failure = errorText;
    this.#response.resolve(null);
  }
}

export class Response {
  #request;
  #url;
  #payload;
  #headers;
  #rawHeaders = Promise.withResolvers();
  #headersSize = Promise.withResolvers();
  #transfer = Promise.withResolvers();
  #readBody;
  #body;
  #finished = Promise.withResolvers();
  #untilClosed;

  constructor(request, payload, readBody, untilClosed = promise => promise) {
    this.#request = request;
    this.#url = request.url();
    this.#payload = payload;
    this.#headers = headerList(payload.headers);
    this.#readBody = readBody;
    this.#untilClosed = untilClosed;
  }

  url() { return this.#url; }
  status() { return this.#payload.status; }
  statusText() { return this.#payload.statusText || lazy.http.STATUS_CODES[this.status()] || ''; }
  ok() { return this.status() === 0 || this.status() >= 200 && this.status() <= 299; }
  headers() { return headerObject(this.#headers); }
  async headersArray() { return (await this.#raw()).map(header => ({ ...header })); }
  async allHeaders() { return headerObject(await this.#raw()); }
  async headerValue(name) { return joinValues(name, await this.headerValues(name)); }
  async headerValues(name) { return headerValues(await this.#raw(), name); }
  fromServiceWorker() { return Boolean(this.#payload.fromServiceWorker); }
  request() { return this.#request; }
  frame() { return this.#request.frame(); }
  async serverAddr() {
    const { remoteIPAddress: ipAddress, remotePort: port } = this.#payload;
    return ipAddress && typeof port === 'number' ? { ipAddress, port } : null;
  }
  async securityDetails() {
    const { protocol, subjectName, issuer, validFrom, validTo } = this.#payload.securityDetails ?? {};
    return Object.fromEntries(Object.entries({ protocol, subjectName, issuer, validFrom, validTo }).filter(([, value]) => value !== undefined));
  }
  async httpVersion() {
    const { protocol } = this.#payload;
    return !protocol || protocol === 'http/1.1' ? 'HTTP/1.1' : protocol === 'h2' ? 'HTTP/2.0' : protocol;
  }
  /** Resolves with null, or with the error when loading the body failed. */
  async finished() {
    const errorText = await this.#untilClosed(this.#finished.promise);
    return errorText ? new Error(errorText) : null;
  }
  async body() {
    return this.#body ??= this.#untilClosed(this.#finished.promise).then(errorText => {
      if (this.status() >= 300 && this.status() <= 399) throw new Error('Response body is unavailable for redirect responses');
      if (this.#request.bodyOverride) return this.#request.bodyOverride;
      if (errorText) throw new Error('Response body is unavailable: the request failed');
      return this.#readBody();
    });
  }
  async text() { return (await this.body()).toString('utf8'); }
  async json() { return JSON.parse(await this.text()); }

  async measure() {
    const request = this.#request;
    const requestHeaders = await request.rawHeaders();
    const raw = await this.#raw();
    const responseHeadersSize = await this.#untilClosed(this.#headersSize.promise) ?? 17 + this.statusText().length + headersSize(raw);
    const received = await this.#untilClosed(this.#transfer.promise);
    const responseBodySize = received === null ? Number(headerValues(raw, 'content-length')[0] ?? 0) : received - responseHeadersSize;
    return {
      requestBodySize: request.postDataBuffer()?.length ?? 0,
      requestHeadersSize: 12 + request.method().length + new URL(request.url()).pathname.length + headersSize(requestHeaders),
      responseBodySize,
      responseHeadersSize,
    };
  }

  #raw() { return this.#untilClosed(this.#rawHeaders.promise); }
  setRawHeaders(headers, size) {
    this.#rawHeaders.resolve(headers ?? this.#headers);
    this.#headersSize.resolve(size);
  }
  finish(errorText = null, transferSize = null) {
    this.#transfer.resolve(transferSize);
    this.#finished.resolve(errorText);
  }
}

/** Matches responses with the headers Chrome reports separately, in any order and once per redirect. */
class RawHeaders {
  #entries = new Map();

  #entry(requestId) {
    let entry = this.#entries.get(requestId);
    if (!entry) this.#entries.set(requestId, entry = { sent: [], received: [], responses: [], cached: false, done: false });
    return entry;
  }
  #match(requestId, entry, index) {
    const response = entry.responses[index], sent = entry.sent[index], received = entry.received[index];
    if (response && sent) response.request().setRawHeaders(headerList(sent.headers, '\n'));
    if (response && received) response.setRawHeaders(headerList(received.headers, '\n'), received.headersText?.length ?? 0);
    if (entry.done && entry.responses.length <= entry.received.length) this.#entries.delete(requestId);
  }

  sent(params) {
    const entry = this.#entry(params.requestId);
    this.#match(params.requestId, entry, entry.sent.push(params) - 1);
  }
  received(params) {
    const entry = this.#entry(params.requestId);
    this.#match(params.requestId, entry, entry.received.push(params) - 1);
  }
  cached(requestId) { this.#entry(requestId).cached = true; }
  isCached(requestId) { return Boolean(this.#entries.get(requestId)?.cached); }
  respond(requestId, response, expected) {
    if (!expected || this.isCached(requestId)) {
      response.request().setRawHeaders(null);
      response.setRawHeaders(null, null);
      return;
    }
    const entry = this.#entry(requestId);
    this.#match(requestId, entry, entry.responses.push(response) - 1);
  }
  done(requestId) {
    const entry = this.#entries.get(requestId);
    if (!entry) return;
    entry.done = true;
    if (entry.responses.length <= entry.received.length) this.#entries.delete(requestId);
  }
  clear() { this.#entries.clear(); }
}

export class WebSocket extends EventEmitter {
  #page;
  #url;
  #closed = false;
  announced = false;
  failed = false;

  constructor(page, url) {
    super();
    this.#page = page;
    this.#url = withoutFragment(url);
  }

  url() { return this.#url; }
  isClosed() { return this.#closed; }

  async waitForEvent(event, options = {}) {
    const { predicate, timeout = this.#page.options.timeout, signal } = typeof options === 'function' ? { predicate: options } : options;
    const closed = () => new Error(closedMessage(this.#page.closeReason));
    return waitForEvent(this, event, { predicate, timeout, signal, scope: this.#page.signal, failures: [
      [this, 'socketerror', () => new Error('Socket error')],
      [this, 'close', () => new Error('Socket closed')],
      [this.#page, 'close', closed],
    ] }).promise;
  }

  frame(name, { opcode, payloadData }) {
    if (payloadData) this.emit(name, { payload: opcode === 2 ? Buffer.from(payloadData, 'base64') : payloadData });
  }
  close() {
    this.#closed = true;
    this.emit('close', this);
  }
}

/** Turns the network events of a page, its out-of-process frames and its workers into page and context events. */
export class PageNetwork {
  #page;
  #emit;
  #requests = new Map();
  #sockets = new Map();
  #history = [];
  #rawHeaders = new RawHeaders();
  #closed = Promise.withResolvers();
  #holding = false;
  /** Requests that have not paused yet. Playwright never reports one that Chrome sends without pausing it. */
  #held = new Map();
  #paused = new Map();

  constructor(page, emit) {
    this.#page = page;
    this.#emit = emit;
    this.#closed.promise.catch(() => {});
  }

  requests() { return [...this.#history]; }
  request(requestId) { return this.#requests.get(requestId); }
  untilClosed = promise => Promise.race([promise, this.#closed.promise]);

  hold(holding) {
    this.#holding = holding;
    this.#paused.clear();
    if (!holding) for (const key of [...this.#held.keys()]) this.#release(key);
  }

  paused({ networkId, request: { url } }) {
    if (!networkId) return;
    if (this.#held.get(networkId)?.[1].request.url === url) this.#release(networkId);
    else if (this.#holding) this.#paused.set(networkId, url);
  }

  #release(key) {
    const held = this.#held.get(key);
    this.#held.delete(key);
    if (held) this.#start(...held);
  }

  #response(request, payload, sessionId, requestId, hasExtraInfo) {
    const response = new Response(request, payload, async () => {
      const { body, base64Encoded } = await this.#page.sendTo(sessionId, 'Network.getResponseBody', { requestId });
      return Buffer.from(body, base64Encoded ? 'base64' : 'utf8');
    }, this.untilClosed);
    const timing = this.#rawHeaders.isCached(requestId) ? undefined : payload.timing;
    request.event.timestamp ??= timing?.requestTime;
    const { timestamp, wallTime } = request.event;
    request.respond(response, {
      startTime: (timing ? timing.requestTime - timestamp + wallTime : wallTime) * 1000,
      ...timing && {
        domainLookupStart: timing.dnsStart, domainLookupEnd: timing.dnsEnd, connectStart: timing.connectStart,
        secureConnectionStart: timing.sslStart, connectEnd: timing.connectEnd, requestStart: timing.sendStart,
        responseStart: timing.receiveHeadersEnd,
      },
    });
    this.#rawHeaders.respond(requestId, response, hasExtraInfo);
    if (!request.isFavicon) this.#emit('response', response);
    return response;
  }

  #finish(key, event, { timestamp, encodedDataLength, errorText }) {
    const request = this.#requests.get(key);
    this.#requests.delete(key);
    const response = request.existingResponse();
    request.end(timestamp);
    if (!response) request.setRawHeaders(null);
    response?.finish(errorText, encodedDataLength);
    if (event === 'requestfailed') request.fail(errorText);
    if (!request.isFavicon) this.#emit(event, request);
  }

  #start(key, event, sessionId, worker) {
    if (event.request.url.startsWith('data:')) return;
    let redirectedFrom = null;
    if (event.redirectResponse && this.#requests.has(key)) {
      redirectedFrom = this.#requests.get(key);
      this.#response(redirectedFrom, event.redirectResponse, sessionId, event.requestId, event.redirectHasExtraInfo);
      this.#finish(key, 'requestfinished', { timestamp: event.timestamp });
    }
    const { serviceWorker } = this.#page;
    const frame = serviceWorker ? undefined : event.frameId ? this.#page.frameById(event.frameId) : worker ? this.#page.mainFrame() : undefined;
    if (!frame && !serviceWorker) return;
    const request = new Request(event, frame, redirectedFrom, this.untilClosed, serviceWorker);
    this.#requests.set(key, request);
    if (event.requestId === event.loaderId) this.#page.emit('documentrequest', request);
    if (request.isFavicon) return;
    this.#history.push(request);
    if (this.#history.length > historyLimit) this.#history.splice(0, this.#history.length - historyLimit);
    this.#emit('request', request);
  }

  #announce(socket) {
    if (socket.announced) return;
    socket.announced = true;
    this.#emit('websocket', socket);
  }

  /** A socket that never connected is announced by its error, so code that waits for the socket needs a turn to listen. */
  #conclude(socket, emit) {
    socket.failed ||= !socket.announced;
    this.#announce(socket);
    if (socket.failed) setImmediate(emit);
    else emit();
  }

  onProtocol(method, params, sessionId, worker) {
    if (!method.startsWith('Network.')) return;
    // A navigation can start in one process and end in another, so its id alone identifies it.
    const key = params.requestId;
    if (method === 'Network.requestWillBeSent') {
      const pausedURL = this.#paused.get(key);
      this.#paused.delete(key);
      if (!this.#holding || pausedURL === params.request.url) return this.#start(key, params, sessionId, worker);
      return void this.#held.set(key, [key, params, sessionId, worker]);
    }
    if (this.#held.has(key) && (method === 'Network.loadingFailed' || method === 'Network.responseReceived' && params.response.fromServiceWorker)) this.#release(key);
    if (method === 'Network.requestWillBeSentExtraInfo') return this.#rawHeaders.sent(params);
    if (method === 'Network.responseReceivedExtraInfo') return this.#rawHeaders.received(params);
    if (method === 'Network.requestServedFromCache') return this.#rawHeaders.cached(key);
    const ended = method === 'Network.loadingFinished' || method === 'Network.loadingFailed';
    const request = this.#requests.get(key);
    if (request) {
      if (method === 'Network.responseReceived') this.#response(request, params.response, sessionId, key, params.hasExtraInfo);
      else if (method === 'Network.loadingFinished') this.#finish(key, 'requestfinished', params);
      else if (method === 'Network.loadingFailed') {
        const { timestamp } = params;
        const emptied = request.existingResponse()?.status() === 204 && !request.isNavigationRequest();
        if (emptied) this.#finish(key, 'requestfinished', { timestamp });
        else this.#finish(key, 'requestfailed', { timestamp, errorText: params.errorText || params.blockedReason || '' });
      }
    }
    if (ended) {
      this.#rawHeaders.done(key);
      this.#held.delete(key);
      this.#paused.delete(key);
    }
    if (request) return;
    if (method === 'Network.webSocketCreated') return void this.#sockets.set(key, new WebSocket(this.#page, params.url));
    const socket = this.#sockets.get(key);
    if (!socket) return;
    if (method === 'Network.webSocketWillSendHandshakeRequest') this.#announce(socket);
    else if (method === 'Network.webSocketHandshakeResponseReceived') {
      const { status, statusText } = params.response;
      if (status >= 400) socket.emit('socketerror', `${statusText}: ${status}`);
    } else if (method === 'Network.webSocketFrameSent') socket.frame('framesent', params.response);
    else if (method === 'Network.webSocketFrameReceived') socket.frame('framereceived', params.response);
    else if (method === 'Network.webSocketFrameError') {
      this.#conclude(socket, () => socket.emit('socketerror', params.errorMessage));
    } else if (method === 'Network.webSocketClosed') {
      this.#sockets.delete(key);
      this.#conclude(socket, () => socket.close());
    }
  }

  dispose() {
    this.#closed.reject(new Error(closedMessage(this.#page.closeReason)));
    this.#requests.clear();
    this.#held.clear();
    this.#paused.clear();
    this.#sockets.clear();
    this.#rawHeaders.clear();
  }
}
