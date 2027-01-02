import { createHash } from 'node:crypto';
import { appendFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { disposable } from './runner-bindings.js';
import { zip } from './runner-zip.js';

const now = () => performance.now();
const lines = events => events.map(event => JSON.stringify(event) + '\n').join('');
const digest = value => createHash('sha1').update(value).digest('hex');
const headersArray = headers => Object.entries(headers).map(([name, value]) => ({ name, value: String(value) }));
const mimeType = headers => headers.find(header => header.name.toLowerCase() === 'content-type')?.value ?? 'x-unknown';
const runnerDir = dirname(fileURLToPath(import.meta.url));

function location() {
  for (const site of new Error().stack.split('\n').slice(1)) {
    const match = /(?:\(|at )((?:file:\/\/|\/|[A-Za-z]:[\\/]).*):(\d+):(\d+)\)?$/.exec(site);
    if (!match) continue;
    const file = match[1].startsWith('file:') ? fileURLToPath(match[1]) : match[1];
    if (dirname(file) !== runnerDir && !/[\\/]node_modules[\\/]/.test(file))
      return { file, line: Number(match[2]), column: Number(match[3]) };
  }
}

function captureDocument(childFrames) {
  function serialize(node) {
    if (node.nodeType === Node.TEXT_NODE) return node.data;
    if (node.nodeType !== Node.ELEMENT_NODE || /^(script|noscript|base)$/i.test(node.tagName)) return;
    if (node.tagName === 'META' && node.hasAttribute('http-equiv')) return;
    const attrs = Object.create(null);
    for (const { name, value } of node.attributes) {
      if (/^on/i.test(name) || name === 'srcdoc' || /^javascript:/i.test(value.trim())) continue;
      if (/^(IFRAME|FRAME)$/.test(node.tagName) && name === 'src') continue;
      attrs[name] = value;
    }
    if (/^(IFRAME|FRAME)$/.test(node.tagName)) {
      const frame = childFrames.find(child => child.url === node.src);
      if (frame) attrs.__playwright_src__ = '/' + frame.id;
    }
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(node.tagName)) attrs.__playwright_value_ = node.value;
    if (node.tagName === 'INPUT') attrs.__playwright_checked_ = String(node.checked);
    if (node.tagName === 'OPTION') attrs.__playwright_selected_ = String(node.selected);
    const children = [...node.childNodes].map(serialize).filter(child => child !== undefined);
    if (node.shadowRoot) children.unshift(['TEMPLATE', { __playwright_shadow_root_: '' },
      ...[...node.shadowRoot.childNodes].map(serialize).filter(child => child !== undefined)]);
    return [node.tagName, attrs, ...children];
  }
  return { frameUrl: location.href, doctype: document.doctype?.name, html: serialize(document.documentElement),
    viewport: { width: innerWidth, height: innerHeight } };
}

export class Tracing {
  #context;
  #options;
  #chunk;
  #network = [];
  #resources = new Map();
  #ids = new WeakMap();
  #sequence = 0;
  #directory;
  #networkPages = new Map();
  #pending = new Set();
  #writes = Promise.resolve();
  #serial = Promise.resolve();
  #assertOpen;
  #collect;

  constructor(context, assertOpen = () => {}) {
    this.#context = context;
    this.#assertOpen = assertOpen;
  }

  #queue(action) {
    const result = this.#serial.then(action);
    this.#serial = result.catch(() => {});
    return result;
  }

  start(options = {}) {
    return this.#queue(async () => {
      this.#assertOpen();
      if (this.#options) throw new Error('Tracing has been already started');
      if (options.live) this.#directory = await mkdtemp(join(tmpdir(), 'bloodwright-trace-'));
      this.#options = options;
      try {
        await this.#startChunk(options);
        return disposable(() => this.stop());
      }
      catch (error) { await this.#stop(); throw error; }
    });
  }

  startChunk(options = {}) { return this.#queue(() => this.#startChunk(options)); }

  async #startChunk({ name, title }) {
    if (!this.#options) throw new Error('Must start tracing before starting a new chunk');
    await this.#stopChunk();
    if (!this.#context) {
      this.#network = [];
      this.#resources.clear();
    }
    const chunk = this.#chunk = { events: [], files: new Map(), groups: [], pages: new Map(), sources: new Set() };
    if (this.#directory) {
      chunk.prefix = basename(name || this.#options.name || 'trace') + '-' + ++this.#sequence;
      this.#live(chunk.prefix + '.network', lines(this.#network));
    }
    const settings = this.#context?.settings ?? {};
    const { baseURL, deviceScaleFactor, isMobile, userAgent, viewport = { width: 1280, height: 720 } } = settings;
    this.#event(chunk, { type: 'context-options', version: 10, origin: 'library', browserName: this.#context ? 'chromium' : '',
      playwrightVersion: '1.66.1', sdkLanguage: 'javascript', platform: process.platform, wallTime: Date.now(), monotonicTime: now(),
      title, options: this.#context ? { baseURL, viewport, deviceScaleFactor, isMobile, userAgent } : {} });
    await Promise.all(this.#context?.pages().map(page => this.addPage(page)) ?? []);
    return disposable(() => this.stopChunk());
  }

  stopChunk({ path } = {}) { return this.#queue(() => this.#stopChunk(path)); }
  stop({ path } = {}) { return this.#queue(() => this.#stop(path)); }
  collectOnStop(collect) { this.#collect = collect; }

  async #stop(path) {
    try { await this.#stopChunk(path, this.#collect); }
    finally {
      this.#collect = undefined;
      this.#options = undefined;
      for (const remove of this.#networkPages.values()) remove();
      this.#networkPages.clear();
      this.#network = [];
      this.#resources.clear();
      await this.#writes;
      if (this.#directory) await rm(this.#directory, { recursive: true, force: true });
      this.#directory = undefined;
    }
  }

  async #stopChunk(path, collect) {
    const chunk = this.#chunk;
    if (!chunk) {
      if (path) throw new Error('Must start tracing before stopping');
      return;
    }
    this.#chunk = undefined;
    while (chunk.groups.length) this.#endGroup(chunk);
    await Promise.all([...chunk.pages.values()].map(remove => remove()));
    await Promise.allSettled(this.#pending);
    if (!path && !collect) return;
    const files = new Map([['trace.trace', lines(chunk.events)], ['trace.network', lines(this.#network)], ...this.#resources, ...chunk.files]);
    if (this.#options.sources) {
      const sourceFiles = [...chunk.sources];
      const ordinals = new Map(sourceFiles.map((file, index) => [file, index]));
      const stacks = chunk.events.filter(event => event.stack).map(event => [event.callId,
        event.stack.map(({ file, line, column }) => [ordinals.get(file), line, column, ''])]);
      files.set('trace.stacks', JSON.stringify({ files: sourceFiles, stacks }));
      await Promise.all([...chunk.sources].map(async file => {
        if (!isAbsolute(file)) return;
        const source = await readFile(file).catch(() => undefined);
        if (source) files.set('resources/src@' + digest(file) + '.txt', source);
      }));
    }
    collect?.(files);
    if (path) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, zip(files));
    }
  }

  #live(file, content, append = false) {
    if (!this.#directory) return;
    const path = join(this.#directory, file);
    this.#writes = this.#writes.then(async () => {
      await mkdir(dirname(path), { recursive: true });
      await (append ? appendFile : writeFile)(path, content);
    }).catch(() => {});
  }

  #event(chunk, event) {
    chunk.events.push(event);
    if (chunk.prefix) this.#live(chunk.prefix + '.trace', lines([event]), true);
  }

  #id(object) {
    if (!this.#ids.has(object)) this.#ids.set(object, 'object@' + ++this.#sequence);
    return this.#ids.get(object);
  }

  async group(name, { location: site = location() } = {}) {
    const chunk = this.#chunk;
    if (chunk) {
      const callId = this.#before(chunk, { title: name, class: 'Tracing', method: 'tracingGroup' }, site);
      chunk.groups.push(callId);
    }
    return disposable(() => this.groupEnd());
  }

  #endGroup(chunk) { this.#event(chunk, { type: 'after', callId: chunk.groups.pop(), endTime: now() }); }
  async groupEnd() { if (this.#chunk?.groups.length) this.#endGroup(this.#chunk); }

  #before(chunk, data, site) {
    const callId = 'call@' + ++this.#sequence;
    if (site?.file) chunk.sources.add(site.file);
    this.#event(chunk, { type: 'before', callId, startTime: now(), parentId: chunk.groups.at(-1),
      ...data, params: data.params ?? {}, stack: site?.file ? [{ line: 0, column: 0, ...site }] : undefined });
    return callId;
  }

  async action(label, page, run, params) {
    const chunk = this.#chunk;
    if (!chunk) return run();
    const method = label.slice(label.lastIndexOf('.') + 1).replace(/\(.*$/, '');
    const kind = label.startsWith('locator(') ? 'Locator' : label.startsWith('request.') ? 'APIRequestContext' : 'Page';
    const callId = this.#before(chunk, { title: label, method, class: kind, pageId: page && this.#id(page), params }, location());
    if (page && this.#options.snapshots) await this.#snapshot(chunk, page, callId, 'before');
    let error;
    try { return await run(); }
    catch (thrown) {
      error = { name: thrown?.name ?? 'Error', message: thrown?.message ?? String(thrown), stack: thrown?.stack };
      throw thrown;
    } finally {
      if (this.#chunk === chunk) {
        const endTime = now();
        if (page && this.#options.snapshots) await this.#snapshot(chunk, page, callId, 'after');
        this.#event(chunk, { type: 'after', callId, endTime, error: error && { error } });
      }
    }
  }

  async #snapshot(chunk, page, callId, phase) {
    const frames = page.frames();
    await Promise.allSettled(frames.map(async frame => {
      const data = await frame.evaluate(captureDocument, frame.childFrames().map(child => ({ id: this.#id(child), url: child.url() })));
      if (data?.html && this.#chunk === chunk) this.#event(chunk, { type: 'frame-snapshot', snapshot: {
        ...data, phase, callId, pageId: this.#id(page), frameId: this.#id(frame), isMainFrame: frame === page.mainFrame(),
        timestamp: now(), wallTime: Date.now(), collectionTime: 0, resourceOverrides: [],
      } });
    }));
  }

  async addPage(page) {
    const chunk = this.#chunk;
    if (this.#options?.snapshots) this.#recordPageNetwork(page);
    if (!chunk || chunk.pages.has(page)) return;
    const pageId = this.#id(page);
    const console = message => this.#event(chunk, { type: 'console', time: now(), pageId, text: message.text(),
      messageType: message.type(), args: message.args().map(arg => ({ preview: arg.toString() })), location: message.location() });
    const pageerror = error => this.#event(chunk, { type: 'event', class: 'BrowserContext', method: 'pageError', time: now(), pageId,
      params: { error: { name: error.name, message: error.message, stack: error.stack } } });
    page.on('console', console).on('pageerror', pageerror);
    const cast = this.#options.screenshots ? page.traceScreencast(frame => {
      if (this.#chunk !== chunk) return;
      const file = 'resources/' + pageId + '-' + ++this.#sequence + '.jpeg';
      chunk.files.set(file, frame.data);
      this.#live(file, frame.data);
      this.#event(chunk, { type: 'screencast-frame', pageId, file, width: frame.viewportWidth, height: frame.viewportHeight,
        timestamp: now(), frameSwapWallTime: frame.timestamp });
    }).catch(() => undefined) : undefined;
    chunk.pages.set(page, async () => {
      page.off('console', console).off('pageerror', pageerror);
      await (await cast)?.[Symbol.asyncDispose]();
    });
    await cast;
  }

  #requests = new WeakMap();

  #recordPageNetwork(page) {
    if (this.#networkPages.has(page)) return;
    const pageId = this.#id(page);
    const start = request => this.#requests.set(request, { monotonic: now(), wall: Date.now() });
    const finish = request => {
      const task = this.#pageRequest(request, pageId);
      this.#pending.add(task);
      void task.catch(() => {}).finally(() => this.#pending.delete(task));
    };
    const remove = () => {
      page.off('request', start).off('requestfinished', finish).off('requestfailed', finish).off('close', remove);
      this.#networkPages.delete(page);
    };
    page.on('request', start).on('requestfinished', finish).on('requestfailed', finish).once('close', remove);
    this.#networkPages.set(page, remove);
  }

  async #pageRequest(request, pageId) {
    const response = request.existingResponse();
    const start = this.#requests.get(request);
    let frame;
    try { frame = request.frame(); } catch {}
    const bytes = await response?.body().catch(() => undefined);
    this.resource({ pageId, frameId: frame && this.#id(frame), url: request.url(), method: request.method(),
      requestHeaders: headersArray(request.headers()), body: request.postDataBuffer(), start, status: response?.status(),
      statusText: response?.statusText(), responseHeaders: headersArray(response?.headers() ?? {}), bytes, failure: request.failure()?.errorText });
  }

  get active() { return !!this.#options; }

  resource({ url, method, pageId, frameId, start, requestHeaders, body, status = -1, statusText = '', responseHeaders = [], bytes, failure }) {
    if (!this.#options) return;
    const store = data => {
      if (data == null) return;
      const file = 'resources/' + digest(data) + '.dat';
      if (!this.#resources.has(file)) {
        this.#resources.set(file, data);
        this.#live(file, data);
      }
      return file;
    };
    const time = start ? now() - start.monotonic : 0;
    const event = { type: 'resource-snapshot', snapshot: {
      pageref: pageId, _frameref: frameId, _apiRequestRef: pageId ? undefined : this.#id(this),
      startedDateTime: new Date(start?.wall ?? Date.now()).toISOString(), _monotonicTime: start?.monotonic ?? now(), time,
      request: { method, url, httpVersion: 'HTTP/1.1', cookies: [], headers: requestHeaders,
        queryString: [...new URL(url).searchParams].map(([name, value]) => ({ name, value })), headersSize: -1,
        bodySize: body?.length ?? 0, postData: body == null ? undefined : { mimeType: mimeType(requestHeaders), _file: store(body) } },
      response: { status, statusText, httpVersion: 'HTTP/1.1', cookies: [], headers: responseHeaders, headersSize: -1,
        redirectURL: responseHeaders.find(header => header.name.toLowerCase() === 'location')?.value ?? '', bodySize: bytes?.length ?? -1,
        content: { size: bytes?.length ?? -1, mimeType: mimeType(responseHeaders), _file: store(bytes) }, _failureText: failure },
      cache: {}, timings: { send: 0, wait: time, receive: 0 },
    } };
    this.#network.push(event);
    if (this.#chunk?.prefix) this.#live(this.#chunk.prefix + '.network', lines([event]), true);
  }
}
