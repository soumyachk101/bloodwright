import { readFile } from 'node:fs/promises';
import { arch, platform, release } from 'node:os';
import { basename } from 'node:path';
import { Readable } from 'node:stream';
import { buffer as readStream } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import { inspect } from 'node:util';
import { constants, createBrotliDecompress, createGunzip, createUnzip } from 'node:zlib';
import { operationTimeout, timeoutSignal } from './launcher.js';
import { cookieFilter, filterCookies, toProtocolCookie } from './runner-cookies.js';
import { AbortError, TimeoutError } from './runner-events.js';
import { lazy } from './runner-lazy.js';
import { headerObject } from './runner-network.js';
import { proxyAgent } from './runner-proxy.js';
import { findCredentials } from './runner-route.js';
import { writeStorageState } from './runner-storage.js';
import { Tracing } from './runner-tracing.js';

const cookieKey = ({ name, domain, path, partitionKey }) => JSON.stringify([name, domain, path, partitionKey]);
const redirects = new Set([301, 302, 303, 307, 308]);
// As in browsers, a compressed body that ends early still gives what arrived.
const sync = { flush: constants.Z_SYNC_FLUSH, finishFlush: constants.Z_SYNC_FLUSH };
const brotliSync = { flush: constants.BROTLI_OPERATION_FLUSH, finishFlush: constants.BROTLI_OPERATION_FLUSH };
const decoders = { gzip: () => createGunzip(sync), 'x-gzip': () => createGunzip(sync), deflate: () => createUnzip(sync), br: () => createBrotliDecompress(brotliSync) };
let userAgent;
const defaultUserAgent = () => userAgent ??= readFile(new URL('./package.json', import.meta.url), 'utf8')
  .then(text => `Bloodwright/${JSON.parse(text).version} (${arch()}; ${platform()} ${release()}) node/${process.versions.node.split('.').slice(0, 2).join('.')}`);

function domainMatches(host, domain) {
  return domain.startsWith('.') ? host === domain.slice(1) || host.endsWith(domain) : host === domain;
}

function matchesCookie(url, cookie) {
  return !cookie.partitionKey && (cookie.expires === -1 || cookie.expires > Date.now() / 1000)
    && (!cookie.secure || url.protocol === 'https:' || url.hostname === 'localhost')
    && domainMatches(url.hostname, cookie.domain)
    && (url.pathname === cookie.path || url.pathname.startsWith(cookie.path.endsWith('/') ? cookie.path : cookie.path + '/'));
}

function parseCookie(line, url) {
  const [pair, ...attributes] = line.split(';');
  const equal = pair.indexOf('=');
  if (equal <= 0) return;
  const cookie = {
    name: pair.slice(0, equal).trim(), value: pair.slice(equal + 1).trim(), domain: url.hostname,
    path: url.pathname.slice(0, url.pathname.lastIndexOf('/')) || '/', expires: -1,
    httpOnly: false, secure: false, sameSite: 'Lax',
  };
  let maxAge;
  for (const attribute of attributes) {
    const [raw, ...parts] = attribute.trim().split('=');
    const value = parts.join('=').trim();
    switch (raw.toLowerCase()) {
      case 'domain': {
        const host = value.toLowerCase().replace(/^\./, '');
        if (!host || !domainMatches(url.hostname, '.' + host)) return;
        if (lazy.tldts.getDomain(host, { allowPrivateDomains: true })) cookie.domain = '.' + host;
        else if (host !== url.hostname) return;
        break;
      }
      case 'path': if (value.startsWith('/')) cookie.path = value; break;
      case 'expires': if (Number.isFinite(Date.parse(value))) cookie.expires = Date.parse(value) / 1000; break;
      case 'max-age': if (/^-?\d+$/.test(value)) maxAge = Number(value); break;
      case 'httponly': cookie.httpOnly = true; break;
      case 'secure': cookie.secure = true; break;
      case 'partitioned': return;
      case 'samesite': cookie.sameSite = ({ strict: 'Strict', lax: 'Lax', none: 'None' })[value.toLowerCase()] ?? 'Lax'; break;
    }
  }
  if (!cookie.name || (cookie.secure && url.protocol !== 'https:' && url.hostname !== 'localhost')) return;
  if (/^__secure-/i.test(cookie.name) && !cookie.secure) return;
  if (/^__host-/i.test(cookie.name) && (!cookie.secure || cookie.domain.startsWith('.') || cookie.path !== '/')) return;
  if (maxAge !== undefined) cookie.expires = maxAge <= 0 ? 0 : Date.now() / 1000 + maxAge;
  return cookie;
}

function params(value) {
  return value instanceof URLSearchParams || value instanceof FormData || typeof value === 'string'
    ? new URLSearchParams(value) : new URLSearchParams(Object.entries(value).map(([key, item]) => [key, String(item)]));
}

function isJSON(text) {
  try { JSON.parse(text); return true; }
  catch { return false; }
}

async function requestBody({ data, form, multipart }, headers) {
  if ([data, form, multipart].filter(value => value !== undefined).length > 1) {
    throw new TypeError('Specify only one of data, form, or multipart');
  }
  let body, type;
  if (data !== undefined) {
    const sendsJSON = headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json';
    if (typeof data === 'string' && sendsJSON && !isJSON(data)) body = Buffer.from(JSON.stringify(data));
    else if (typeof data === 'string' || Buffer.isBuffer(data)) {
      body = Buffer.from(data);
      type = 'application/octet-stream';
    } else {
      body = Buffer.from(JSON.stringify(data));
      type = 'application/json';
    }
  } else if (form !== undefined) {
    body = Buffer.from(params(form).toString());
    type = 'application/x-www-form-urlencoded';
  } else if (multipart !== undefined) {
    const fields = multipart instanceof FormData ? multipart : new FormData();
    if (fields !== multipart) {
      for (const [key, value] of Object.entries(multipart)) {
        if (value && typeof value === 'object' && Buffer.isBuffer(value.buffer)) {
          fields.append(key, new Blob([value.buffer], { type: value.mimeType }), value.name);
        } else if (value instanceof Readable) {
          const name = basename(String(value.path ?? 'file'));
          const { mimeType } = await import('./runner-mime.js');
          fields.append(key, new Blob([await readStream(value)], { type: mimeType(name) }), name);
        } else fields.append(key, value instanceof Blob ? value : String(value));
      }
    }
    const encoded = new globalThis.Response(fields);
    type = encoded.headers.get('content-type');
    body = Buffer.from(await encoded.arrayBuffer());
  }
  if (body) {
    if (!headers.has('content-type')) headers.set('content-type', type);
    if (!headers.has('content-length')) headers.set('content-length', String(body.length));
  }
  return body;
}

// The server sends its certificate only in a full handshake, so connections that resume a session reuse these details.
const certificates = new Map();
function securityDetails(socket, origin) {
  if (!socket.getPeerCertificate) return null;
  const protocol = socket.getProtocol() ?? undefined;
  const { subject, issuer, valid_from: from, valid_to: to } = socket.getPeerCertificate() ?? {};
  if (!from) return { ...certificates.get(origin), protocol };
  const first = value => [value].flat()[0];
  const details = { protocol, subjectName: first(subject?.CN), validFrom: Date.parse(from) / 1000, validTo: Date.parse(to) / 1000, issuer: first(issuer?.CN) };
  certificates.set(origin, details);
  return details;
}

function send(url, { method, headers, body, signal, ignoreHTTPSErrors, proxy, clientCertificates }) {
  return new Promise((resolve, reject) => {
    const { request: transport } = url.protocol === 'https:' ? lazy.https : lazy.http;
    const startTime = Date.now(), start = performance.now();
    const at = {}, connection = {};
    const mark = name => () => { at[name] = performance.now() - start; };
    const req = transport(url, { method, headers: Object.fromEntries(headers), signal, agent: proxyAgent(proxy, url),
      secureContext: clientCertificates?.get(url.origin),
      rejectUnauthorized: !ignoreHTTPSErrors }, res => {
      mark('response')();
      const encoding = res.headers['content-encoding']?.toLowerCase();
      const decoder = method === 'HEAD' || [204, 205, 304].includes(res.statusCode) || res.headers['content-length'] === '0'
        ? undefined : Object.hasOwn(decoders, encoding) && decoders[encoding]();
      res.on('error', reject);
      const stream = decoder ? res.pipe(decoder) : res;
      const chunks = [];
      stream.on('data', chunk => chunks.push(chunk));
      stream.on('error', error => reject(decoder ? new Error(`failed to decompress '${encoding}' encoding: ${error.message}`) : error));
      stream.on('end', () => {
        const connectEnd = at.secure ?? at.connect;
        resolve({ res, body: Buffer.concat(chunks), connection, timing: {
          startTime,
          domainLookupStart: at.lookup === undefined ? -1 : 0,
          domainLookupEnd: at.lookup ?? -1,
          connectStart: at.connect === undefined ? -1 : at.lookup ?? 0,
          secureConnectionStart: at.secure === undefined ? -1 : at.connect ?? -1,
          connectEnd: connectEnd ?? -1,
          requestStart: connectEnd ?? at.reused ?? -1,
          responseStart: at.response,
          responseEnd: performance.now() - start,
        } });
      });
    });
    req.on('socket', socket => {
      const identify = () => {
        if (socket.remoteAddress) connection.serverAddr = { ipAddress: socket.remoteAddress, port: socket.remotePort };
        connection.securityDetails = securityDetails(socket, url.origin);
      };
      if (req.reusedSocket) {
        mark('reused')();
        return identify();
      }
      // A proxy agent hands over a socket that is already connected.
      if (!socket.connecting) identify();
      const listeners = { lookup: mark('lookup'), connect: () => { mark('connect')(); identify(); }, secureConnect: () => { mark('secure')(); identify(); } };
      for (const [name, listener] of Object.entries(listeners)) socket.once(name, listener);
      req.once('close', () => { for (const [name, listener] of Object.entries(listeners)) socket.off(name, listener); });
    });
    req.on('error', reject);
    req.end(body);
  });
}

export class APIResponse {
  #url;
  #res;
  #details;
  #body;
  #release;

  constructor(url, { res, body, connection, timing }, release, fetchLog) {
    this.#url = url.href;
    this.#res = res;
    this.#details = { ...connection, timing };
    this.#body = body;
    this.#release = release;
    this.fetchLog = fetchLog;
  }

  ok() { return this.status() >= 200 && this.status() < 300; }
  status() { return this.#res.statusCode; }
  statusText() { return this.#res.statusMessage; }
  url() { return this.#url; }
  headers() { return headerObject(this.headersArray()); }
  headersArray() {
    const { rawHeaders } = this.#res;
    return Array.from({ length: rawHeaders.length / 2 }, (_, index) => ({ name: rawHeaders[index * 2], value: rawHeaders[index * 2 + 1] }));
  }
  timing() { return { ...this.#details.timing }; }
  async serverAddr() { return this.#details.serverAddr ?? null; }
  async securityDetails() { return this.#details.securityDetails ?? null; }
  async body() {
    if (!this.#body) throw new Error('Response has been disposed');
    return this.#body;
  }
  async text() { return (await this.body()).toString(); }
  async json() { return JSON.parse(await this.text()); }
  async dispose() {
    this.#body = undefined;
    this.#release(this);
  }
  [Symbol.asyncDispose]() { return this.dispose(); }
  [inspect.custom]() {
    return [`APIResponse: ${this.status()} ${this.statusText()}`, ...this.headersArray().map(({ name, value }) => `  ${name}: ${value}`)].join('\n');
  }
}

export class APIRequestContext {
  #controller = new AbortController();
  #responses = new Set();
  #cookies;
  #origins;
  #options;
  #browser;
  #getSignal;
  #tracing;
  #contextTracing;

  constructor(options, state, browser, getSignal, contextTracing) {
    this.#options = options;
    this.#cookies = new Map(state?.cookies?.map(cookie => [cookieKey(cookie), { ...cookie }]));
    this.#origins = state?.origins ?? [];
    this.#browser = browser;
    this.#getSignal = getSignal;
    this.#contextTracing = contextTracing;
  }

  get tracing() { return this.#tracing ??= new Tracing(undefined, () => this.#controller.signal.throwIfAborted()); }

  get(url, options) { return this.fetch(url, { ...options, method: 'GET' }); }
  post(url, options) { return this.fetch(url, { ...options, method: 'POST' }); }
  put(url, options) { return this.fetch(url, { ...options, method: 'PUT' }); }
  patch(url, options) { return this.fetch(url, { ...options, method: 'PATCH' }); }
  delete(url, options) { return this.fetch(url, { ...options, method: 'DELETE' }); }
  head(url, options) { return this.fetch(url, { ...options, method: 'HEAD' }); }

  /** `input` is a URL, or a request of a page to repeat. */
  async fetch(input, options = {}) {
    const tracing = this.#tracing?.active ? this.#tracing : this.#contextTracing?.();
    if (!tracing?.active) return this.#fetchWithTimeout(input, options);
    return tracing.action('request.' + String(options.method ?? 'fetch').toLowerCase() + '()', undefined,
      () => this.#fetchWithTimeout(input, options), { url: typeof input === 'string' ? input : undefined });
  }

  async #fetchWithTimeout(input, options) {
    const timeout = operationTimeout(options.timeout ?? this.#options.timeout);
    const deadline = timeout ? timeoutSignal(timeout) : undefined;
    if (options.signal?.aborted) throw new AbortError('The operation was aborted', { cause: options.signal.reason });
    try { return await this.#fetch(input, options, deadline); }
    catch (error) {
      if (this.#controller.signal.aborted || this.#getSignal?.()?.aborted) throw error;
      if (options.signal?.aborted) throw new AbortError('The operation was aborted', { cause: options.signal.reason });
      if (deadline?.aborted) throw new TimeoutError(`apiRequestContext.fetch: Timeout ${timeout}ms exceeded.`);
      throw error;
    }
  }

  async #fetch(input, options, deadline) {
    if (typeof input?.postDataBuffer === 'function') {
      const body = options.data ?? options.form ?? options.multipart;
      const repeated = body === undefined ? input.postDataBuffer() ?? undefined : undefined;
      options = { ...options, method: options.method ?? input.method(), headers: options.headers ?? input.headers(), ...(repeated && { data: repeated }) };
      input = input.url();
    }
    let url = new URL(input, this.#options.baseURL);
    if (typeof options.params === 'string') {
      const query = options.params.replace(/^\?/, '');
      if (query) url.search = url.search ? url.search + '&' + query : query;
    } else if (options.params !== undefined) for (const [key, value] of params(options.params)) url.searchParams.append(key, value);
    let method = (options.method ?? 'GET').toUpperCase();
    const headers = new Headers(this.#options.extraHTTPHeaders);
    new Headers(options.headers).forEach((value, key) => headers.set(key, value));
    if (!headers.has('user-agent')) {
      headers.set('user-agent', this.#options.userAgent ?? await (this.#browser?.userAgent() ?? defaultUserAgent()));
    }
    if (!headers.has('accept')) headers.set('accept', '*/*');
    if (!headers.has('accept-encoding')) headers.set('accept-encoding', 'gzip, deflate, br');
    const maxRedirects = options.maxRedirects ?? this.#options.maxRedirects ?? 20;
    if (!Number.isInteger(maxRedirects) || maxRedirects < 0) throw new TypeError('maxRedirects must be a non-negative integer');
    const maxRetries = options.maxRetries ?? 0;
    if (!Number.isInteger(maxRetries) || maxRetries < 0) throw new TypeError('maxRetries must be a non-negative integer');
    const signals = [this.#controller.signal, this.#getSignal?.(), deadline, options.signal].filter(Boolean);
    const signal = AbortSignal.any(signals);
    signal.throwIfAborted();
    const authorize = ({ username, password }) => headers.set('authorization', 'Basic ' + Buffer.from(username + ':' + password).toString('base64'));
    const initial = findCredentials(this.#options.httpCredentials, url);
    if (initial?.send === 'always') authorize(initial);
    let body = await requestBody(options, headers);
    let count = 0, retries = 0;
    const log = [];
    for (;;) {
      signal.throwIfAborted();
      if (!['http:', 'https:'].includes(url.protocol)) throw new TypeError('Expected an HTTP(S) URL');
      const outgoing = new Headers(headers);
      if (!outgoing.has('cookie')) {
        const cookies = await this.#allCookies();
        const matching = cookies.filter(cookie => matchesCookie(url, cookie)).sort((a, b) => b.path.length - a.path.length);
        if (matching.length) outgoing.set('cookie', matching.map(({ name, value }) => name + '=' + value).join('; '));
      }
      log.push(`→ ${method} ${url}`, ...[...outgoing].map(([name, value]) => `  ${name}: ${value}`));
      const contextTrace = this.#contextTracing?.();
      const start = this.#tracing?.active || contextTrace?.active ? { monotonic: performance.now(), wall: Date.now() } : undefined;
      const answer = await send(url, { method, headers: outgoing, body, signal,
        proxy: this.#options.proxy, clientCertificates: await this.#certificates(),
        ignoreHTTPSErrors: options.ignoreHTTPSErrors ?? this.#options.ignoreHTTPSErrors }).catch(async error => {
        if (signal.aborted || !maxRetries) throw error;
        if (retries >= maxRetries) throw new Error(`Failed after ${retries + 1} attempt(s): ${error}`, { cause: error });
        if (error.code !== 'ECONNRESET') throw error;
        await delay(Math.min(250 * 2 ** retries++, 2_147_483_647), undefined, { signal });
      });
      if (!answer) continue;
      const { res, body: bytes } = answer;
      if (start) {
        const responseHeaders = [];
        for (let i = 0; i < res.rawHeaders.length; i += 2) responseHeaders.push({ name: res.rawHeaders[i], value: res.rawHeaders[i + 1] });
        for (const trace of [this.#tracing, contextTrace]) trace?.resource({ url: url.href, method, start, body,
          requestHeaders: [...outgoing].map(([name, value]) => ({ name, value })),
          status: res.statusCode, statusText: res.statusMessage, responseHeaders, bytes });
      }
      log.push(`← ${res.statusCode} ${res.statusMessage}`);
      for (let i = 0; i < res.rawHeaders.length; i += 2) log.push(`  ${res.rawHeaders[i].toLowerCase()}: ${res.rawHeaders[i + 1]}`);
      signal.throwIfAborted();
      const cookies = (res.headers['set-cookie'] ?? []).map(line => parseCookie(line, url)).filter(Boolean);
      if (cookies.length) {
        if (this.#browser) await this.#browser.set(cookies);
        else for (const cookie of cookies) this.#cookies.set(cookieKey(cookie), cookie);
      }
      signal.throwIfAborted();
      if (maxRedirects && redirects.has(res.statusCode) && res.headers.location) {
        if (count++ >= maxRedirects) throw new Error('Max redirect count exceeded');
        const destination = new URL(Buffer.from(res.headers.location, 'latin1').toString(), url);
        for (const key of ['cookie', 'host']) headers.delete(key);
        if (url.origin !== destination.origin) for (const key of ['authorization', 'proxy-authorization']) headers.delete(key);
        if (((res.statusCode === 301 || res.statusCode === 302) && method === 'POST')
            || (res.statusCode === 303 && method !== 'GET' && method !== 'HEAD')) {
          method = 'GET';
          body = undefined;
          for (const key of ['content-type', 'content-length', 'transfer-encoding', 'content-encoding', 'content-language', 'content-location']) headers.delete(key);
        }
        url = destination;
        continue;
      }
      const credentials = findCredentials(this.#options.httpCredentials, url);
      if (res.statusCode === 401 && credentials && !headers.has('authorization')
          && res.headers['www-authenticate']?.trim().startsWith('Basic')) {
        authorize(credentials);
        continue;
      }
      if ((options.failOnStatusCode ?? this.#options.failOnStatusCode) && (res.statusCode < 200 || res.statusCode >= 400)) {
        const text = bytes.toString();
        throw new Error(`apiRequestContext.fetch: ${res.statusCode} ${res.statusMessage}`
          + (text && '\nResponse text:\n' + (text.length > 1000 ? text.slice(0, 997) + '...' : text)));
      }
      const response = new APIResponse(url, answer, item => this.#responses.delete(item), log);
      this.#responses.add(response);
      return response;
    }
  }

  // Read on first use, because most suites have none.
  #certificates() {
    const { clientCertificates } = this.#options;
    return this.#options.certificates ??= clientCertificates && import('./runner-certificates.js').then(({ loadCertificates }) => loadCertificates(clientCertificates));
  }

  async #allCookies() {
    return this.#browser ? this.#browser.get() : [...this.#cookies.values()];
  }

  async cookies(urls) {
    this.#controller.signal.throwIfAborted();
    if (this.#browser) return this.#browser.cookies(urls);
    return filterCookies(this.#liveCookies(), urls).map(cookie => ({ ...cookie }));
  }
  async addCookies(cookies) {
    this.#controller.signal.throwIfAborted();
    if (this.#browser) return this.#browser.addCookies(cookies);
    for (const { url, ...cookie } of cookies.map(toProtocolCookie)) {
      const stored = { ...cookie, expires: cookie.expires ?? -1, httpOnly: cookie.httpOnly ?? false, secure: cookie.secure ?? false, sameSite: cookie.sameSite ?? 'Lax' };
      this.#cookies.set(cookieKey(stored), stored);
    }
  }
  async clearCookies(options) {
    this.#controller.signal.throwIfAborted();
    if (this.#browser) return this.#browser.clearCookies(options);
    const matches = cookieFilter(options);
    for (const [key, cookie] of this.#cookies) if (matches(cookie)) this.#cookies.delete(key);
  }

  #liveCookies() { return [...this.#cookies.values()].filter(({ expires }) => expires === -1 || expires > Date.now() / 1000); }

  async storageState(options = {}) {
    this.#controller.signal.throwIfAborted();
    if (this.#browser) return this.#browser.storageState(options);
    return writeStorageState({ cookies: this.#liveCookies().map(cookie => ({ ...cookie })), origins: structuredClone(this.#origins) }, options);
  }

  async dispose({ reason } = {}) {
    this.#controller.abort(new Error(reason ?? 'APIRequestContext has been disposed'));
    await this.#tracing?.stop();
    for (const response of this.#responses) await response.dispose();
    this.#cookies.clear();
  }
  [Symbol.asyncDispose]() { return this.dispose(); }
}

export async function createRequestContext(options = {}, getSignal) {
  const state = typeof options.storageState === 'string'
    ? JSON.parse(await readFile(options.storageState, 'utf8')) : options.storageState;
  if (state !== undefined && (!state || typeof state !== 'object' || Array.isArray(state)
      || state.cookies !== undefined && !Array.isArray(state.cookies)
      || state.origins !== undefined && !Array.isArray(state.origins))) {
    throw new TypeError('Expected storageState with cookies and origins arrays');
  }
  return new APIRequestContext({ ...options, extraHTTPHeaders: new Headers(options.extraHTTPHeaders) },
    state && structuredClone(state), undefined, getSignal);
}

export const request = { newContext: options => createRequestContext(options) };
