import { operationTimeout } from './launcher.js';
import { TimeoutError } from './runner-events.js';
import { lazy } from './runner-lazy.js';
import { globUrlMatcher } from './runner-route.js';

const lifecycleNames = { load: 'load', domcontentloaded: 'DOMContentLoaded', networkidle: 'networkIdle' };

export function checkWaitUntil(name, value, states = ['load', 'domcontentloaded', 'networkidle', 'commit']) {
  if (!states.includes(value)) throw new Error(name + ': expected one of (' + states.join('|') + ')');
}

/** A test for the URLs that `waitForURL()` and `waitForNavigation()` accept. */
export function urlMatcher(url, baseURL) {
  if (url === undefined || url === '') return () => true;
  if (typeof url === 'string') return globUrlMatcher(url, baseURL);
  if (url instanceof RegExp) return href => { url.lastIndex = 0; return url.test(href); };
  if (typeof url === 'function') return href => url(new URL(href));
  if (typeof url?.test === 'function') return href => url.test(href);
  throw new Error('url parameter should be string, RegExp, URLPattern or function');
}

/** The load events of the document in a frame, from Chrome's lifecycle events. */
export class DocumentState {
  #loaderId;
  #reached = new Set();
  #retired = new Set();

  commit(loaderId) {
    if (!loaderId || loaderId === this.#loaderId || this.#retired.has(loaderId)) return false;
    if (this.#loaderId) {
      this.#retired.add(this.#loaderId);
      if (this.#retired.size > 64) this.#retired.delete(this.#retired.values().next().value);
    }
    this.#reached.clear();
    this.#loaderId = loaderId;
    return true;
  }
  event({ loaderId, name }) {
    if (loaderId && loaderId !== this.#loaderId && !this.commit(loaderId)) return;
    if (name === 'init') this.#reached.clear();
    this.#reached.add(name);
  }
  reopen() { this.#reached.clear(); }
  get loaderId() { return this.#loaderId; }
  has(state) { return state === 'commit' || this.#reached.has(lifecycleNames[state]); }
}

async function responseBody(page, requestId, sessions) {
  let failure;
  for (const sessionId of new Set(sessions)) {
    try {
      const { body, base64Encoded } = await page.sendTo(sessionId, 'Network.getResponseBody', { requestId });
      return Buffer.from(body, base64Encoded ? 'base64' : 'utf8');
    } catch (error) { failure ??= error; }
  }
  throw failure;
}

function documentResponse(page, sessions, { requestId, response: { url, status, statusText, headers } }) {
  const names = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
  const bytes = responseBody(page, requestId, sessions);
  void bytes.catch(() => {});
  return {
    url: () => url, status: () => status, statusText: () => statusText || lazy.http.STATUS_CODES[status] || '',
    ok: () => status >= 200 && status < 300,
    headers: () => ({ ...names }), allHeaders: async () => ({ ...names }),
    headerValue: async name => names[name.toLowerCase()] ?? null,
    body: () => bytes, text: async () => (await bytes).toString(), json: async () => JSON.parse((await bytes).toString()),
  };
}

/**
 * Collects what Chrome reports about one frame, in whichever process the frame is, until `stop()`.
 * A new process can commit its document before Chrome sends its events, so the frame also reports the document it has.
 */
class FrameRecorder {
  #page;
  #frame;
  #frameId;
  #seen;
  #main;
  #wake = () => {};
  #listener = message => this.#event(message);
  #observer = navigation => { this.#navigated(navigation); this.#wake(); };
  responses = new Map();
  navigations = [];
  detached = false;

  constructor(frame) {
    this.#page = frame.page();
    this.#frame = frame;
    this.#seen = frame.document.loaderId;
    frame.observers.add(this.#observer);
    this.#frameId = frame.id;
    this.#main = this.#page.sessionInfo().sessionId;
    this.#page.client.on('event', this.#listener);
  }
  stop() {
    this.#page.client.off('event', this.#listener);
    this.#frame.observers.delete(this.#observer);
  }

  #navigated({ loaderId, url, urlFragment = '', unreachableUrl }) {
    if (!loaderId || loaderId === this.#seen) return;
    this.#seen = loaderId;
    this.navigations.push({ loaderId, url: url + urlFragment, unreachableUrl });
  }

  #event({ method, params, sessionId }) {
    if (method === 'Network.responseReceived') {
      if (params.frameId !== this.#frameId || params.type !== 'Document') return;
      this.responses.set(params.loaderId, { ...params, sessionId: sessionId === this.#main ? undefined : sessionId });
    } else if (method === 'Page.frameNavigated') {
      if (params.frame.id !== this.#frameId) return;
      this.#navigated(params.frame);
    } else if (method === 'Page.navigatedWithinDocument') {
      if (params.frameId !== this.#frameId) return;
      this.navigations.push({ url: params.url });
    } else if (method === 'Page.lifecycleEvent') {
      if (params.frameId !== this.#frameId) return;
    } else if (method === 'Page.frameDetached') {
      if (params.frameId !== this.#frameId || params.reason === 'swap') return;
      this.detached = true;
    } else return;
    this.#wake();
  }

  async until(ready, { signal, deadline, message }) {
    for (;;) {
      signal?.throwIfAborted();
      const { promise, resolve } = Promise.withResolvers();
      this.#wake = resolve;
      if (this.detached) throw new Error('Navigating frame was detached');
      const value = ready();
      if (value !== undefined) return value;
      const left = deadline - performance.now();
      if (left <= 0) throw new TimeoutError(message);
      // Chrome reports nothing for a frame while it moves to another process.
      const timer = setTimeout(resolve, Math.min(left, 100));
      signal?.addEventListener('abort', resolve, { once: true });
      try { await promise; }
      finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', resolve);
      }
    }
  }

  async response(loaderId) {
    const received = this.responses.get(loaderId);
    if (!received || !/^https?:/.test(received.response.url)) return null;
    // A frame that moved to another process can leave the body in either one.
    const { sessionId } = await this.#frame.target();
    return documentResponse(this.#page, [received.sessionId, sessionId, undefined], received);
  }
}

const limits = (frame, timeout, label) => {
  const ms = operationTimeout(timeout);
  return { signal: frame.page().signal, deadline: ms ? performance.now() + ms : Infinity,
    message: 'Timeout ' + ms + 'ms exceeded waiting for ' + label };
};

async function watchNetwork(page) {
  const sessions = (await page.oopifSessions()).map(({ sessionId }) => sessionId);
  await Promise.allSettled([undefined, ...sessions].map(sessionId => page.sendTo(sessionId, 'Network.enable', {})));
}

export async function gotoFrame(frame, url, { timeout, waitUntil = 'load', referer } = {}) {
  checkWaitUntil('waitUntil', waitUntil);
  const page = frame.page();
  const headers = Object.entries(page.options.extraHTTPHeaders ?? {});
  const usual = headers.find(([name]) => name.toLowerCase() === 'referer')?.[1];
  if (usual !== undefined && referer !== undefined && usual !== referer) {
    throw new Error('"referer" is already specified as extra HTTP header');
  }
  const limit = limits(frame, timeout, 'navigation to "' + url + '"');
  const recorder = new FrameRecorder(frame);
  try {
    await watchNetwork(page);
    const { sessionId } = await frame.target();
    const sent = page.sendTo(sessionId, 'Page.navigate', { url, frameId: frame.id, referrer: referer ?? usual });
    let result;
    void sent.then(value => { result = { value }; }, error => { result = { error }; });
    const { value, error } = await recorder.until(() => result, limit);
    if (error) throw error;
    const { loaderId, errorText, isDownload } = value;
    if (errorText) throw new Error(errorText + ' at ' + url);
    if (isDownload) throw new Error('Download is starting');
    if (!loaderId) {
      await recorder.until(() => recorder.navigations.find(event => !event.loaderId), limit);
      return null;
    }
    await recorder.until(() => frame.document.loaderId === loaderId && frame.document.has(waitUntil) || undefined, limit);
    return await recorder.response(loaderId);
  } finally { recorder.stop(); }
}

/** Starts to listen at once, so that a navigation cannot happen before the wait does. */
export async function waitForFrameNavigation(frame, { url, waitUntil = 'load', timeout } = {}) {
  checkWaitUntil('waitUntil', waitUntil);
  const matches = urlMatcher(url, frame.page().options.baseURL);
  const limit = limits(frame, timeout, 'navigation');
  const recorder = new FrameRecorder(frame);
  try {
    void watchNetwork(frame.page()).catch(() => {});
    const event = await recorder.until(() => recorder.navigations.find(item => matches(item.url)), limit);
    if (event.unreachableUrl) throw new Error('Navigation to ' + event.unreachableUrl + ' failed');
    await recorder.until(() => frame.document.has(waitUntil) || undefined, limit);
    return event.loaderId ? await recorder.response(event.loaderId) : null;
  } finally { recorder.stop(); }
}

export async function waitForFrameState(frame, state, timeout) {
  checkWaitUntil('state', state);
  const recorder = new FrameRecorder(frame);
  try { await recorder.until(() => frame.document.has(state) || undefined, limits(frame, timeout, 'load state "' + state + '"')); }
  finally { recorder.stop(); }
}

// The functions below run in the page.

export function documentContent() {
  return (document.doctype ? new XMLSerializer().serializeToString(document.doctype) : '') + document.documentElement.outerHTML;
}

export function writeDocument(html) {
  document.open();
  document.write(html);
  document.close();
}

export async function insertScriptTag({ url, content, type }) {
  const script = document.createElement('script');
  if (type || url === undefined) script.type = type || 'text/javascript';
  if (url !== undefined) {
    script.src = url;
    const loaded = new Promise((resolve, reject) => {
      script.onload = resolve;
      script.onerror = () => reject(new Error('Failed to load script at ' + script.src));
    });
    document.head.appendChild(script);
    await loaded;
    return script;
  }
  script.text = content;
  let blocked;
  const onViolation = event => { blocked = event; };
  document.addEventListener('securitypolicyviolation', onViolation);
  document.head.appendChild(script);
  // Chrome reports a blocked script in a later task.
  const { port1, port2 } = new MessageChannel();
  await new Promise(resolve => { port1.onmessage = resolve; port2.postMessage(0); });
  port1.close();
  document.removeEventListener('securitypolicyviolation', onViolation);
  if (blocked) throw new Error('Executing inline script violates the following Content Security Policy directive: ' + blocked.violatedDirective);
  return script;
}

export async function insertStyleTag({ url, content }) {
  const element = document.createElement(url === undefined ? 'style' : 'link');
  if (url === undefined) {
    element.type = 'text/css';
    element.textContent = content;
  } else {
    element.rel = 'stylesheet';
    element.href = url;
  }
  const loaded = new Promise((resolve, reject) => {
    element.addEventListener('load', resolve, { once: true });
    element.addEventListener('error', () => reject(new Error(
      url === undefined ? 'Failed to load inline stylesheet' : 'Failed to load stylesheet: ' + url,
    )), { once: true });
  });
  document.head.appendChild(element);
  await loaded;
  return element;
}
