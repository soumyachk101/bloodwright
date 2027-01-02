import { Buffer, isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { globUrlMatcher } from './runner-route.js';
import { zip } from './runner-zip.js';

// The recordHar context option. Entries have the shape and the underscored extras of Playwright's recorder.
const textual = /^(text\/.*?|application\/(json|(x-)?javascript|xml.*?|ecmascript|graphql|x-www-form-urlencoded)|image\/svg(\+xml)?|application\/.*?(\+json|\+xml))(;\s*charset=.*)?$/;
const extensions = { 'application/javascript': 'js', 'application/json': 'json', 'application/pdf': 'pdf', 'application/wasm': 'wasm',
  'application/xml': 'xml', 'audio/mpeg': 'mpga', 'font/ttf': 'ttf', 'font/woff': 'woff', 'font/woff2': 'woff2', 'image/avif': 'avif',
  'image/gif': 'gif', 'image/jpeg': 'jpeg', 'image/png': 'png', 'image/svg+xml': 'svg', 'image/webp': 'webp', 'image/x-icon': 'ico',
  'text/css': 'css', 'text/csv': 'csv', 'text/html': 'html', 'text/javascript': 'js', 'text/plain': 'txt', 'text/xml': 'xml', 'video/mp4': 'mp4',
  'video/webm': 'webm' };
const extension = type => extensions[type?.split(';')[0].trim().toLowerCase()] ?? 'dat';
const round = value => Math.trunc(value * 1000) / 1000;
const isoDate = value => { const date = new Date(value); return Number.isNaN(date.valueOf()) ? undefined : date.toISOString(); };
const headerList = headers => Object.entries(headers ?? {}).flatMap(([name, values]) => String(values).split('\n').map(value => ({ name, value })));
const header = (headers, name) => headers.find(entry => entry.name.toLowerCase() === name)?.value;
const headersSize = headers => headers.reduce((size, { name, value }) => size + name.length + value.length + 4, 0);

function parseCookie(text) {
  const [pair, ...attributes] = text.split(/; */);
  const split = part => {
    const at = part.indexOf('=');
    return at === -1 ? [part.trim(), ''] : [part.slice(0, at).trim(), part.slice(at + 1).trim()];
  };
  const [name, value] = pair.includes('=') ? split(pair) : ['', pair.trim()];
  const cookie = { name, value };
  for (const attribute of attributes) {
    const [key, setting] = split(attribute);
    switch (key.toLowerCase()) {
      case 'domain': cookie.domain = setting; break;
      case 'path': cookie.path = setting; break;
      case 'expires': cookie.expires = isoDate(setting); break;
      case 'max-age': cookie.expires = isoDate(Date.now() + Number(setting) * 1000); break;
      case 'httponly': cookie.httpOnly = true; break;
      case 'secure': cookie.secure = true; break;
      case 'samesite': cookie.sameSite = setting; break;
    }
  }
  return cookie;
}

export function checkRecordHar(options) {
  if (!options) return;
  if (typeof options.path !== 'string') throw new TypeError('recordHar.path: expected string, got ' + typeof options.path);
  for (const [name, values] of Object.entries({ content: ['omit', 'embed', 'attach'], mode: ['full', 'minimal'] })) {
    if (options[name] !== undefined && !values.includes(options[name])) {
      throw new TypeError('recordHar.' + name + ': expected one of (' + values.join('|') + ')');
    }
  }
}

export class HarRecorder {
  #entries = [];
  #pages = [];
  #files = new Map();
  #pending = new Set();
  #extras = new Set();
  #measures = [];
  #stops = [];
  #stopped = false;

  constructor({ path, omitContent, content, mode = 'full', urlFilter, resourcesDir }, baseURL) {
    this.path = resolve(path);
    this.directory = resourcesDir ? resolve(resourcesDir) : dirname(this.path);
    this.prefix = resourcesDir ? relative(dirname(this.path), this.directory).split(sep).join('/') : '';
    this.zipped = /\.zip$/i.test(path);
    this.content = content ?? (omitContent ? 'omit' : this.zipped ? 'attach' : 'embed');
    this.full = mode === 'full';
    this.includes = urlFilter instanceof RegExp ? url => new RegExp(urlFilter).test(url) : urlFilter ? globUrlMatcher(urlFilter, baseURL) : () => true;
  }

  /** Records a page, or a service worker, which has no page in the file. Resolves once the browser reports its requests. */
  async addPage(page) {
    const id = 'page@' + randomUUID().replaceAll('-', '');
    const opened = Date.now();
    const record = { startedDateTime: new Date(opened).toISOString(), id, title: '', pageTimings: this.full ? { onContentLoad: -1, onLoad: -1 } : {} };
    if (this.full && !page.serviceWorker) this.#pages.push(record);
    const stopped = new Promise(done => {
      page.closedSignal.addEventListener('abort', done, { once: true });
      if (page.closedSignal.aborted) done();
    });
    const track = (promise, set = this.#pending) => {
      const settled = Promise.race([promise, stopped]).catch(() => {}).then(() => { set.delete(settled); });
      set.add(settled);
      return settled;
    };
    const readTiming = (event, name) => {
      // An open dialog stops scripts, so it must not hold up the end of the recording.
      let listen;
      const dialog = new Promise(done => page.on('protocol', listen = method => {
        if (method === 'Page.javascriptDialogOpening') done();
      }));
      track(Promise.race([dialog, page.send('Runtime.evaluate', { returnByValue: true,
        expression: '[document.title, performance.timing.' + event + ']' }).then(({ result }) => {
        if (!Array.isArray(result?.value)) return;
        record.title = result.value[0];
        record.pageTimings[name] = result.value[1] > 0 ? result.value[1] - opened : -1;
      })]).finally(() => page.off('protocol', listen)));
    };
    const requests = new Map(), paused = new Map(), sockets = new Map();
    // Each process numbers its paused requests on its own.
    const pausedKey = (requestId, sessionId = '') => sessionId + ':' + requestId;

    const postData = (bytes, type = 'application/octet-stream') => {
      if (!bytes?.length) return undefined;
      const data = { mimeType: type, text: this.content === 'embed' && type !== 'application/octet-stream' ? bytes.toString() : '', params: [] };
      if (this.content === 'attach') data._file = this.#store(bytes, type);
      if (type === 'application/x-www-form-urlencoded') {
        data.params = [...new URLSearchParams(bytes.toString())].map(([name, value]) => ({ name, value }));
      }
      return data;
    };
    const setRequestHeaders = (entry, headers) => {
      entry.request.headers = headers;
      if (this.full) entry.request.cookies = headers.filter(({ name }) => name.toLowerCase() === 'cookie')
        .flatMap(({ value }) => value.split(';').map(parseCookie));
    };
    const setResponseHeaders = (entry, headers) => {
      entry.response.headers = headers;
      if (this.full) entry.response.cookies = headers.filter(({ name }) => name.toLowerCase() === 'set-cookie').map(({ value }) => parseCookie(value));
      entry.response.content.mimeType = header(headers, 'content-type') ?? entry.response.content.mimeType;
    };
    const createEntry = ({ url, method, type, frameId, wallTime }) => {
      const entry = {
        pageref: this.full && !page.serviceWorker ? id : undefined, startedDateTime: new Date(wallTime * 1000).toISOString(), time: -1,
        request: { method, url, httpVersion: 'HTTP/1.1', cookies: [], headers: [],
          queryString: [...new URL(url).searchParams].map(([name, value]) => ({ name, value })), headersSize: -1, bodySize: -1 },
        response: { status: -1, statusText: '', httpVersion: 'HTTP/1.1', cookies: [], headers: [], content: { size: -1, mimeType: 'x-unknown' },
          headersSize: -1, bodySize: -1, redirectURL: '', _transferSize: this.full ? -1 : undefined },
        cache: {}, timings: { send: -1, wait: -1, receive: -1 }, _frameref: frameId && 'frame@' + frameId, _monotonicTime: performance.now(),
        _resourceType: type?.toLowerCase(),
      };
      this.#entries.push(entry);
      return entry;
    };
    // Chrome reports the headers it really sent and received in separate events, in the order of the redirects but at any time.
    const applyExtra = request => {
      request.hops.forEach((hop, index) => {
        for (const [kind, apply] of [['sent', setRequestHeaders], ['received', setResponseHeaders]]) {
          const extra = request[kind][index];
          if (!hop.extra || !extra || hop[kind]) continue;
          hop[kind] = extra;
          if (!hop.overridden || kind !== 'sent') apply(hop.entry, headerList(extra.headers));
        }
        if (hop.sent && hop.received) hop.ready();
      });
    };
    const respond = (request, response, hasExtraInfo) => {
      const hop = request.hops.at(-1), { entry } = hop;
      hop.response = response;
      hop.timestamp ??= response.timing?.requestTime;
      hop.extra = hasExtraInfo;
      if (hasExtraInfo) track(new Promise(done => { hop.ready = done; }), this.#extras);
      else {
        request.sent.splice(request.hops.length - 1, 0, undefined);
        request.received.splice(request.hops.length - 1, 0, undefined);
      }
      Object.assign(entry.response, { status: response.status, statusText: response.statusText || STATUS_CODES[response.status] || '' });
      setResponseHeaders(entry, headerList(response.headers));
      const { timing } = response;
      if (this.full) {
        const between = (start, end) => timing && end !== -1 ? round(end - start) : -1;
        entry.timings = { dns: between(timing?.dnsStart, timing?.dnsEnd ?? -1), connect: between(timing?.connectStart, timing?.connectEnd ?? -1),
          ssl: between(timing?.sslStart, timing?.connectEnd ?? -1), send: 0, wait: between(timing?.sendStart, timing?.receiveHeadersEnd ?? -1), receive: -1 };
      }
      applyExtra(request);
    };
    const finish = (request, timestamp, { encodedDataLength, body, sessionId }) => {
      const hop = request.hops.at(-1), { entry, response } = hop;
      entry.request.httpVersion = entry.response.httpVersion = httpVersion(response.protocol);
      if (this.full) {
        if (response.remoteIPAddress) entry.serverIPAddress = response.remoteIPAddress.replace(/^\[(.*)\]$/, '$1');
        if (response.remotePort) entry._serverPort = response.remotePort;
        const { protocol, subjectName, issuer, validFrom, validTo } = response.securityDetails ?? {};
        entry._securityDetails = { protocol, subjectName, issuer, validFrom, validTo };
        const headersEnd = response.timing?.receiveHeadersEnd ?? -1;
        entry.timings.receive = round((timestamp - hop.timestamp) * 1000 - headersEnd);
        const { dns, connect, ssl, wait, receive } = entry.timings;
        entry.time = [dns, connect, ssl, wait, receive].reduce((total, part) => part > 0 ? total + part : total, 0);
      }
      hop.measure = () => {
        const { response: { headers, statusText }, request: { url, method, headers: sent } } = entry;
        const size = hop.received?.headersText?.length ?? 17 + statusText.length + headersSize(headers);
        entry.request.headersSize = method.length + new URL(url).pathname.length + 12 + headersSize(sent);
        entry.response.headersSize = size;
        entry.response.bodySize = encodedDataLength === undefined ? Number(header(headers, 'content-length') ?? 0) : encodedDataLength - size;
        entry.response._transferSize = encodedDataLength ?? size + entry.response.bodySize;
        entry.response.content.compression = Math.max(0, Math.max(0, entry.response.content.size) - entry.response.bodySize);
      };
      if (this.full) this.#measures.push(hop.measure);
      if (body) page.holdNavigation(track(read('Network.getResponseBody', { requestId: request.id }, sessionId).then(result => {
        const bytes = Buffer.from(result.body, result.base64Encoded ? 'base64' : 'utf8');
        const { content } = entry.response;
        if (this.full) content.size = bytes.length;
        if (this.content === 'attach') content._file = this.#store(bytes, content.mimeType);
        else if (this.content === 'embed') {
          if (textual.test(content.mimeType) && isUtf8(bytes)) content.text = bytes.toString();
          else Object.assign(content, { text: bytes.toString('base64'), encoding: 'base64' });
        }
      })));
    };
    const read = (method, params, sessionId) => sessionId ? page.sendTo(sessionId, method, params) : page.send(method, params);
    const requestFor = requestId => {
      if (!requests.has(requestId)) requests.set(requestId, { id: requestId, hops: [], sent: [], received: [] });
      return requests.get(requestId);
    };
    const handlers = {
      'Page.domContentEventFired': () => this.full && readTiming('domContentLoadedEventStart', 'onContentLoad'),
      'Page.loadEventFired': () => this.full && readTiming('loadEventStart', 'onLoad'),
      'Network.requestWillBeSent': ({ requestId, request: { url, urlFragment = '', method, headers, postDataEntries }, type, frameId, wallTime, timestamp,
        redirectResponse, redirectHasExtraInfo, initiator }) => {
        if (url.startsWith('data:') || initiator?.type === 'preflight') return;
        const request = requestFor(requestId);
        const from = request.hops.at(-1);
        if (from && redirectResponse) {
          respond(request, redirectResponse, redirectHasExtraInfo);
          finish(request, timestamp, {});
          from.entry.response.redirectURL = url + urlFragment;
        }
        const favicon = from?.favicon || url.endsWith('/favicon.ico');
        const ignored = favicon || !this.includes(url + urlFragment);
        const entry = createEntry({ url: url + urlFragment, method, type, frameId, wallTime });
        if (ignored) this.#entries.pop();
        request.hops.push({ entry, timestamp, favicon, ignored });
        if (ignored) return;
        setRequestHeaders(entry, headerList(headers));
        const bytes = Buffer.concat((postDataEntries ?? []).filter(part => part.bytes).map(part => Buffer.from(part.bytes, 'base64')));
        entry.request.postData = postData(bytes, header(entry.request.headers, 'content-type'));
        if (this.full) entry.request.bodySize = bytes.length;
      },
      'Network.requestWillBeSentExtraInfo': params => {
        const request = requestFor(params.requestId);
        request.sent.push(params);
        applyExtra(request);
      },
      'Network.responseReceivedExtraInfo': params => {
        const request = requestFor(params.requestId);
        request.received.push(params);
        applyExtra(request);
      },
      'Network.responseReceived': ({ requestId, response, hasExtraInfo }) => {
        const request = requests.get(requestId);
        if (request?.hops.length) respond(request, response, hasExtraInfo);
      },
      'Network.loadingFinished': ({ requestId, timestamp, encodedDataLength }, sessionId) => {
        const request = requests.get(requestId);
        if (request?.hops.at(-1)?.response) finish(request, timestamp, { encodedDataLength, body: !request.hops.at(-1).ignored, sessionId });
      },
      'Network.loadingFailed': ({ requestId, timestamp, errorText, blockedReason }) => {
        const request = requests.get(requestId);
        const hop = request?.hops.at(-1);
        if (!hop) return;
        if (hop.response?.status === 204) return finish(request, timestamp, {});
        hop.entry.response._failureText = errorText || blockedReason || '';
        if (hop.entry.time === -1) hop.entry.time = performance.now() - hop.entry._monotonicTime;
      },
      'Fetch.requestPaused': ({ requestId, networkId, request }, sessionId) => {
        paused.set(pausedKey(requestId, sessionId), networkId);
        const hop = requests.get(networkId)?.hops.at(-1);
        if (hop && !hop.sent && !hop.ignored) setRequestHeaders(hop.entry, headerList(request.headers));
      },
      'Network.webSocketCreated': ({ requestId, url }) => sockets.set(requestId, { url }),
      'Network.webSocketWillSendHandshakeRequest': ({ requestId, request, wallTime, timestamp }) => {
        const socket = sockets.get(requestId);
        if (!socket || !this.includes(socket.url)) return;
        socket.offset = (wallTime - timestamp) * 1000;
        const entry = socket.entry = createEntry({ url: new URL(socket.url).toString(), method: 'GET', type: 'websocket', frameId: page.sessionInfo().frameId, wallTime });
        setRequestHeaders(entry, headerList(request.headers));
        if (this.full) entry.request.headersSize = 15 + new URL(socket.url).pathname.length + headersSize(entry.request.headers);
      },
      'Network.webSocketHandshakeResponseReceived': ({ requestId, response }) => {
        const entry = sockets.get(requestId)?.entry;
        if (!entry) return;
        Object.assign(entry.response, { status: response.status, statusText: response.statusText });
        setResponseHeaders(entry, headerList(response.headers));
        if (this.full) entry.response._transferSize = entry.response.headersSize = 17 + response.statusText.length + headersSize(entry.response.headers);
      },
      'Network.webSocketFrameSent': params => frame('send', params),
      'Network.webSocketFrameReceived': params => frame('receive', params),
      'Network.webSocketFrameError': ({ requestId, errorMessage }) => {
        const entry = sockets.get(requestId)?.entry;
        if (entry) entry.response._failureText = errorMessage;
      },
    };
    const frame = (type, { requestId, timestamp, response: { opcode, payloadData: data } }) => {
      const socket = sockets.get(requestId);
      if (!socket?.entry) return;
      const { entry } = socket, time = socket.offset + timestamp * 1000;
      const message = { type, time: this.full ? time : -1, opcode, data };
      if (this.content === 'embed') (entry._webSocketMessages ??= []).push(message);
      else if (this.content === 'attach') {
        socket.file ??= randomUUID().replaceAll('-', '') + '.jsonl';
        entry.response.content._file ??= this.#reference(socket.file);
        const name = socket.file;
        this.#files.set(name, Buffer.concat([this.#files.get(name) ?? Buffer.alloc(0), Buffer.from(JSON.stringify(message) + '\n')]));
      }
      if (!this.full) return;
      socket.first ??= time;
      entry.time = time - socket.first;
      if (type === 'receive') {
        const length = opcode === 1 ? Buffer.byteLength(data) : Buffer.from(data, 'base64').length;
        entry.response._transferSize = Math.max(0, entry.response._transferSize) + 6 + (length >= 2 ** 16 ? 8 : length > 125 ? 2 : 0) + length;
      }
    };
    // Ahead of the routes, which may answer a request as soon as they see it.
    const listener = (method, params) => handlers[method]?.(params);
    // Frames in other processes and workers report their own requests.
    const childListener = (method, params, sessionId) => {
      if (method.startsWith('Network.') || method.startsWith('Fetch.')) handlers[method]?.(params, sessionId);
    };
    for (const [event, listen] of [['protocol', listener], ['frameprotocol', childListener], ['workerprotocol', childListener]]) {
      page.prependListener(event, listen);
      this.#stops.push(() => page.off(event, listen));
    }

    const { routing } = page;
    routing.wrapSend((send, sessionId) => (method, params) => {
      if (this.#stopped) return send(method, params);
      const hop = requests.get(paused.get(pausedKey(params?.requestId, sessionId)))?.hops.at(-1);
      const flag = { 'Fetch.failRequest': '_wasAborted', 'Fetch.fulfillRequest': '_wasFulfilled', 'Fetch.continueRequest': '_wasContinued' }[method];
      if (hop && flag && !hop.ignored) {
        const { url, method: verb, headers, postData: body } = flag === '_wasContinued' ? params : {};
        // Requests that no route matched are also continued.
        const routed = () => [routing.routes, routing.context].some(table => table?.entries.some(({ match }) => match(hop.entry.request.url)));
        if (flag !== '_wasContinued' || url || verb || headers || body || routed()) hop.entry[flag] = true;
        if (url || verb || headers || body) {
          const { request } = hop.entry;
          if (url) request.url = url;
          if (verb) request.method = verb;
          if (headers) {
            hop.overridden = true;
            setRequestHeaders(hop.entry, headers);
          }
          if (body) request.postData = postData(Buffer.from(body, 'base64'), header(request.headers, 'content-type'));
        }
      }
      return send(method, params);
    });
    await page.send('Network.enable');
  }

  #store(bytes, type) {
    const name = createHash('sha1').update(bytes).digest('hex') + '.' + extension(type);
    this.#files.set(name, bytes);
    return this.#reference(name);
  }

  #reference(name) { return this.prefix ? this.prefix + '/' + name : name; }

  async save(client) {
    while (this.#pending.size) await Promise.all(this.#pending);
    if (this.#extras.size) await Promise.race([Promise.all(this.#extras), delay(1000, undefined, { ref: false })]);
    this.#stopped = true;
    for (const stop of this.#stops) stop();
    for (const measure of this.#measures) measure();
    const [{ product = '' }, { version }] = await Promise.all([client.send('Browser.getVersion').catch(() => ({})),
      readFile(new URL('./package.json', import.meta.url), 'utf8').then(JSON.parse)]);
    const log = { version: '1.2', creator: { name: 'Bloodwright', version }, browser: { name: 'chromium', version: product.split('/').at(-1) },
      pages: this.#pages.length ? this.#pages : undefined, entries: this.#entries };
    const har = Buffer.from(JSON.stringify({ log }));
    await mkdir(dirname(this.path), { recursive: true });
    if (this.zipped) return writeFile(this.path, zip(new Map([['har.har', har], ...this.#files])));
    if (this.#files.size) await mkdir(this.directory, { recursive: true });
    await Promise.all([writeFile(this.path, har), ...[...this.#files].map(([name, bytes]) => writeFile(join(this.directory, name), bytes))]);
  }
}

function httpVersion(protocol) {
  return !protocol || protocol === 'http/1.1' ? 'HTTP/1.1' : protocol === 'h2' ? 'HTTP/2.0' : protocol;
}

/** The HAR files that a context records: its recordHar option, tracing.startHar, and routeFromHAR with update. */
export class HarRecordings {
  #all = new Set();
  #started;

  constructor(pages, client, baseURL) {
    this.pages = pages;
    this.client = client;
    this.baseURL = baseURL;
  }

  /** Records one page, or else every page of the context. */
  async start(options, page) {
    const recorder = new HarRecorder(options, this.baseURL);
    this.#all.add({ recorder, page, added: new WeakMap() });
    await Promise.all((page ? [page] : this.pages()).map(page => recorder.addPage(page)));
    return recorder;
  }
  /** Adds a new page to the recordings of every page, unless it is already there. */
  addPage(page) {
    return [...this.#all].filter(entry => !entry.page).map(({ recorder, added }) => {
      if (!added.has(page)) added.set(page, recorder.addPage(page));
      return added.get(page);
    });
  }

  update(path, { url, updateContent = 'attach', updateMode = 'minimal' }, page) {
    return this.start({ path, content: updateContent, mode: updateMode, urlFilter: url }, page);
  }

  async startHar(path, { content, mode, urlFilter, resourcesDir } = {}) {
    if (this.#started) throw new Error('HAR recording has already been started');
    if (resourcesDir && /\.zip$/i.test(path)) throw new Error('resourcesDir option is not compatible with a .zip har file');
    checkRecordHar({ path, content, mode });
    this.#started = this.start({ path, content, mode, urlFilter, resourcesDir });
    await this.#started;
    const dispose = () => this.stopHar();
    return { dispose, [Symbol.asyncDispose]: dispose };
  }
  async stopHar() {
    if (!this.#started) throw new Error('HAR recording has not been started');
    const started = this.#started;
    this.#started = undefined;
    await this.#save(await started);
  }

  async #save(recorder) {
    for (const entry of this.#all) if (entry.recorder === recorder) this.#all.delete(entry);
    await recorder.save(this.client);
  }
  async saveAll() { await Promise.all([...this.#all].map(({ recorder }) => this.#save(recorder))); }
}
