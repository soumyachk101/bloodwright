import { readFile } from 'node:fs/promises';
import { lazy } from './runner-lazy.js';
import { headerList, headerObject, Request } from './runner-network.js';

const escape = char => /[\\^$.*+?()[\]{}|]/.test(char) ? '\\' + char : char;

export function globPattern(glob, separator = '/') {
  let source = '^';
  let braces = 0;
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i];
    if (char === '\\' && i + 1 < glob.length) source += escape(glob[++i]);
    else if (char === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === separator && (i === 1 || glob[i - 2] === separator)) {
          source += '(?:.*/)?';
          i++;
        } else source += '.*';
      } else source += '[^' + separator + ']*';
    } else if (char === '?') source += '[^' + separator + ']';
    else if (char === '{' && glob.indexOf('}', i + 1) !== -1) { source += '(?:'; braces++; }
    else if (char === '}' && braces) { source += ')'; braces--; }
    else if (char === ',' && braces) source += '|';
    else source += escape(char);
  }
  return new RegExp(source + '$');
}

export function globUrlMatcher(url, baseURL) {
  if (baseURL && !url.startsWith('*')) {
    const tokens = [];
    const escaped = url.replace(/[?{}\\]/g, token => 'bwrouteglob' + (tokens.push(token) - 1) + 'token');
    url = new URL(escaped, baseURL).href.replace(/bwrouteglob(\d+)token/g, (text, index) => tokens[index] ?? text);
  }
  const pattern = globPattern(url);
  return href => pattern.test(href);
}

function matcher(url, baseURL) {
  if (typeof url === 'function') return href => url(new URL(href));
  if (url instanceof RegExp) return href => new RegExp(url).test(href);
  if (typeof url !== 'string') throw new TypeError('Route URL must be a string, RegExp or function');
  return globUrlMatcher(url, baseURL);
}

export class Routes {
  entries = [];

  constructor(baseURL, update) {
    this.baseURL = baseURL;
    this.update = update;
  }

  async route(url, handler, { times = Infinity } = {}) {
    if (typeof handler !== 'function') throw new TypeError('Expected a route handler');
    if (times !== Infinity && (!Number.isSafeInteger(times) || times < 1)) {
      throw new TypeError('Route times must be a positive integer');
    }
    const entry = { url, handler, times, match: matcher(url, this.baseURL) };
    this.entries.unshift(entry);
    try { await this.update(); }
    catch (error) {
      this.remove(entry);
      throw error;
    }
  }

  remove(entry) {
    this.entries = this.entries.filter(candidate => candidate !== entry);
  }

  async unroute(url, handler) {
    this.entries = this.entries.filter(entry => {
      const same = entry.url === url || entry.url instanceof RegExp && url instanceof RegExp
        && String(entry.url) === String(url);
      return !same || handler !== undefined && entry.handler !== handler;
    });
    await this.update();
  }

  async unrouteAll() {
    this.entries = [];
    await this.update();
  }
}

const errorReasons = Object.fromEntries([
  'Aborted', 'AccessDenied', 'AddressUnreachable', 'BlockedByClient', 'BlockedByResponse', 'ConnectionAborted',
  'ConnectionClosed', 'ConnectionFailed', 'ConnectionRefused', 'ConnectionReset', 'InternetDisconnected',
  'NameNotResolved', 'TimedOut', 'Failed',
].map(reason => [reason.toLowerCase(), reason]));

// Chrome sets these itself, so an override of one has no effect.
const forbiddenHeaders = new Set(['accept-charset', 'accept-encoding', 'access-control-request-headers', 'access-control-request-method',
  'connection', 'content-length', 'cookie', 'date', 'dnt', 'expect', 'host', 'keep-alive', 'origin', 'referer', 'set-cookie', 'te',
  'trailer', 'transfer-encoding', 'upgrade', 'via']);
const isForbidden = ({ name, value }) => forbiddenHeaders.has(name.toLowerCase()) || /^(?:proxy|sec)-/i.test(name)
  || /^x-(?:http-method(?:-override)?|method-override)$/i.test(name) && /^(?:connect|trace|track)$/i.test(value);

/** Applies the headers of a route, without the cookies, which Chrome adds itself. */
function overrideHeaders(original, overrides) {
  const merged = new Map();
  for (const header of [...overrides.filter(header => !isForbidden(header)), ...original.filter(isForbidden)]) {
    const key = header.name.toLowerCase();
    merged.set(key, { name: merged.get(key)?.name ?? header.name, value: header.value });
  }
  merged.delete('cookie');
  return [...merged.values()];
}

/** A frame in another process can go away while its requests are routed. */
const isGone = error => /Session with given id not found|Target closed/i.test(error.message);

const encode = value => Buffer.from(value).toString('base64');

export function findCredentials(credentials, url) {
  const origin = new URL(url).origin.toLowerCase();
  return [credentials ?? []].flat().find(entry => !entry.origin || entry.origin.toLowerCase() === origin);
}

const proxyCredentials = ({ proxy }) => proxy?.username ? { username: proxy.username, password: proxy.password ?? '' } : undefined;

/** A route method for HAR files, which route the target of a recorded redirect too. */
export const redirectNavigation = Symbol('redirectNavigation');

export class PageRoutes {
  #enabled = false;
  #handlesAuth = false;
  #answered = new Set();
  #networkEnabled = false;
  #updating = Promise.resolve();
  #pending = new Set();
  #waiting = new Map();
  #continued = new Map();
  #preflights = new Set();
  #rerouted = new Set();
  /** Frames in other processes, which pause their own requests. */
  #frames = new Map();
  #shared;
  #wrappers = [];

  constructor(page, context, send, { routes, errors } = {}) {
    this.page = page;
    this.context = context;
    this.send = send;
    this.errors = errors ?? [];
    this.routes = routes ?? new Routes(page.options.baseURL, () => this.update());
    this.#shared = Boolean(routes);
    if (routes) return;
    page.on('protocol', this.#onPageProtocol);
    page.on('frameprotocol', this.#onChildProtocol);
    page.on('workerprotocol', this.#onChildProtocol);
  }

  #onPageProtocol = (method, params) => {
    this.onProtocol(method, params);
    if (this.#frames.size && method.startsWith('Network.')) for (const frame of this.#frames.values()) frame.onProtocol(method, params);
  };

  // A request can pause in one session and be announced in another.
  #onChildProtocol = (method, params, sessionId) => {
    if (method.startsWith('Fetch.')) this.#frames.get(sessionId)?.onProtocol(method, params);
    else if (method.startsWith('Network.')) this.#onPageProtocol(method, params);
  };

  /** Wraps how this page and its frames in other processes, now and later, answer paused requests. */
  wrapSend(wrap) {
    this.#wrappers.push(wrap);
    this.send = wrap(this.send);
    for (const [sessionId, frame] of this.#frames) frame.send = wrap(frame.send, sessionId);
  }

  /** Routes a frame in another process, which must not run before these commands are sent. */
  frameAttached(sessionId, send) {
    const wrapped = this.#wrappers.reduce((inner, wrap) => wrap(inner, sessionId), send);
    const frame = new PageRoutes(this.page, this.context, wrapped, this);
    this.#frames.set(sessionId, frame);
    frame.start();
  }

  frameDetached(sessionId) {
    this.#frames.get(sessionId)?.dispose();
    this.#frames.delete(sessionId);
  }

  /** Starts routing a target that has not run yet. */
  start() {
    const handlesAuth = this.#needsAuth();
    if (!handlesAuth && !this.#hasRoutes()) return;
    this.#networkEnabled = this.#enabled = true;
    this.#handlesAuth = handlesAuth;
    if (!this.#shared) this.page.holdRequests(true);
    this.#updating = Promise.all(this.#enableCommands(handlesAuth)).catch(() => { this.#enabled = false; });
  }

  #needsAuth() { return Boolean([this.page.options.httpCredentials ?? []].flat().length || proxyCredentials(this.page.options)); }

  #enableCommands(handleAuthRequests) {
    return [
      this.send('Network.setCacheDisabled', { cacheDisabled: true }),
      this.send('Fetch.enable', { patterns: [{ urlPattern: '*' }], handleAuthRequests }),
    ];
  }

  onProtocol = (method, params) => {
    if (method === 'Fetch.requestPaused') {
      const { requestId, networkId, redirectedRequestId, request } = params;
      const continued = this.#continued.get(networkId);
      this.page.requestPaused(params);
      if (!this.#rerouted.delete(networkId) && (redirectedRequestId || continued)) return void this.#resume(params, continued);
      this.#pending.add(requestId);
      if (!networkId || this.#announced(params)) void this.dispatch(params);
      else {
        const start = () => {
          clearTimeout(timer);
          this.#waiting.delete(networkId);
          // The page records the request after this listener.
          queueMicrotask(() => void this.dispatch(params));
        };
        const timer = setTimeout(start, 25).unref();
        this.#waiting.set(networkId, { start, timer, url: request.url });
      }
    } else if (method === 'Fetch.authRequired') {
      void this.#authenticate(params);
    } else if (method === 'Network.requestWillBeSent') {
      if (this.#enabled && params.initiator?.type === 'preflight') this.#preflights.add(params.requestId);
      const wait = this.#waiting.get(params.requestId);
      if (wait?.url === params.request.url) wait.start();
    } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
      this.#continued.delete(params.requestId);
      this.#preflights.delete(params.requestId);
      this.#rerouted.delete(params.requestId);
    }
  };

  #announced({ networkId, request }) {
    const announced = this.page.networkRequest(networkId);
    return announced?.event.request.url === request.url ? announced : undefined;
  }

  /** Playwright routes a request once, so its redirects and retries repeat what the route asked for. */
  async #resume({ requestId, networkId, redirectedRequestId, request }, continued) {
    const original = headerList(request.headers);
    const headers = redirectedRequestId && continued?.headers && overrideHeaders(original, continued.headers);
    if (redirectedRequestId) this.page.networkRequest(networkId)?.intercept(request, headers || original);
    await this.send('Fetch.continueRequest', redirectedRequestId ? { requestId, headers } : { ...continued, requestId }).catch(() => {});
  }

  async #authenticate({ requestId, request, authChallenge }) {
    const credentials = authChallenge.source === 'Proxy' ? proxyCredentials(this.page.options) : findCredentials(this.page.options.httpCredentials, request.url);
    const answer = this.#answered.has(requestId) ? { response: 'CancelAuth' }
      : credentials ? { response: 'ProvideCredentials', username: credentials.username, password: credentials.password }
        : { response: 'Default' };
    if (credentials) this.#answered.add(requestId);
    await this.send('Fetch.continueWithAuth', { requestId, authChallengeResponse: answer }).catch(() => {});
  }

  async update() {
    const frames = [...this.#frames.values()].map(frame => frame.update().catch(error => { if (!isGone(error)) throw error; }));
    await Promise.all([this.#updateSession(), ...frames]);
  }

  #updateSession() {
    const operation = this.#updating.then(async () => {
      if (this.page.isClosed()) return;
      const handlesAuth = this.#needsAuth();
      const enabled = handlesAuth
        || Boolean(this.routes.entries.length || this.context?.entries.length || this.#pending.size);
      if (enabled === this.#enabled && handlesAuth === this.#handlesAuth) return;
      if (enabled) {
        if (!this.#networkEnabled) {
          await this.send('Network.enable');
          this.#networkEnabled = true;
        }
        this.#enabled = true;
        try {
          await Promise.all(this.#enableCommands(handlesAuth));
          this.#handlesAuth = handlesAuth;
          if (!this.#shared) this.page.holdRequests(true);
        } catch (error) {
          this.#enabled = false;
          await this.send('Network.setCacheDisabled', { cacheDisabled: false }).catch(() => {});
          throw error;
        }
      } else {
        if (!this.#shared) this.page.holdRequests(false);
        await this.send('Fetch.disable');
        this.#enabled = false;
        this.#handlesAuth = false;
        this.#answered.clear();
        this.#continued.clear();
        this.#preflights.clear();
        await this.send('Network.setCacheDisabled', { cacheDisabled: false });
      }
    });
    this.#updating = operation.catch(() => {});
    return operation;
  }

  dispose() {
    if (!this.#shared) this.routes.entries = [];
    this.page.off('protocol', this.#onPageProtocol);
    this.page.off('frameprotocol', this.#onChildProtocol);
    this.page.off('workerprotocol', this.#onChildProtocol);
    for (const frame of this.#frames.values()) frame.dispose();
    this.#frames.clear();
    this.#pending.clear();
    this.#continued.clear();
    this.#preflights.clear();
    for (const { timer } of this.#waiting.values()) clearTimeout(timer);
    this.#waiting.clear();
  }

  #hasRoutes() { return Boolean(this.routes.entries.length || this.context?.entries.length); }

  async dispatch(paused) {
    const { requestId, networkId, resourceType, frameId } = paused;
    const request = this.#announced(paused)
      ?? new Request({ ...paused, requestId: networkId, loaderId: resourceType === 'Document' ? networkId : undefined, type: resourceType },
        this.page.frameById?.(frameId), null, undefined, this.page.serviceWorker);
    request.intercept(paused.request);
    let handled = false;
    const finish = async (method, params) => {
      try {
        await this.send(method, { requestId, ...params });
      } catch (error) {
        if (error.message !== 'Invalid InterceptionId.' && !isGone(error)) throw error;
      }
      handled = true;
      this.#pending.delete(requestId);
      await this.#updateSession().catch(error => { if (!isGone(error)) throw error; });
    };
    const next = async () => {
      const { url, method, headers, postData } = request.overrides;
      const params = { url, method, headers: headers && overrideHeaders(request.provisionalHeaders, headers),
        postData: postData && encode(postData) };
      if (networkId) this.#continued.set(networkId, params);
      await finish('Fetch.continueRequest', params);
    };
    const chain = [this.routes, this.context].filter(Boolean)
      .flatMap(table => table.entries.map(entry => ({ table, entry })));
    const dispatchNext = async () => {
      while (chain.length) {
        const { table, entry } = chain.shift();
        if (!table.entries.includes(entry) || !entry.match(request.url())) continue;
        if (--entry.times === 0) {
          table.remove(entry);
          await table.update();
        }
        let action, acting = false;
        const checkNotHandled = () => { if (acting || handled) throw new Error('Route is already handled!'); };
        const handle = fn => async (...args) => {
          checkNotHandled();
          acting = true;
          action = fn(...args);
          // A call that failed leaves the route open, so the handler can answer another way.
          action.catch(() => { acting = false; });
          return action;
        };
        const proceed = options => {
          if (options?.url && new URL(options.url).protocol !== new URL(request.url()).protocol) {
            throw new Error('New URL must have same protocol as overridden URL');
          }
          request.override(options ?? {});
        };
        await entry.handler({
          request: () => request,
          fetch: async ({ url = request.url(), method = request.method(), headers: supplied, postData, ...options } = {}) => {
            checkNotHandled();
            const replaceBody = postData != null || request.overrides.postData !== undefined;
            const outgoing = Object.fromEntries(Object.entries(supplied ?? request.headers())
              .filter(([name, value]) => value !== undefined && !name.startsWith(':')
                && (supplied != null || (name !== 'cookie' && name !== 'host'))
                && (!replaceBody || !['content-length', 'transfer-encoding'].includes(name.toLowerCase()))));
            const data = postData ?? request.postDataBuffer();
            return this.page.request.fetch(url, { ...options, method, headers: outgoing,
              ...(data == null ? {} : { data: data instanceof Uint8Array ? Buffer.from(data) : data }) });
          },
          continue: handle(async options => { proceed(options); await next(); }),
          fallback: handle(async options => { proceed(options); await dispatchNext(); }),
          [redirectNavigation]: handle(async location => {
            this.#rerouted.add(networkId);
            await finish('Fetch.fulfillRequest', { responseCode: 302, responseHeaders: [{ name: 'location', value: location }] });
          }),
          abort: handle(async (code = 'failed') => {
            if (!Object.hasOwn(errorReasons, code)) throw new Error('Unknown error code: ' + code);
            await finish('Fetch.failRequest', { errorReason: errorReasons[code] });
          }),
          fulfill: handle(async options => {
            const answer = await fulfillment(request, options);
            if (answer.responseCode < 200 || answer.responseCode >= 400) request.bodyOverride = answer.body;
            await finish('Fetch.fulfillRequest', { ...answer, body: encode(answer.body) });
          }),
        }, request);
        await action;
        return;
      }
      await next();
    };
    try {
      if (this.#hasRoutes()) {
        if (request.isFavicon) return await finish('Fetch.failRequest', { errorReason: 'Aborted' });
        if (request.method() === 'OPTIONS' && this.#preflights.has(networkId)) {
          return await finish('Fetch.fulfillRequest', preflight(request.headers()));
        }
      }
      await dispatchNext();
    }
    catch (error) {
      if (this.page.isClosed()) return;
      this.errors.push(error);
      if (!handled) {
        await this.send('Fetch.failRequest', { requestId, errorReason: 'Failed' }).catch(() => {});
        this.#pending.delete(requestId);
        await this.#updateSession().catch(() => {});
      }
    }
  }
}

const allow = (name, value) => ({ name: 'access-control-allow-' + name, value });

/** With routes on, Chrome would send a CORS preflight for each mocked request. */
function preflight(headers) {
  const requested = headers['access-control-request-headers'];
  return { responseCode: 204, responsePhrase: lazy.http.STATUS_CODES[204], body: '', responseHeaders: [
    allow('origin', headers.origin || '*'),
    allow('methods', headers['access-control-request-method'] || 'GET, POST, OPTIONS, DELETE'),
    allow('credentials', 'true'),
    ...(requested ? [allow('headers', requested)] : []),
  ] };
}

async function fulfillment(request, { response, status, headers, contentType, body, json, path } = {}) {
  if (json !== undefined) {
    if (body !== undefined) throw new Error('Can specify either body or json parameters');
    body = JSON.stringify(json);
  }
  const replayed = response && body === undefined && !path;
  if (path) body = await readFile(path);
  const bytes = Buffer.from(replayed ? await response.body() : body ?? '');
  const values = headerObject(headerList(headers ?? response?.headers()));
  if (contentType) values['content-type'] = String(contentType);
  else if (json !== undefined) values['content-type'] ??= 'application/json';
  else if (path) values['content-type'] = (await import('./runner-mime.js')).mimeType(path);
  if (bytes.length && !replayed) values['content-length'] ??= String(bytes.length);
  const responseHeaders = Object.entries(values).flatMap(([name, value]) =>
    (name === 'set-cookie' ? value.split('\n') : [value]).map(value => ({ name, value })));
  const { origin } = request.headers();
  const url = new URL(request.url());
  if (origin && url.protocol.startsWith('http') && url.origin !== origin.trim() && !Object.hasOwn(values, 'access-control-allow-origin')) {
    responseHeaders.push(allow('origin', origin), allow('credentials', 'true'), { name: 'vary', value: 'Origin' });
  }
  const responseCode = status ?? response?.status() ?? 200;
  return { responseCode, responsePhrase: lazy.http.STATUS_CODES[responseCode], responseHeaders, body: bytes };
}
