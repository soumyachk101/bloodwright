import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runRecoveryBatch } from './batch-recovery.js';
import { CheckpointStore, checkpointOptions, checkpointResult, invalidCheckpoint, newCheckpoint, retainCheckpoint } from './batch-checkpoint.js';
import { attachDevTools } from './devtools.js';
import { launchDirectSession } from './direct-session.js';
import { launchTrackedChromium, withBloodwright } from './launch.js';
import { discoverBrowser, operationTimeout, profileParent } from './launcher.js';
import { loadPeer } from './playwright-peer.js';
import { plainHtmlNodes } from './dom-snapshot.js';
import { RunTraceRecorder } from './run-trace.js';
import { diffSnapshots, formatAriaTree, parseRef } from './snapshot.js';

const selectionOptions = ['engine', 'executablePath', 'cdpUrl', 'headless'];
const batchArguments = {
  open: ['url'], click: ['target'], fill: ['target', 'value'], type: ['target', 'text'],
  press: ['key'], hover: ['target'], select: ['target', 'value'], back: [], forward: [], reload: [], wait: [],
};
const navigationMethods = { back: 'goBack', forward: 'goForward', reload: 'reload' };
export const isAction = action => action === 'batch' || Object.hasOwn(batchArguments, action);

function evidence(action, params, urlBefore) {
  const target = action === 'open' ? params?.url : params?.target;
  return { action, ...(target !== undefined && { target: String(target) }),
    ...(urlBefore !== undefined && { urlBefore }) };
}

export class ActionError extends Error {
  constructor(message, outcome, options) {
    super(message, options);
    this.name = 'ActionError';
    this.outcome = outcome;
  }
}

export function actionError(action, params, cause, { dispatched = false, urlBefore } = {}) {
  if (cause instanceof ActionError) return cause;
  const message = cause instanceof Error ? cause.message : String(cause);
  return new ActionError(message, {
    status: dispatched ? 'uncertain' : 'failed',
    retrySafe: !dispatched,
    evidence: { ...evidence(action, params, urlBefore), dispatched, reason: message },
  }, { cause });
}

function successOutcome(action, params, { urlBefore, dispatched = false }, url) {
  return {
    status: 'succeeded', retrySafe: false,
    evidence: { ...evidence(action, params, urlBefore), dispatched,
      ...(url !== undefined && { url }),
      ...(urlBefore !== undefined && url !== undefined && { navigated: url !== urlBefore }) },
  };
}

const mediaTypes = new Set(['Image', 'Media', 'Font']);
const settleExpression = `new Promise(resolve => {
  const timer = setTimeout(resolve, 100);
  requestAnimationFrame(() => requestAnimationFrame(() => {
    clearTimeout(timer);
    resolve();
  }));
})`;

function limit(name, value, minimum = 1, maximum = Number.MAX_SAFE_INTEGER) {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < minimum || value > maximum)) {
    throw new Error(name + ' must be an integer between ' + minimum + ' and ' + maximum);
  }
  return value;
}

const drivers = ['direct', 'playwright'];
export const colorSchemes = ['light', 'dark'];
export const maxViewportSide = 10_000_000;

async function disposeBrowser({ browser, remove }) {
  await browser.close();
  await remove?.();
}

function snapshotOptions({ interactive = false, maxNodes, maxChars, selector, viewportOnly = false } = {}) {
  return { interactive, maxNodes: limit('maxNodes', maxNodes), maxChars: limit('maxChars', maxChars), selector, viewportOnly };
}

function snapshotMode(mode) {
  if (mode !== undefined && mode !== 'full' && mode !== 'diff') throw new Error('Invalid snapshot mode: ' + mode);
  return mode;
}

function validateAction(action, step) {
  if (!Object.hasOwn(batchArguments, action)) throw new Error('Unknown batch action: ' + action);
  for (const field of batchArguments[action]) {
    if (typeof step[field] !== 'string') throw new Error('Batch ' + action + ' requires a string ' + field);
  }
  if (action === 'press' && step.target !== undefined && typeof step.target !== 'string') {
    throw new Error('Batch press target must be a string');
  }
  if (action === 'click' && step.force !== undefined && typeof step.force !== 'boolean') {
    throw new Error('Batch click force must be a boolean');
  }
  if (action === 'wait' && typeof step.target !== 'string' && typeof step.target !== 'number') {
    throw new Error('Batch wait requires a string or numeric target');
  }
  if (step.timeout !== undefined) operationTimeout(step.timeout);
}

async function snapshotNodes(cdp, { selector, viewportOnly }, plain) {
  let nodes;
  if (plain) {
    nodes = await plainHtmlNodes(cdp);
    if (nodes) return nodes;
    plain();
  }
  if (selector === undefined) {
    ({ nodes } = await cdp.send('Accessibility.getFullAXTree'));
  } else {
    const { root } = await cdp.send('DOM.getDocument', { depth: 0 });
    const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
    if (!nodeId) throw new Error('Snapshot selector did not match: ' + selector);
    ({ nodes } = await cdp.send('Accessibility.queryAXTree', { nodeId }));
  }
  if (!viewportOnly || !nodes.length) return nodes;

  const [{ cssVisualViewport: viewport }, { documents: [document] }] = await Promise.all([
    cdp.send('Page.getLayoutMetrics'),
    cdp.send('DOMSnapshot.captureSnapshot', { computedStyles: [] }),
  ]);
  const visible = new Set();
  const { pageX, pageY, clientWidth, clientHeight } = viewport;
  const { layout, nodes: { backendNodeId } } = document;
  for (let i = 0; i < layout.nodeIndex.length; i++) {
    const [x, y, width, height] = layout.bounds[i];
    if (width > 0 && height > 0 && x < pageX + clientWidth && x + width > pageX
        && y < pageY + clientHeight && y + height > pageY) {
      visible.add(backendNodeId[layout.nodeIndex[i]]);
    }
  }
  return nodes.map(node => visible.has(node.backendDOMNodeId) ? node : { ...node, ignored: true });
}

async function stitchOopifNodes(page, nodes, sessions, viewportOnly) {
  const children = new Map();
  for (const child of sessions ?? []) {
    if (!children.has(child.parentSessionId)) children.set(child.parentSessionId, []);
    children.get(child.parentSessionId).push(child);
  }
  async function stitch(parentNodes, parentSessionId) {
    const subtrees = await Promise.all((children.get(parentSessionId) ?? []).map(async ({ sessionId, frameId }) => {
      const send = (method, params) => page.sendTo(sessionId, method, params);
      try {
        const { backendNodeId } = await page.sendTo(parentSessionId, 'DOM.getFrameOwner', { frameId });
        const owner = parentNodes.find(node => node.backendDOMNodeId === backendNodeId);
        if (!owner || (viewportOnly && owner.ignored)) return [];
        const subtree = await snapshotNodes({ send }, { viewportOnly });
        const prefix = id => sessionId + ':' + id;
        const prefixed = subtree.map(node => ({
          ...node, sessionId, nodeId: prefix(node.nodeId),
          parentId: node.parentId === undefined ? undefined : prefix(node.parentId),
          childIds: node.childIds?.map(prefix),
        }));
        const root = prefixed[0];
        if (!root) return [];
        root.parentId = owner.nodeId;
        owner.childIds = [...owner.childIds ?? [], root.nodeId];
        return stitch(prefixed, sessionId);
      } catch (error) {
        if ((await page.oopifSessions()).some(child => child.sessionId === sessionId)) throw error;
        return [];
      }
    }));
    return parentNodes.concat(...subtrees);
  }
  return stitch(nodes);
}

async function settle(cdp, signal) {
  const deadline = new AbortController();
  try {
    await Promise.race([
      cdp.send('Runtime.evaluate', { expression: settleExpression, awaitPromise: true }).catch(() => {}),
      delay(150, undefined, { signal: signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal }),
    ]);
  } finally {
    deadline.abort();
  }
  signal?.throwIfAborted();
}

async function pageInfo(page, tabIndex) {
  const title = await page.title();
  return { url: page.url(), title, tabIndex };
}

function interrupt(result, signal, onAbort) {
  if (!signal) return result;
  return new Promise((resolve, reject) => {
    const abort = () => {
      onAbort();
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    const settle = callback => value => {
      signal.removeEventListener('abort', abort);
      callback(value);
    };
    result.then(settle(resolve), settle(reject));
  });
}

class BrowserSession {
  snapshots = new WeakMap();
  lifetime = new AbortController();
  activePage;
  capturing = false;
  blockMedia = false;
  viewport;
  colorScheme;
  maxTabs;
  #tabSequence = 0;
  #tabUse = new WeakMap();
  idle;

  constructor(context, launchOptions, close) {
    this.context = context;
    this.launchOptions = { ...launchOptions, engine: launchOptions.engine ?? 'auto', headless: launchOptions.headless ?? true };
    this.close = close;
  }

  page() {
    const page = this.activePage;
    return page && !page.isClosed() ? page : this.activate(this.context.pages().find(tab => !tab.isClosed()));
  }

  activate(page) {
    if (page) this.#tabUse.set(page, ++this.#tabSequence);
    return this.activePage = page;
  }

  async trimTabs() {
    if (this.maxTabs === undefined) return;
    const pages = this.context.pages().filter(page => !page.isClosed());
    const active = this.page();
    const candidates = pages.filter(page => page !== active)
      .sort((a, b) => (this.#tabUse.get(a) ?? 0) - (this.#tabUse.get(b) ?? 0));
    for (const page of candidates.slice(0, Math.max(0, pages.length - this.maxTabs))) await page.close();
  }

  async configureMedia(page) {
    const state = this.state(page);
    if (Boolean(state.stopBlockingMedia) === this.blockMedia) return;
    const cdp = await this.cdp(page);
    if (!this.blockMedia) {
      await cdp.send('Fetch.disable');
      state.stopBlockingMedia();
      state.stopBlockingMedia = undefined;
      return;
    }
    const paused = ({ requestId, resourceType }) => {
      const response = mediaTypes.has(resourceType)
        ? cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
        : cdp.send('Fetch.continueRequest', { requestId });
      void response.catch(() => {});
    };
    const protocol = (method, params) => { if (method === 'Fetch.requestPaused') paused(params); };
    const event = cdp === page ? 'protocol' : 'Fetch.requestPaused';
    const listener = cdp === page ? protocol : paused;
    cdp.on(event, listener);
    try {
      await cdp.send('Fetch.enable', { patterns: [...mediaTypes].map(resourceType => ({ resourceType })) });
      state.stopBlockingMedia = () => cdp.off(event, listener);
    } catch (error) {
      cdp.off(event, listener);
      throw error;
    }
  }

  async configureEmulation(page) {
    const { viewport, colorScheme } = this;
    const state = this.state(page);
    if (state.viewport !== viewport) {
      await page.setViewportSize(viewport);
      state.viewport = viewport;
    }
    if (state.colorScheme !== colorScheme) {
      await page.emulateMedia({ colorScheme });
      state.colorScheme = colorScheme;
    }
  }

  async configureEmulationInOtherTabs(activePage) {
    const pages = this.context.pages().filter(page => page !== activePage && !page.isClosed());
    const results = await Promise.allSettled(pages.map(page => this.configureEmulation(page)));
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected' && !pages[index].isClosed()) throw result.reason;
    }
  }

  state(page) {
    if (!this.snapshots.has(page)) {
      const state = { cdp: undefined, devtools: undefined, lastSnapshot: undefined, refs: new Map() };
      this.snapshots.set(page, state);
      page.on('framenavigated', (frame) => {
        if (frame !== page.mainFrame()) return;
        state.lastSnapshot = undefined;
        state.refs.clear();
      });
    }
    return this.snapshots.get(page);
  }

  async cdp(page) {
    const state = this.state(page);
    return state.cdp ??= await this.context.newCDPSession(page);
  }

  async devtools(page) {
    const state = this.state(page);
    const tools = await (state.devtools ??= attachDevTools(page));
    if (this.capturing) await tools.capture();
    return tools;
  }

  async info(page) {
    return pageInfo(page, this.context.pages().indexOf(page));
  }
}

export class SessionManager {
  #checkpoints;
  #checkpointMaxEntries;
  #sessions = new Map();
  #runTraces = new Map();
  #operations = new Map();
  #cleanups = new Set();
  #profileDir;
  #maxTabs;
  #idleTimeoutMs;
  #driver;
  #standby;

  constructor({ profileDir, maxTabs, idleTimeoutMs, checkpointMaxEntries, driver = process.env.BLOODWRIGHT_DRIVER || 'direct' } = {}) {
    if (checkpointMaxEntries !== undefined) {
      if (!Number.isSafeInteger(checkpointMaxEntries) || checkpointMaxEntries < 1 || checkpointMaxEntries > 32) {
        throw new Error('invalid-checkpoint-options');
      }
      this.#checkpointMaxEntries = checkpointMaxEntries;
    }
    if (!drivers.includes(driver)) throw new Error('Driver must be direct or playwright');
    this.#driver = driver;
    this.#profileDir = profileDir;
    this.#maxTabs = limit('maxTabs', maxTabs ?? (process.env.BLOODWRIGHT_MAX_TABS === undefined
      ? undefined : Number(process.env.BLOODWRIGHT_MAX_TABS)));
    this.#idleTimeoutMs = limit('idleTimeoutMs', idleTimeoutMs ?? Number(process.env.BLOODWRIGHT_IDLE_TIMEOUT_MS ?? 0),
      0, 2_147_483_647);
  }

  #scheduleIdle(name) {
    const current = this.#sessions.get(name);
    if (!current || !this.#idleTimeoutMs) return;
    current.idle = setTimeout(() => {
      if (this.#sessions.get(name) !== current || this.#operations.has(name)) return;
      const closing = this.#retire(name);
      if (closing) this.#trackCleanup(closing);
    }, this.#idleTimeoutMs);
    current.idle.unref();
  }

  #trackCleanup(cleanup) {
    this.#cleanups.add(cleanup);
    const remove = () => this.#cleanups.delete(cleanup);
    void cleanup.then(remove, remove);
  }

  #retire(name) {
    const current = this.#sessions.get(name);
    if (current) {
      this.#checkpoints?.invalidate(current.lifetime.signal);
      this.#sessions.delete(name);
      clearTimeout(current.idle);
      current.lifetime.abort();
      return current.close();
    }
  }

  #run(name, operation, signal, cooperative = false, checkpoint = false) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    let queue = this.#operations.get(name);
    if (!queue) {
      clearTimeout(this.#sessions.get(name)?.idle);
      queue = { pending: Promise.resolve(), opening: undefined, closed: false };
      this.#operations.set(name, queue);
    }
    let running = false;
    const previous = queue.pending;
    const result = previous.then(async () => {
      signal?.throwIfAborted();
      if (queue.closed) throw new Error('Session closed: ' + name);
      if (!checkpoint && this.#checkpoints) {
        const current = this.#sessions.get(name);
        if (current) {
          this.#checkpoints.invalidate(current.lifetime.signal);
          current.checkpointRevision = undefined;
        }
      }
      running = true;
      try {
        return await operation(queue);
      } finally {
        running = false;
      }
    });
    const response = interrupt(result, signal, () => {
      if (!running || cooperative || this.#operations.get(name) !== queue) return;
      const closing = this.#retire(name);
      if (closing) this.#trackCleanup(closing);
      if (queue.opening) this.#trackCleanup(queue.opening.catch(() => {}));
    });
    const pending = previous.then(() => response).catch(() => {}).finally(() => {
      if (this.#operations.get(name) === queue && queue.pending === pending) {
        this.#operations.delete(name);
        this.#scheduleIdle(name);
      }
    });
    queue.pending = pending;
    return response;
  }

  #get(name) {
    const session = this.#sessions.get(name);
    if (!session) throw new Error('No open session: ' + name);
    return session;
  }

  async #onPage(name, operation) {
    const session = this.#get(name);
    const page = session.page();
    if (!page) throw new Error('No open tab in session: ' + name);
    await session.configureEmulation(page);
    return operation(session, page);
  }

  #withPage(name, operation, signal) {
    return this.#run(name, () => this.#onPage(name, operation), signal);
  }

  async #traceState(session) {
    const current = this.#sessions.get(session);
    const page = current?.page();
    if (!page) return { url: null, title: null };
    const url = page.url();
    const snapshot = current.snapshots.get(page)?.lastSnapshot;
    const deadline = new AbortController();
    try {
      const title = await Promise.race([page.title(), delay(200, null, { signal: deadline.signal, ref: false })]);
      return { url, title, snapshot, page };
    } catch {
      return { url, title: null, snapshot, page };
    } finally {
      deadline.abort();
    }
  }

  #traceEvent(trace, action, input, startedAt, timestamp, before, after, result, error, steps) {
    // An abort reason is caller-controlled. Return it to the caller, never copy it into recovery traces.
    if (action === 'batch' && input.recovery === true && error !== undefined) {
      error = new Error('Recovery batch interrupted');
    }
    const snapshot = result?.snapshot ?? (action === 'snapshot' ? result : undefined);
    const previous = before.snapshot;
    const current = after.snapshot;
    const snapshotChanged = snapshot && before.page === after.page && previous && current?.key === previous.key
      ? previous.lines.length !== current.lines.length || previous.lines.some((line, i) => line !== current.lines[i]) : null;
    return {
      timestamp, durationMs: Math.round(performance.now() - startedAt), action, input,
      outcome: error?.outcome ?? result?.outcome,
      error: error === undefined ? result?.error ?? result?.outcome?.evidence?.reason
        : error instanceof Error ? error.message : String(error),
      snapshotError: result?.snapshotError,
      saw: trace.observation(action, input, result),
      changes: {
        urlBefore: before.url, urlAfter: after.url, navigated: before.url !== null && after.url !== null && before.url !== after.url,
        titleBefore: before.title, titleAfter: after.title, snapshotChanged, ...(steps && { steps }),
      },
    };
  }

  async #record(trace, session, action, input, operation, save, steps) {
    const startedAt = performance.now();
    const timestamp = new Date().toISOString();
    const safeInput = trace.input(action, input);
    const before = await this.#traceState(session);
    let result;
    let error;
    try {
      result = await operation();
    } catch (cause) {
      error = cause;
      throw cause;
    } finally {
      try {
        const after = await this.#traceState(session);
        save(this.#traceEvent(trace, action, safeInput, startedAt, timestamp, before, after, result, error, steps));
      } catch (traceError) {
        if (error === undefined) throw traceError;
      }
    }
    return result;
  }

  #runTraced(session, action, input, operation, signal, cooperative = false, toError = error => error, steps) {
    let pendingTrace;
    let entered = false;
    let recorded = false;
    const record = event => {
      if (recorded) return;
      recorded = true;
      pendingTrace.record(event);
    };
    const run = this.#run(session, queue => {
      entered = true;
      const perform = async () => {
        try {
          signal?.throwIfAborted();
          if (queue.closed) throw new Error('Session closed: ' + session);
          return await operation(queue);
        } catch (error) {
          throw toError(error);
        }
      };
      pendingTrace = this.#runTraces.get(session);
      return pendingTrace ? this.#record(pendingTrace, session, action, input, perform, record, steps) : perform();
    }, signal, cooperative);
    return run.catch(error => {
      const failure = toError(error);
      if (recorded || (entered && (!signal?.aborted || !pendingTrace))) throw failure;
      pendingTrace ??= this.#runTraces.get(session);
      if (!pendingTrace) throw failure;
      return this.#record(pendingTrace, session, action, input, () => { throw failure; }, record, steps);
    });
  }

  #withTracedPage(session, action, input, operation, signal) {
    return this.#runTraced(session, action, input, () => this.#onPage(session, operation), signal);
  }

  async #launchBrowser({ profile, ...options }) {
    if (this.#driver === 'direct') {
      // Snapshots read cross-site iframes through their own targets, which `chrome-headless-shell` creates only with this switch.
      return { browser: await launchDirectSession({ ...options, isolateSites: true, profile, [profileParent]: this.#profileDir }) };
    }
    if (profile !== undefined) throw new Error('Profile requires the direct CDP driver');
    const playwright = loadPeer('playwright');
    if (this.#profileDir && options.cdpUrl === undefined) {
      const { executablePath, engine } = await discoverBrowser(options);
      if (engine === 'chromium') {
        const { context, remove } = await launchTrackedChromium(playwright.chromium, executablePath, options, this.#profileDir);
        return { browser: context.browser(), context, remove };
      }
    }
    return { browser: await withBloodwright(playwright.chromium).launch(options) };
  }

  // Identifies launch options that would start the same browser.
  async #launchKey({ engine, executablePath, headless = true, lowMemory = true, timeout }) {
    const browser = await discoverBrowser({ engine, executablePath, headless });
    return JSON.stringify([browser.engine, browser.executablePath, headless, lowMemory, operationTimeout(timeout)]);
  }

  // Launches one browser ahead of the first matching `open`. A failure here is reported by that `open`.
  warm(options = {}) {
    if (this.#standby || options.cdpUrl !== undefined) return;
    const standby = { connected: true };
    standby.key = this.#launchKey(options);
    standby.launched = standby.key.then(async () => {
      const launched = await this.#launchBrowser(options);
      try {
        launched.browser.once('disconnected', () => { standby.connected = false; });
        launched.context ??= await launched.browser.newContext();
        // The first tab of a browser is the slow one, so `open` finds it ready.
        if (!launched.context.pages().length) await (await launched.context.newPage()).attach?.();
        return launched;
      } catch (error) {
        await disposeBrowser(launched);
        throw error;
      }
    });
    standby.launched.catch(() => {});
    this.#standby = standby;
  }

  async #takeStandby(options) {
    const standby = this.#standby;
    if (!standby) return;
    this.#standby = undefined;
    const matches = options.cdpUrl === undefined && options.profile === undefined
      && await Promise.all([standby.key, this.#launchKey(options)]).then(([a, b]) => a === b, () => false);
    const launched = await standby.launched.catch(() => {});
    if (!launched) return;
    if (matches && standby.connected) return launched;
    await disposeBrowser(launched);
  }

  async #launch(session, queue, previous, options, signal) {
    if (previous) {
      await this.#retire(session);
    }
    signal?.throwIfAborted();
    if (queue.closed) throw new Error('Session closed: ' + session);

    const { browser, context: trackedContext, remove } = await this.#takeStandby(options)
      ?? await this.#launchBrowser(options);
    let closing;
    const close = () => closing ??= (async () => {
      await browser.close();
      await remove?.();
    })();
    try {
      signal?.throwIfAborted();
      if (queue.closed) throw new Error('Session closed: ' + session);
      const context = trackedContext ?? await browser.newContext();
      signal?.throwIfAborted();
      if (queue.closed) throw new Error('Session closed: ' + session);
      const current = new BrowserSession(context, options, close);
      current.maxTabs = this.#maxTabs;
      current.viewport = previous?.viewport;
      current.colorScheme = previous?.colorScheme;
      this.#sessions.set(session, current);
      browser.once('disconnected', () => {
        this.#checkpoints?.invalidate(current.lifetime.signal);
        clearTimeout(current.idle);
        current.lifetime.abort();
        if (this.#sessions.get(session) === current) this.#sessions.delete(session);
        if (remove) this.#trackCleanup(close());
      });
      return current;
    } catch (error) {
      await close();
      throw error;
    }
  }

  async #open(session, queue, { url, engine, executablePath, cdpUrl, headless, lowMemory, capture, timeout,
    blockMedia, maxTabs, profile }, signal, tracking) {
    limit('maxTabs', maxTabs);
    let current = this.#sessions.get(session);
    if (profile !== undefined) {
      if (typeof profile !== 'string' || !profile) throw new TypeError('Profile must be a non-empty directory path');
      profile = resolve(profile);
      if (current && profile !== current.launchOptions.profile) {
        throw new Error('Cannot change profile on an open session; close it first');
      }
    }
    profile ??= current?.launchOptions.profile;
    if (profile !== undefined && cdpUrl !== undefined) throw new Error('Profile requires a locally launched browser; omit cdpUrl');
    const options = { engine, executablePath, cdpUrl, headless, lowMemory, timeout, profile };
    if (!current || selectionOptions.some(key => options[key] !== undefined && options[key] !== current.launchOptions[key])) {
      const opening = queue.opening = this.#launch(session, queue, current, options, signal);
      try {
        current = await opening;
      } finally {
        if (queue.opening === opening) queue.opening = undefined;
      }
    }
    signal?.throwIfAborted();
    const page = current.page() ?? current.activate(await current.context.newPage());
    const state = current.state(page);
    state.lastSnapshot = undefined;
    state.refs.clear();
    current.maxTabs = maxTabs ?? current.maxTabs;
    current.blockMedia = blockMedia ?? current.blockMedia;
    await current.trimTabs();
    await current.configureMedia(page);
    await current.configureEmulation(page);
    if (capture) {
      current.capturing = true;
      await current.devtools(page);
    }
    tracking.checkActive?.();
    if (this.#driver !== 'direct') tracking.onDispatch();
    await page.goto(url, { timeout, ...tracking });
    return { session, ...await current.info(page) };
  }

  async #snapshot(session, current, page, options, diff, baseline = current.state(page).lastSnapshot) {
    const state = current.state(page);
    const key = JSON.stringify(options);
    const oopifs = await page.oopifSessions?.();
    // A page that needed Chrome's tree is not tried again until it navigates.
    const tryPlain = !oopifs?.length && options.selector === undefined && !options.viewportOnly && state.notPlain !== page.url();
    let nodes = await snapshotNodes(await current.cdp(page), options, tryPlain
      ? () => { state.notPlain = page.url(); } : undefined);
    if (oopifs?.length) nodes = await stitchOopifNodes(page, nodes, oopifs, options.viewportOnly);
    const { text, lines, refs, truncated, totalNodes } = formatAriaTree(nodes, options);
    const delta = diff && baseline?.key === key ? diffSnapshots(baseline.lines, lines) : undefined;
    const isDiff = Boolean(delta && delta.text.length <= (options.maxChars ?? Infinity)
      && delta.added + delta.removed <= (options.maxNodes ?? Infinity));
    state.lastSnapshot = { key, lines };
    state.refs = refs;
    const { url, title } = await current.info(page);
    return {
      session, url, title, text: isDiff ? delta.text : text, isDiff,
      changed: delta?.changed ?? true, refsCount: refs.size, truncated, totalNodes,
    };
  }

  snapshot({ session = 'default', diff = false, signal, ...options } = {}) {
    return this.#withTracedPage(session, 'snapshot', { diff, ...options },
      (current, page) => this.#snapshot(session, current, page, snapshotOptions(options), diff), signal);
  }

  async #target(session, page, target, operation) {
    const ref = parseRef(target);
    if (!ref) return operation(page.locator(target), false);
    const entry = session.state(page).refs.get(ref);
    if (!entry) throw new Error('Unknown ref: ' + ref + '; take a snapshot first');
    if (page.withRef) return page.withRef(entry.backendDOMNodeId, operation, entry.sessionId);
    const cdp = await session.cdp(page);
    const slot = 'bloodwright:' + randomUUID();
    let handle;
    try {
      const { object } = await cdp.send('DOM.resolveNode', {
        backendNodeId: entry.backendDOMNodeId, objectGroup: slot,
      });
      await cdp.send('Runtime.callFunctionOn', {
        objectId: object.objectId,
        functionDeclaration: 'function (slot) { globalThis[slot] = this; }',
        arguments: [{ value: slot }],
      });
      handle = await page.evaluateHandle((key) => {
        const node = globalThis[key];
        delete globalThis[key];
        return node;
      }, slot);
      const element = handle.asElement();
      if (!element) throw new Error('Ref is no longer available: ' + ref);
      return await operation(element, true);
    } finally {
      await handle?.dispose().catch(() => {});
      await cdp.send('Runtime.releaseObjectGroup', { objectGroup: slot }).catch(() => {});
    }
  }

  #runAction(action, { session = 'default', signal, ...options } = {}) {
    const tracker = {};
    return this.#runTraced(session, action, options, queue => this.#action(session, queue, action, options, signal, tracker),
      signal, action === 'wait' && (typeof options.target === 'number' || /^\d+$/.test(options.target)),
      cause => actionError(action, options, cause, tracker));
  }

  #observation(session, mode, options) {
    if (!snapshotMode(mode)) return;
    const current = this.#sessions.get(session);
    const page = current?.page();
    return { mode, options: snapshotOptions(options), page, baseline: page && current.state(page).lastSnapshot };
  }

  async #observe(session, observation, signal) {
    try {
      const snapshot = await this.#onPage(session, async (current, page) => {
        await settle(await current.cdp(page), signal);
        const diff = observation.mode === 'diff' && observation.page === page && observation.baseline !== undefined;
        return this.#snapshot(session, current, page, observation.options, diff, observation.baseline);
      });
      return { snapshot };
    } catch (error) {
      signal?.throwIfAborted();
      return { snapshotError: error instanceof Error ? error.message : String(error) };
    }
  }

  async #action(session, queue, action, params, signal, tracker = {}) {
    tracker.urlBefore = this.#sessions.get(session)?.page()?.url();
    const tracking = {
      onDispatch: () => {
        signal?.throwIfAborted();
        if (tracker.recovery && queue.closed) throw new Error('Session closed');
        tracker.checkpointGuard?.();
        tracker.dispatched = true;
        tracker.markDispatched?.();
      },
      onRejected: () => { tracker.dispatched = false; },
    };
    if (tracker.recovery) tracking.checkActive = () => {
      signal?.throwIfAborted();
      if (queue.closed) throw new Error('Session closed');
      tracker.checkpointGuard?.();
    };
    try {
      validateAction(action, params);
      const observation = this.#observation(session, params.snapshot, params);
      const result = action === 'open' ? await this.#open(session, queue, params, signal, tracking)
        : await this.#onPage(session, (current, page) => this.#pageAction(session, current, page, action, params, signal, tracking));
      const url = this.#sessions.get(session)?.page()?.url();
      const outcome = successOutcome(action, params, tracker, url);
      const observed = observation && await this.#observe(session, observation, signal);
      return { ...(Array.isArray(result) ? { values: result } : result), outcome, ...observed };
    } catch (cause) {
      throw actionError(action, params, cause, tracker);
    }
  }

  async #pageAction(session, current, page, action, { target, timeout, value, text, key, force }, signal, tracking) {
    const options = { timeout, ...tracking };
    const dispatch = operation => {
      // Resolving a reference can yield to close() before the element method runs.
      tracking.checkActive?.();
      // Playwright does not expose its dispatch boundary; never assume an error after delegation is safe to retry.
      if (this.#driver !== 'direct') tracking.onDispatch();
      return operation();
    };
    const withTarget = (operation, readOnly = false) => this.#target(current, page, target,
      (...args) => readOnly ? operation(...args) : dispatch(() => operation(...args)));
    switch (action) {
      case 'click': return withTarget(element => element.click({ ...options, force }));
      case 'fill': return withTarget(element => element.fill(value, options));
      case 'type': return withTarget((element, isRef) => isRef ? element.type(text, options)
        : element.pressSequentially(text, options));
      case 'press': return target ? withTarget(element => element.press(key, options))
        : dispatch(() => page.keyboard.press(key, this.#driver === 'direct' ? tracking.onDispatch : undefined));
      case 'hover': return withTarget(element => element.hover(options));
      case 'select': return withTarget(element => element.selectOption(value, options));
      case 'wait': {
        if (typeof target === 'number' || /^\d+$/.test(target)) {
          const lifetime = current.lifetime.signal;
          return delay(operationTimeout(Number(target)), undefined, {
            signal: signal ? AbortSignal.any([signal, lifetime]) : lifetime,
          });
        }
        return withTarget((element, isRef) => isRef ? element.waitForElementState('visible', { timeout })
          : element.waitFor({ state: 'visible', timeout }), true);
      }
      default:
        await dispatch(() => page[navigationMethods[action]](options));
        return { session, ...await current.info(page) };
    }
  }

  open(options) { return this.#runAction('open', options); }
  click(options) { return this.#runAction('click', options); }
  fill(options) { return this.#runAction('fill', options); }
  type(options) { return this.#runAction('type', options); }
  press(options) { return this.#runAction('press', options); }
  hover(options) { return this.#runAction('hover', options); }
  select(options) { return this.#runAction('select', options); }
  back(options) { return this.#runAction('back', options); }
  forward(options) { return this.#runAction('forward', options); }
  reload(options) { return this.#runAction('reload', options); }
  wait(options) { return this.#runAction('wait', options); }

  async #checkpointBatch(session, { steps, snapshot, timeout, options }, signal) {
    const started = performance.now();
    const { checkpoint, resume } = options;
    if (options.recovery !== true || snapshot !== undefined
      || Object.keys(options).some(key => !['recovery', 'checkpoint', 'resume'].includes(key))) {
      throw new Error('invalid-checkpoint-options');
    }
    const { budgetMs, maxAttempts, ttlMs, verify } = checkpointOptions(checkpoint, steps);
    try { operationTimeout(timeout); }
    catch { throw new Error('invalid-checkpoint-options'); }
    for (const step of steps) {
      if (['open', 'back', 'forward', 'reload'].includes(step.action) || parseRef(step.target)) {
        throw new Error('invalid-checkpoint-options');
      }
      try { validateAction(step.action, step); }
      catch { throw new Error('invalid-checkpoint-options'); }
    }
    const current = this.#sessions.get(session);
    const page = current?.page();
    if (!page) throw invalidCheckpoint();
    if (this.#runTraces.has(session)) throw new Error('checkpoint-trace-active');
    const owner = current.lifetime.signal;
    const store = this.#checkpoints ??= new CheckpointStore(this.#checkpointMaxEntries);
    const resuming = Object.hasOwn(options, 'resume') && resume !== undefined;
    const state = resuming
      ? store.take(resume, record => record.owner === owner && record.page.deref() === page
        && record.plan.deref() === steps && record.settings.deref() === checkpoint && record.timeout === timeout)
      : newCheckpoint(owner, page, steps, checkpoint, started + budgetMs, timeout);
    const initialIndex = state.next;
    signal?.throwIfAborted();
    const deadline = resuming ? Math.min(state.deadline, state.expires) : state.deadline;
    const expired = new Error('checkpoint-deadline');
    const controller = new AbortController();
    const budgetSignal = AbortSignal.any(signal ? [signal, controller.signal] : [controller.signal]);
    const timer = setTimeout(() => controller.abort(expired), Math.max(1, Math.ceil(deadline - performance.now()))).unref();
    try {
      return await this.#run(session, async queue => {
        if (this.#runTraces.has(session)) throw new Error('checkpoint-trace-active');
        let moved = false;
        const navigation = frame => { if (frame === page.mainFrame()) moved = true; };
        const checkBudget = () => {
          signal?.throwIfAborted();
          if (performance.now() >= deadline) throw expired;
          budgetSignal.throwIfAborted();
        };
        const checkIdentity = () => {
          checkBudget();
          if (moved || page.isClosed() || queue.closed || owner.aborted || this.#sessions.get(session) !== current
            || current.page() !== page || current.checkpointRevision !== state.revision) throw invalidCheckpoint();
        };
        if (!resuming) {
          store.invalidate(owner);
          current.checkpointRevision = state.revision = {};
        }
        checkIdentity();
        state.attempts++;
        page.on('framenavigated', navigation);
        try {
          const cdp = await current.cdp(page);
          const readDocument = async () => {
            checkIdentity();
            let frame;
            try { ({ frameTree: { frame } } = await cdp.send('Page.getFrameTree')); }
            catch { throw invalidCheckpoint(); }
            checkIdentity();
            if (typeof frame.id !== 'string' || !frame.id || frame.id.length > 128
              || typeof frame.loaderId !== 'string' || !frame.loaderId || frame.loaderId.length > 128) {
              throw invalidCheckpoint();
            }
            const document = frame.id + '/' + frame.loaderId;
            if (state.document !== undefined && document !== state.document) throw invalidCheckpoint();
            state.document = document;
          };
          const preflight = async stepIndex => {
            await readDocument();
            if (resuming && stepIndex === initialIndex) {
              let verified;
              try { verified = await page.evaluate('(() => { const stepIndex = ' + stepIndex + '; return (' + verify + ') === true; })()'); }
              catch { throw invalidCheckpoint(); }
              if (verified !== true) throw invalidCheckpoint();
              await readDocument();
            }
          };
          await preflight(initialIndex);
          const result = await runRecoveryBatch({
            steps, signal: budgetSignal, queue, checkpoint: Object.assign(state, { preflight }),
            validate: () => checkIdentity(),
            dispatch: async step => {
              const tracker = { recovery: true, checkpointGuard: checkIdentity, markDispatched: () => { state.dispatched = true; } };
              try {
                checkIdentity();
                const remaining = Math.max(1, Math.floor(deadline - performance.now()));
                const limit = (step.timeout ?? timeout) || remaining;
                await this.#action(session, queue, step.action,
                  { ...step, timeout: Math.min(remaining, limit) }, budgetSignal, tracker);
              } finally {
                state.dispatched ||= Boolean(tracker.dispatched);
              }
            },
          });
          const resultLast = result.outcomes.at(-1);
          let last = resultLast?.outcome === 'completed' ? undefined : resultLast;
          if (last?.reason !== 'readiness-incomplete') return checkpointResult(state, last);
          if (state.attempts >= maxAttempts) {
            last = { ...last, reason: 'attempt-limit' };
            return checkpointResult(state, last);
          }
          checkIdentity();
          state.expires ??= Math.min(state.deadline, performance.now() + ttlMs);
          delete state.preflight;
          const handle = retainCheckpoint(store, state, page, signal);
          return checkpointResult(state, last, { status: 'paused', version: 1, workflowId: state.workflowId, handle });
        } finally {
          delete state.preflight;
          page.off('framenavigated', navigation);
        }
      }, budgetSignal, false, true);
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (error === expired || controller.signal.aborted) {
        return checkpointResult(state, state.entering
          ? { stepIndex: state.next, outcome: 'unknown', reason: 'reconciliation-required' }
          : { stepIndex: state.next, outcome: 'pre-dispatch', reason: 'deadline' });
      }
      if (error?.message === 'checkpoint-trace-active') throw new Error('checkpoint-trace-active');
      if (state.next > initialIndex) {
        return checkpointResult(state, { stepIndex: state.next, outcome: 'pre-dispatch', reason: 'checkpoint-invalidated' });
      }
      throw invalidCheckpoint();
    } finally {
      clearTimeout(timer);
    }
  }

  batch(session = 'default', { steps, snapshot, stopOnError = true, timeout, ...options } = {}, signal) {
    if (Object.hasOwn(options, 'checkpoint') || (Object.hasOwn(options, 'resume') && options.resume !== undefined)) {
      return this.#checkpointBatch(session, { steps, snapshot, timeout, options }, signal);
    }
    const progress = {};
    const changes = [];
    const recovery = options.recovery === true;
    const input = { steps, snapshot, stopOnError, timeout, ...options };
    return this.#runTraced(session, 'batch', input, async queue => {
      if (!Array.isArray(steps)) throw new Error('Batch steps must be an array');
      const trace = this.#runTraces.get(session);
      const urlBefore = progress.urlBefore = this.#sessions.get(session)?.page()?.url();
      if (recovery) {
        let observation;
        try {
          observation = this.#observation(session, snapshot, options);
        } catch {
          throw new Error('Invalid batch observation options');
        }
        const result = await runRecoveryBatch({
          steps, stopOnError, signal, queue,
          validate(action, step) {
            validateAction(action, { timeout, ...step });
            if (snapshotMode(step.snapshot)) snapshotOptions(step);
          },
          available: step => step.action === 'open' || Boolean(this.#sessions.get(session)?.page()),
          dispatch: async step => {
            const tracker = progress.step = { recovery: true };
            try {
              const value = await this.#action(session, queue, step.action, { timeout, ...step }, signal, tracker);
              // Keep page results, but omit raw target, URL and error evidence from recovery metadata.
              value.outcome = successOutcome(step.action, {}, { dispatched: tracker.dispatched });
              return value;
            } finally {
              progress.dispatched ||= tracker.dispatched;
            }
          },
          observe: observation && (() => this.#observe(session, observation, signal)),
        });
        const failure = result.outcomes.findLast(entry => entry.outcome !== 'completed');
        const dispatched = Boolean(progress.dispatched);
        const outcome = failure ? actionError('batch', {}, failure.reason, { dispatched }).outcome
          : successOutcome('batch', {}, { dispatched });
        if (failure) outcome.status = failure.outcome === 'unknown' ? 'uncertain' : 'failed';
        if (result.stepsCompleted || outcome.status === 'uncertain') outcome.retrySafe = false;
        return { ...result, outcome };
      }
      const observation = this.#observation(session, snapshot, options);
      const results = [];
      let stepsCompleted = 0;
      let firstError;
      for (const [stepIndex, step] of steps.entries()) {
        signal?.throwIfAborted();
        if (queue.closed) throw new Error('Session closed: ' + session);
        const action = typeof step?.action === 'string' ? step.action : '';
        const tracker = progress.step = {};
        try {
          const input = { timeout, ...step };
          const perform = () => this.#action(session, queue, action, input, signal, tracker);
          const result = await (trace ? this.#record(trace, session, action, input, perform,
            event => changes.push({ stepIndex, ...event })) : perform());
          results.push(result);
          stepsCompleted++;
          progress.dispatched ||= tracker.dispatched;
        } catch (cause) {
          signal?.throwIfAborted();
          if (queue.closed) throw new Error(cause.message, { cause });
          const error = actionError(action, step, cause, tracker);
          const failure = { stepIndex, action, error: error.message, outcome: error.outcome };
          progress.dispatched ||= tracker.dispatched;
          firstError ??= error.message;
          results.push(failure);
          if (stopOnError) {
            return { stepsCompleted, results, ...failure,
              outcome: actionError('batch', {}, error.message, progress).outcome };
          }
        }
      }
      const url = this.#sessions.get(session)?.page()?.url();
      const outcome = firstError === undefined ? successOutcome('batch', {}, progress, url)
        : actionError('batch', {}, firstError, progress).outcome;
      const result = { stepsCompleted, results, outcome };
      return observation ? { ...result, ...await this.#observe(session, observation, signal) } : result;
    }, signal, false, cause => {
      if (recovery && signal?.aborted) return signal.reason;
      const dispatched = progress.dispatched || progress.step?.dispatched;
      return actionError('batch', {}, cause, recovery ? { dispatched } : { ...progress, dispatched });
    }, changes);
  }

  text({ session = 'default', target = 'body', timeout, signal } = {}) {
    return this.#withTracedPage(session, 'text', { target, timeout }, (current, page) =>
      this.#target(current, page, target, async element => ({ text: await element.innerText({ timeout }) })), signal);
  }

  eval({ session = 'default', expression, signal }) {
    return this.#withTracedPage(session, 'eval', { expression },
      async (_, page) => ({ value: await page.evaluate(expression) }), signal);
  }

  screenshot({ session = 'default', path, fullPage = false, timeout, signal } = {}) {
    return this.#withTracedPage(session, 'screenshot', { path, fullPage, timeout }, async (_, page) => {
      const png = await page.screenshot({ path, fullPage, timeout, type: 'png' });
      return path === undefined ? { base64: png.toString('base64') } : { path };
    }, signal);
  }

  resize({ session = 'default', width, height, signal }) {
    return this.#withTracedPage(session, 'resize', { width, height }, async (current, page) => {
      for (const [name, value] of Object.entries({ width, height })) limit(name, value ?? NaN, 1, maxViewportSide);
      const viewport = { width, height };
      await page.setViewportSize(viewport);
      current.viewport = current.state(page).viewport = viewport;
      await current.configureEmulationInOtherTabs(page);
      return { session, ...await current.info(page) };
    }, signal);
  }

  emulateMedia({ session = 'default', colorScheme, signal } = {}) {
    return this.#withTracedPage(session, 'emulateMedia', { colorScheme }, async (current, page) => {
      if (!colorSchemes.includes(colorScheme)) throw new Error('colorScheme must be ' + colorSchemes.join(' or '));
      await page.emulateMedia({ colorScheme });
      current.colorScheme = current.state(page).colorScheme = colorScheme;
      await current.configureEmulationInOtherTabs(page);
      return { session, ...await current.info(page) };
    }, signal);
  }

  tabs({ session = 'default', signal } = {}) {
    return this.#runTraced(session, 'tabs', {}, async () => {
      const current = this.#get(session);
      const active = current.page();
      const tabs = await Promise.all(current.context.pages().map(async (page, index) => ({
        ...await pageInfo(page, index), active: page === active,
      })));
      return { session, tabs };
    }, signal);
  }

  newTab({ session = 'default', url, timeout, signal } = {}) {
    return this.#runTraced(session, 'newTab', { url, timeout }, async () => {
      const current = this.#get(session);
      const page = await current.context.newPage();
      try {
        await current.configureMedia(page);
        await current.configureEmulation(page);
        if (current.capturing) await current.devtools(page);
        if (url !== undefined) await page.goto(url, { timeout });
      } catch (error) {
        await page.close().catch(() => {});
        throw error;
      }
      current.activate(page);
      await current.trimTabs();
      return { session, ...await current.info(page) };
    }, signal);
  }

  switchTab({ session = 'default', index, signal }) {
    return this.#runTraced(session, 'switchTab', { index }, async () => {
      const current = this.#get(session);
      const page = current.context.pages()[index];
      if (!page) throw new Error('No tab at index: ' + index);
      await page.bringToFront();
      current.activate(page);
      await current.configureMedia(page);
      await current.configureEmulation(page);
      return { session, ...await current.info(page) };
    }, signal);
  }

  closeTab({ session = 'default', index, signal } = {}) {
    return this.#runTraced(session, 'closeTab', { index }, async () => {
      const current = this.#get(session);
      const pages = current.context.pages();
      const tabIndex = index ?? pages.indexOf(current.page());
      const page = pages[tabIndex];
      if (!page) throw new Error('No tab at index: ' + tabIndex);
      await page.close();
      return { session, tabIndex };
    }, signal);
  }

  #devtools(name, operation, signal) {
    return this.#withPage(name, async (current, page) => operation(await current.devtools(page), current, page), signal);
  }

  #captured(name, method, clear, signal) {
    return this.#devtools(name, async (tools, current) => {
      current.capturing = true;
      return { session: name, ...await tools[method]({ clear }) };
    }, signal);
  }

  console({ session = 'default', clear, signal } = {}) {
    return this.#captured(session, 'console', clear, signal);
  }

  network({ session = 'default', clear, signal } = {}) {
    return this.#captured(session, 'network', clear, signal);
  }

  cookies({ session = 'default', all, clear, signal } = {}) {
    return this.#devtools(session, async (tools) => {
      const cookies = clear ? await tools.clearCookies({ all }) : await tools.cookies({ all });
      return { session, cookies };
    }, signal);
  }

  perf({ session = 'default', signal } = {}) {
    return this.#devtools(session, async tools => ({ session, ...await tools.lcp() }), signal);
  }

  a11y({ session = 'default', signal } = {}) {
    return this.#devtools(session, async tools => ({ session, ...await tools.a11y() }), signal);
  }

  memory({ session = 'default', signal } = {}) {
    return this.#devtools(session, async tools => ({ session, ...await tools.memory() }), signal);
  }

  heapSnapshot({ session = 'default', path, signal }) {
    return this.#devtools(session, tools => tools.heapSnapshot(path), signal);
  }

  traceStart({ session = 'default', signal } = {}) {
    return this.#devtools(session, tools => tools.startTrace(), signal);
  }

  traceStop({ session = 'default', path, signal }) {
    return this.#devtools(session, tools => tools.stopTrace(path), signal);
  }

  runTraceStart({ session = 'default', path, redact = true, includeInputValues = false, signal }) {
    return this.#run(session, () => {
      if (typeof path !== 'string' || !path) throw new TypeError('Run trace path must be a non-empty file path');
      if (typeof redact !== 'boolean' || typeof includeInputValues !== 'boolean') {
        throw new TypeError('Run trace redaction options must be booleans');
      }
      if (this.#runTraces.has(session)) throw new Error('Run trace already active: ' + session);
      if ([...this.#runTraces.values()].some(trace => trace.path === resolve(path))) {
        throw new Error('Run trace path is already in use');
      }
      const trace = new RunTraceRecorder({ session, path, redact, includeInputValues });
      this.#runTraces.set(session, trace);
      return { session, path: trace.path };
    }, signal);
  }

  #stopRunTrace(session, trace) {
    const result = trace.stop();
    this.#runTraces.delete(session);
    return { session, ...result };
  }

  runTraceStop({ session = 'default', signal } = {}) {
    return this.#run(session, () => {
      const trace = this.#runTraces.get(session);
      if (!trace) throw new Error('No active run trace: ' + session);
      return this.#stopRunTrace(session, trace);
    }, signal);
  }

  listSessions() {
    return [...this.#sessions.keys()];
  }

  status({ session = 'default', signal } = {}) {
    return this.#run(session, async () => {
      const current = this.#sessions.get(session);
      const page = current?.page();
      return {
        session, open: Boolean(current), tabs: current?.context.pages().length ?? 0,
        ...(page ? await current.info(page) : { url: null, title: null, tabIndex: null }),
      };
    }, signal);
  }

  async close({ session = 'default', signal } = {}) {
    const trace = this.#runTraces.get(session);
    if (!trace) return this.#close(session, signal);
    try {
      return await this.#record(trace, session, 'close', {}, () => this.#close(session, signal), event => trace.record(event));
    } finally {
      if (!signal?.aborted && this.#runTraces.get(session) === trace) this.#stopRunTrace(session, trace);
    }
  }

  async #close(session, signal) {
    signal?.throwIfAborted();
    const queue = this.#operations.get(session);
    if (queue) {
      queue.closed = true;
      this.#operations.delete(session);
    }
    const closing = this.#retire(session);
    if (closing) {
      this.#trackCleanup(closing);
      await closing;
    }
    await queue?.opening?.catch(() => {});
    if (this.#runTraces.has(session)) await queue?.pending;
    return { session, closed: Boolean(closing) };
  }

  async closeAll() {
    const names = new Set([...this.#sessions.keys(), ...this.#operations.keys(), ...this.#runTraces.keys()]);
    const standby = this.#standby;
    this.#standby = undefined;
    if (standby) this.#trackCleanup(standby.launched.then(disposeBrowser, () => {}));
    const results = await Promise.allSettled([...names].map(session => this.close({ session })));
    results.push(...await Promise.allSettled(this.#cleanups));
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }
}
