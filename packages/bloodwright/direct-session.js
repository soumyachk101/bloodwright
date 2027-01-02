import { EventEmitter } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { launchDirect } from './direct.js';
import { operationTimeout, timeoutSignal } from './launcher.js';

const typingBatch = 64;
const rejectedNavigation = /^net::ERR_(?:NAME_NOT_RESOLVED|CONNECTION_REFUSED|ADDRESS_UNREACHABLE|INTERNET_DISCONNECTED|INVALID_URL|BLOCKED_BY_CLIENT|(?:CERT|SSL)_[A-Z0-9_]+)$/;
const lifecycleEvents = new Map([
  ['domcontentloaded', 'DOMContentLoaded'],
  ['load', 'load'],
  ['networkidle', 'networkIdle'],
]);

export function navigationWaitUntil(waitUntil = 'load') {
  if (waitUntil !== 'commit' && !lifecycleEvents.has(waitUntil)) {
    throw new Error('waitUntil: expected one of (load|domcontentloaded|networkidle|commit)');
  }
  return waitUntil;
}

function deadline(timeout) {
  const milliseconds = operationTimeout(timeout);
  return milliseconds ? performance.now() + milliseconds : Infinity;
}

function evaluated({ result, exceptionDetails }) {
  if (exceptionDetails) {
    throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  }
  const special = result.unserializableValue;
  if (special?.endsWith('n')) return BigInt(special.slice(0, -1));
  if (special !== undefined) return Number(special);
  return result.value;
}

// Runs in the page. Matches the smallest elements whose text contains the query, like Playwright's `text=`.
function findByText(query) {
  const normalize = text => text.replace(/\s+/g, ' ').trim();
  const quoted = /^(["'])(.*)\1$/s.exec(query);
  const pattern = /^\/(.*)\/([a-z]*)$/s.exec(query);
  const wanted = normalize(quoted ? quoted[2] : query).toLowerCase();
  const regex = pattern && new RegExp(pattern[1], pattern[2].replace(/[gy]/g, ''));
  const test = text => regex ? regex.test(text)
    : quoted ? normalize(text) === normalize(quoted[2]) : normalize(text).toLowerCase().includes(wanted);
  const found = [];
  const visit = node => {
    if (node.nodeType === 3) return { text: node.nodeValue, matched: false };
    if (node.nodeType === 1 && ['head', 'script', 'style', 'noscript', 'template'].includes(node.localName)) {
      return { text: '', matched: false };
    }
    let text = '';
    let matched = false;
    for (const child of [...node.childNodes, ...(node.shadowRoot ? [node.shadowRoot] : [])]) {
      if (child.nodeType === 8) continue;
      const result = visit(child);
      text += result.text;
      matched ||= result.matched;
    }
    if (node.nodeType !== 1) return { text, matched };
    if (node.localName === 'input' && (node.type === 'button' || node.type === 'submit')) text = node.value;
    if (!matched && test(text)) {
      found.push(node);
      matched = true;
    }
    return { text, matched };
  };
  visit(document.documentElement);
  if (found.length > 1) throw new Error('Text selector matched multiple elements');
  return found[0];
}

function selectorExpression(selector) {
  if (selector.startsWith('text=')) return `(${findByText})(${JSON.stringify(selector.slice(5))})`;
  return `(() => {
    const matches = document.querySelectorAll(${JSON.stringify(selector)});
    if (matches.length > 1) throw new Error('CSS selector matched multiple elements');
    return matches[0];
  })()`;
}

class DirectContext {
  #pages = new Map();

  constructor(client, id) {
    this.client = client;
    this.id = id;
  }

  matches(targetInfo) {
    return targetInfo.type === 'page' && targetInfo.browserContextId === this.discoveryId;
  }

  add(targetId) {
    if (!this.#pages.has(targetId)) this.#pages.set(targetId, new DirectPage(this.client, targetId));
    return this.#pages.get(targetId);
  }

  remove(targetId) {
    this.#pages.get(targetId)?.dispose();
    this.#pages.delete(targetId);
  }

  pages() {
    return [...this.#pages.values()].filter(page => !page.isClosed());
  }

  async newPage() {
    const { targetId } = await this.client.send('Target.createTarget', {
      url: 'about:blank', browserContextId: this.id,
    });
    return this.add(targetId);
  }

  newCDPSession(page) {
    return page;
  }
}

export async function launchDirectSession(options) {
  const client = await launchDirect(options);
  const browser = new EventEmitter();
  let context;
  client.once('disconnect', () => {
    for (const page of context?.pages() ?? []) page.dispose();
    browser.emit('disconnected');
  });
  client.on('event', ({ method, params }) => {
    if (method === 'Target.targetCreated' && context?.matches(params.targetInfo)) context.add(params.targetInfo.targetId);
    if (method === 'Target.targetDestroyed') context?.remove(params.targetId);
  });
  browser.newContext = async () => {
    const { browserContextId } = options.profile ? {}
      : await client.send('Target.createBrowserContext', { disposeOnDetach: true });
    context = new DirectContext(client, browserContextId);
    context.discoveryId = browserContextId;
    if (options.profile) {
      const page = await context.newPage();
      const { targetInfo } = await client.send('Target.getTargetInfo', { targetId: page.targetId });
      context.discoveryId = targetInfo.browserContextId;
    }
    await client.send('Target.setDiscoverTargets', { discover: true });
    return context;
  };
  browser.close = () => client.close();
  return browser;
}

// The US keyboard by physical key: key code, key, key with Shift, location, key code with Shift.
const physicalKeys = {
  ...Object.fromEntries([...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map(letter => ['Key' + letter, [letter.charCodeAt(0), letter.toLowerCase(), letter]])),
  ...Object.fromEntries([...')!@#$%^&*('].map((shifted, digit) => ['Digit' + digit, [48 + digit, String(digit), shifted]])),
  Backquote: [192, '`', '~'], Minus: [189, '-', '_'], Equal: [187, '=', '+'], Backslash: [220, '\\', '|'],
  BracketLeft: [219, '[', '{'], BracketRight: [221, ']', '}'], Semicolon: [186, ';', ':'], Quote: [222, "'", '"'],
  Comma: [188, ',', '<'], Period: [190, '.', '>'], Slash: [191, '/', '?'],
  ShiftLeft: [16, 'Shift', , 1], ShiftRight: [16, 'Shift', , 2], ControlLeft: [17, 'Control', , 1], ControlRight: [17, 'Control', , 2],
  AltLeft: [18, 'Alt', , 1], AltRight: [18, 'Alt', , 2], MetaLeft: [91, 'Meta', , 1], MetaRight: [92, 'Meta', , 2],
  CapsLock: [20, 'CapsLock'], ContextMenu: [93, 'ContextMenu'], PrintScreen: [44, 'PrintScreen'], ScrollLock: [145, 'ScrollLock'],
  Pause: [19, 'Pause'], NumLock: [144, 'NumLock'],
  AudioVolumeMute: [173, 'AudioVolumeMute'], AudioVolumeDown: [174, 'AudioVolumeDown'], AudioVolumeUp: [175, 'AudioVolumeUp'],
  MediaTrackNext: [176, 'MediaTrackNext'], MediaTrackPrevious: [177, 'MediaTrackPrevious'], MediaPlayPause: [179, 'MediaPlayPause'],
  NumpadDivide: [111, '/', , 3], NumpadMultiply: [106, '*', , 3], NumpadSubtract: [109, '-', , 3], NumpadAdd: [107, '+', , 3],
  NumpadEnter: [13, 'Enter', , 3], NumpadDecimal: [46, 'Delete', '.', 3, 110],
  ...Object.fromEntries([[45, 'Insert'], [35, 'End'], [40, 'ArrowDown'], [34, 'PageDown'], [37, 'ArrowLeft'], [12, 'Clear'], [39, 'ArrowRight'],
    [36, 'Home'], [38, 'ArrowUp'], [33, 'PageUp']].map(([code, key], digit) => ['Numpad' + digit, [code, key, String(digit), 3, 96 + digit]])),
};

function physicalKeyEvents(code, mask) {
  const [keyCode, plain, shifted, location = 0, shiftedKeyCode = keyCode] = physicalKeys[code];
  const shift = mask & 8 && shifted;
  const key = shift ? shifted : plain;
  const text = mask & 7 ? undefined : key === 'Enter' ? '\r' : key.length === 1 ? key : undefined;
  const params = { key, code, modifiers: mask, windowsVirtualKeyCode: shift ? shiftedKeyCode : keyCode, location, isKeypad: location === 3 };
  return [{ ...params, type: text ? 'keyDown' : 'rawKeyDown', text }, { ...params, type: 'keyUp' }];
}

const platformModifier = process.platform === 'darwin' ? 'Meta' : 'Control';
const modifierBits = { Alt: 1, Control: 2, Meta: 4, Shift: 8, ControlOrMeta: platformModifier === 'Meta' ? 4 : 2 };

export function modifierMask(modifiers) {
  let mask = 0;
  for (const modifier of modifiers) {
    if (!Object.hasOwn(modifierBits, modifier)) throw new Error('Unknown key modifier: ' + modifier);
    mask |= modifierBits[modifier];
  }
  return mask;
}

export class DirectPage extends EventEmitter {
  #session;
  #sessionIdValue;
  #held;
  #initialEmpty = false;
  #childSessions = new Map();
  #workerSessions = new Set();
  #colorScheme;
  #frame = this.createMainFrame();
  #frameId;
  #url = 'about:blank';
  #visitedOrigins = new Set();
  #sawSubframe = false;
  #sawNonHttpOrigin = false;
  #lifetime = new AbortController();
  #pressedKeys = new Set();
  #modifiers = 0;

  constructor(client, targetId) {
    super();
    this.client = client;
    this.targetId = targetId;
    this.keyboard = {
      press: (key, onDispatch) => this.press(key, undefined, onDispatch),
      down: key => this.#changeKey(key, true),
      up: key => this.#changeKey(key, false),
    };
  }

  mainFrameNavigated(frame) { this.emit('framenavigated', frame); }

  handlesDialogs() { return this.listenerCount('dialog') > 0; }

  /** The child targets to attach to. */
  targetFilter() { return [{ type: 'iframe' }]; }

  /** Called for a worker, which is paused before its script runs. */
  workerAttached() {}
  workerDetached() {}

  /** Emulation that a frame in another process needs before it runs. */
  frameCommands() { return []; }

  async #autoAttach(sessionId) {
    try {
      await this.client.send('Target.setAutoAttach', {
        autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: this.targetFilter(),
      }, sessionId);
    } catch (error) {
      if (error.code !== -32601) throw error;
    }
  }

  #attachWorker({ sessionId, targetInfo }) {
    this.#workerSessions.add(sessionId);
    this.workerAttached(sessionId, targetInfo);
  }

  #detachWorker(sessionId) {
    if (this.#workerSessions.delete(sessionId)) this.workerDetached(sessionId);
  }

  #detachChild(sessionId) {
    if (!this.#childSessions.delete(sessionId)) return;
    this.frameDetached(sessionId);
    for (const [id, child] of this.#childSessions) {
      if (child.parentSessionId === sessionId) this.#detachChild(id);
    }
  }

  /** Called for a frame in another process. Subclasses can prepare its session. */
  async frameAttached() {}
  frameDetached() {}

  #bindEvents(sessionId) {
    const onEvent = message => {
      const parentSessionId = message.sessionId;
      const { method, params } = message;
      if (!parentSessionId && method === 'Target.detachedFromTarget' && params.sessionId === sessionId) return this.dispose();
      if (this.#workerSessions.has(parentSessionId)) {
        if (method === 'Target.attachedToTarget') this.#attachWorker(params);
        else if (method === 'Target.detachedFromTarget') this.#detachWorker(params.sessionId);
        else this.emit('workerprotocol', method, params, parentSessionId);
        return;
      }
      if (parentSessionId !== sessionId && !this.#childSessions.has(parentSessionId)) return;
      if (method === 'Target.attachedToTarget' && params.targetInfo.type === 'worker') this.#attachWorker(params);
      if (method === 'Target.attachedToTarget' && params.targetInfo.type === 'service_worker') {
        void this.client.send('Target.detachFromTarget', { sessionId: params.sessionId }, parentSessionId).catch(() => {});
      }
      if (method === 'Target.attachedToTarget' && params.targetInfo.type === 'iframe') {
        const { sessionId: childId, targetInfo: { targetId, url } } = params;
        this.#sawSubframe = true;
        const commands = this.frameCommands();
        const child = { sessionId: childId, targetId, frameId: targetId, url, parentSessionId };
        this.#childSessions.set(childId, child);
        // frameAttached() enables the runtime, which a command can need.
        child.ready = Promise.allSettled([
          this.#autoAttach(childId),
          this.frameAttached(childId, targetId),
          ...(this.#colorScheme === undefined ? [] : [this.#setColorScheme(childId, this.#colorScheme)]),
          ...commands.map(([method, params]) => this.client.send(method, params, childId)),
          // The frame waits, so that its first script already sees the emulation.
          ...(params.waitingForDebugger ? [this.client.send('Runtime.runIfWaitingForDebugger', {}, childId)] : []),
        ]);
      }
      if (method === 'Target.detachedFromTarget') {
        this.#detachWorker(params.sessionId);
        this.#detachChild(params.sessionId);
      }
      if (parentSessionId !== sessionId) {
        this.emit('frameprotocol', method, params, parentSessionId);
        return;
      }
      if (method === 'Page.javascriptDialogOpening' && !this.handlesDialogs()) {
        void this.client.send('Page.handleJavaScriptDialog', { accept: false }, sessionId).catch(() => {});
      }
      if (method === 'Page.frameNavigated') {
        const frameUrl = params.frame?.url;
        if (typeof frameUrl === 'string' && frameUrl !== '' && frameUrl !== 'about:blank') {
          const m = /^(https?:\/\/[^/?#]+)/i.exec(frameUrl);
          if (m) this.#visitedOrigins.add(new URL(frameUrl).origin);
          else this.#sawNonHttpOrigin = true;
        }
        if (params.frame.parentId) {
          this.#sawSubframe = true;
        } else {
          this.#frameId = params.frame.id;
          this.#url = params.frame.url + (params.frame.urlFragment ?? '');
          this.mainFrameNavigated(this.#frame);
        }
      }
      if (method === 'Page.navigatedWithinDocument' && params.frameId === this.#frameId) {
        this.#url = params.url;
        this.mainFrameNavigated(this.#frame);
      }
      this.emit('protocol', method, params);
    };
    this.client.on('event', onEvent);
    this.#lifetime.signal.addEventListener('abort', () => this.client.off('event', onEvent), { once: true });
  }

  #clientSendBatch(commands, options) {
    if (typeof this.client.sendBatch === 'function') return this.client.sendBatch(commands, options);
    const promises = commands.map(([method, params, sessionId]) => this.client.send(method, params, sessionId));
    return options?.settled ? Promise.allSettled(promises) : Promise.all(promises);
  }

  /** Subclasses can supply a session the browser already attached, which may be paused before its first script. */
  async openSession() {
    const { sessionId } = await this.client.send('Target.attachToTarget', { targetId: this.targetId, flatten: true });
    return sessionId;
  }

  async #attach(commands) {
    const sessionId = await this.openSession();
    if (this.isClosed()) throw new Error('Tab is closed');
    this.#sessionIdValue = sessionId;
    this.#frameId ??= this.targetId;
    this.#bindEvents(sessionId);
    const batch = [
      ['Page.enable', {}, sessionId],
      ['Page.setLifecycleEventsEnabled', { enabled: true }, sessionId],
      ['Page.getFrameTree', {}, sessionId],
      ['Target.setAutoAttach', {
        autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: this.targetFilter(),
      }, sessionId],
      ...commands.map(([method, params]) => [method, params, sessionId]),
    ];
    const held = this.#held;
    const url = this.#url;
    const ready = this.#clientSendBatch(batch, { settled: true }).then(results => {
      const { frame } = this.#checkAttached(batch, results);
      this.#frameId = frame.id;
      this.#initialEmpty = frame.url === '' || frame.url === ':';
      // A popup can navigate before all replies are in.
      if (this.#url === url) this.#url = frame.url + (frame.urlFragment ?? '');
    });
    if (held) this.#hold(ready);
    else await ready;
    return sessionId;
  }

  #firstNavigation() {
    return new Promise(resolve => {
      const done = () => {
        this.off('protocol', onProtocol);
        this.closedSignal.removeEventListener('abort', done);
        resolve();
      };
      const onProtocol = (method, params) => {
        // `chrome-headless-shell` keeps a popup open when its first navigation turns into a download.
        if ((method === 'Page.frameNavigated' && !params.frame.parentId)
          || (method === 'Network.loadingFailed' && params.type === 'Document' && params.canceled)) done();
      };
      this.on('protocol', onProtocol);
      this.closedSignal.addEventListener('abort', done);
    });
  }

  #checkAttached(batch, results) {
    for (let i = 0; i < results.length; i++) {
      const outcome = results[i];
      if (outcome.status === 'rejected') {
        if (i === 3 && outcome.reason?.code === -32601) continue;
        // Pages that share a renderer share the locale, and Chrome refuses to set it twice.
        if (batch[i][0] === 'Emulation.setLocaleOverride' && /already in effect/.test(outcome.reason?.message)) continue;
        throw outcome.reason;
      }
    }
    return results[2].value.frameTree;
  }

  #hold(reply) {
    this.#held.push(reply);
    void reply.catch(() => {});
  }

  /**
   * Sets up a popup that is paused before its first script, and resolves once it has left its initial empty document, as
   * Playwright does. Chrome can keep the replies of a paused page until it runs, so `send()` does not wait for them until
   * `setup` has sent its commands and the popup runs. Any failure rejects here.
   */
  async setUpPopup(setup) {
    const navigated = this.#firstNavigation();
    const closed = new Promise(resolve => {
      if (this.isClosed()) resolve();
      else this.closedSignal.addEventListener('abort', resolve, { once: true });
    });
    this.#url = '';
    // A Playwright server lets its popups run itself, once its own init scripts are in.
    const running = this.client.server ? setup() : this.#setUpHeld(setup);
    // A popup can close at once, for example when it starts a download. Chrome then drops replies, and Playwright still reports it.
    try { await Promise.race([running.then(() => this.#initialEmpty ? navigated : undefined), closed]); }
    catch (error) { if (!this.isClosed()) throw error; }
  }

  async #setUpHeld(setup) {
    this.#held = [];
    const done = setup();
    void done.catch(() => {});
    // By now `setup` has sent all it can without a reply.
    await new Promise(resolve => setImmediate(resolve));
    const held = this.#held;
    this.#held = undefined;
    await Promise.all([this.client.send('Runtime.runIfWaitingForDebugger', {}, this.#sessionIdValue), done, ...held]);
  }

  attachExisting(sessionId, frameId, url = 'about:blank') {
    this.#sessionIdValue = sessionId;
    this.#frameId = frameId;
    this.#url = url;
    this.#bindEvents(sessionId);
    this.#session = Promise.resolve(sessionId);
  }

  sessionInfo() {
    return {
      sessionId: this.#sessionIdValue,
      frameId: this.#frameId,
      origins: [...this.#visitedOrigins],
      sawSubframe: this.#sawSubframe,
      sawNonHttpOrigin: this.#sawNonHttpOrigin,
    };
  }

  async attach(commands = []) {
    if (this.isClosed()) throw new Error('Tab is closed');
    return this.#session ??= this.#attach(commands);
  }

  async send(method, params, onDispatch) {
    const sessionId = await this.attach();
    const reply = this.client.send(method, params, sessionId, onDispatch);
    // The caller needs the identifier in this reply.
    if (!this.#held || method === 'Page.addScriptToEvaluateOnNewDocument') return reply;
    this.#hold(reply);
    return {};
  }

  async overrideTimezone(timezoneId) {
    const sessionId = await this.attach();
    const reply = this.client.send('Emulation.setTimezoneOverride', { timezoneId }, sessionId).catch(error => {
      if (error.message.includes('Invalid timezone')) throw new Error('Invalid timezone ID: ' + timezoneId, { cause: error });
      if (!error.message.includes('Timezone override is already in effect')) throw error;
    });
    if (this.#held) this.#hold(reply);
    else await reply;
  }

  async sendBatch(commands) {
    const sessionId = await this.attach();
    return this.#clientSendBatch(commands.map(([method, params = {}]) => [method, params, sessionId]));
  }

  async oopifSessions() {
    const mainSessionId = await this.attach();
    const seen = new Set();
    for (;;) {
      const pending = [...this.#childSessions.values()].filter(child => !seen.has(child));
      if (!pending.length) break;
      for (const child of pending) seen.add(child);
      await Promise.all(pending.map(child => child.ready));
    }
    return [...this.#childSessions.values()].map(({ ready, parentSessionId, ...child }) => ({
      ...child, parentSessionId: parentSessionId === mainSessionId ? undefined : parentSessionId,
    }));
  }

  async sendTo(sessionId, method, params, onDispatch) {
    if (sessionId === undefined) return this.send(method, params, onDispatch);
    if (!this.#childSessions.has(sessionId) && !this.#workerSessions.has(sessionId)) throw new Error('Ref frame is no longer attached; take a snapshot first');
    return this.client.send(method, params, sessionId, onDispatch);
  }

  createMainFrame() { return { url: () => this.url() }; }
  mainFrame() { return this.#frame; }
  isClosed() { return this.#lifetime.signal.aborted; }
  get closedSignal() { return this.#lifetime.signal; }
  dispose() {
    this.#childSessions.clear();
    this.#lifetime.abort(new Error('Tab is closed'));
  }
  url() { return this.#url; }

  async close() {
    await this.client.send('Target.closeTarget', { targetId: this.targetId });
    this.dispose();
  }

  bringToFront() { return this.send('Page.bringToFront'); }

  async evaluate(expression) {
    const run = source => this.send('Runtime.evaluate', { expression: source, awaitPromise: true });
    // A bare `function () {}` only parses as an expression in parentheses. It is one
    // whole function, not a script starting with one, if the result has the same text.
    const source = expression.trim().replace(/[\s;]+$/, '');
    let response;
    if (/^(async\s+)?function\b/.test(source)) {
      response = await this.send('Runtime.evaluate', { expression: `(${source}\n)`, throwOnSideEffect: true });
      if (response.result.description !== source) {
        if (response.result.objectId) await this.release(response.result.objectId);
        response = undefined;
      }
    }
    response ??= await run(expression);
    evaluated(response);
    if (response.result.type === 'function') {
      const { objectId } = response.result;
      try {
        response = await this.send('Runtime.callFunctionOn', {
          objectId, awaitPromise: true, functionDeclaration: 'function () { return this(); }',
        });
      } finally {
        await this.release(objectId);
      }
    }
    const value = evaluated(response);
    const objectId = response.result.objectId;
    if (!objectId) return value;
    try {
      const json = evaluated(await this.send('Runtime.callFunctionOn', {
        objectId, returnByValue: true,
        functionDeclaration: function () {
          const ancestors = [];
          return JSON.stringify(this, function (_, item) {
            if (typeof item === 'bigint') return item.toString();
            if (!item || typeof item !== 'object') return item;
            while (ancestors.length && ancestors.at(-1) !== this) ancestors.pop();
            if (ancestors.includes(item)) return '[Circular]';
            ancestors.push(item);
            return item;
          });
        }.toString(),
      }));
      return json === undefined ? undefined : JSON.parse(json);
    } finally {
      await this.release(objectId);
    }
  }

  title() { return this.evaluate('document.title'); }

  /** Resolves to the loader ID of the new document, undefined within the same document, or null when there is nowhere to go. */
  async #navigate(action, timeout, waitUntil = 'load') {
    waitUntil = navigationWaitUntil(waitUntil);
    const lifecycleEvent = lifecycleEvents.get(waitUntil);
    const milliseconds = operationTimeout(timeout);
    await this.attach();
    const signal = milliseconds
      ? AbortSignal.any([this.#lifetime.signal, timeoutSignal(milliseconds)])
      : this.#lifetime.signal;
    let matches = () => false;
    const commits = [];
    const events = [];
    const { promise, resolve, reject } = Promise.withResolvers();
    void promise.catch(() => {});
    const cancelled = Promise.withResolvers();
    void cancelled.promise.catch(() => {});
    const onProtocol = (method, params) => {
      if ((params?.frameId ?? params?.frame?.id) !== this.#frameId) return;
      if (method === 'Page.frameNavigated') commits.push(params.frame.loaderId);
      if (method !== 'Page.navigatedWithinDocument'
          && !(method === 'Page.lifecycleEvent' && params.name === lifecycleEvent)
          && !(method === 'Page.frameNavigated'
            && (waitUntil === 'commit' || params.type === 'BackForwardCacheRestore'))) return;
      if (matches(method, params)) resolve(method);
      else events.push([method, params]);
    };
    // What came before the command belongs to an earlier navigation.
    const forget = () => { commits.length = events.length = 0; };
    const onAbort = () => {
      const reason = this.isClosed() ? signal.reason
        : Object.assign(new Error('Timeout ' + milliseconds + 'ms exceeded'), { name: 'TimeoutError' });
      reject(reason);
      cancelled.reject(reason);
    };
    this.on('protocol', onProtocol);
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      signal.throwIfAborted();
      const navigation = await Promise.race([action(signal, forget), cancelled.promise]);
      if (navigation?.errorText) throw new Error(navigation.errorText);
      if (navigation?.isDownload) throw new Error('Navigation started a download');
      if (!navigation) return null;
      const { loaderId, sameDocument } = navigation;
      // The page that is replaced can still send events, and the new one can redirect before it gets to the state.
      matches = (method, params) => {
        if (method === 'Page.navigatedWithinDocument') return Boolean(sameDocument?.(params.url));
        const first = loaderId ? commits.indexOf(loaderId) : 0;
        return first >= 0 && commits.includes(params.loaderId ?? params.frame.loaderId, first);
      };
      const [method] = events.find(args => matches(...args)) ?? [await promise];
      return method === 'Page.navigatedWithinDocument' ? undefined : loaderId ?? commits[0];
    } finally {
      signal.removeEventListener('abort', onAbort);
      this.off('protocol', onProtocol);
    }
  }

  // Chrome refuses these commands for a moment while a committed page takes over from the last one.
  async #sendToActive(signal, forget, method, params, onDispatch) {
    for (let attempt = 1; ; attempt++) {
      forget();
      try { return await this.send(method, params, onDispatch); }
      catch (error) {
        if (attempt === 50 || !error.message.includes('Not attached to an active page')) throw error;
        await delay(20, undefined, { signal });
      }
    }
  }

  goto(url, { timeout, waitUntil, referer, onDispatch, onRejected } = {}) {
    return this.#navigate(async () => {
      const navigation = await this.send('Page.navigate', referer === undefined ? { url } : { url, referrer: referer, referrerPolicy: 'unsafeUrl' }, onDispatch);
      if (!navigation.isDownload && rejectedNavigation.test(navigation.errorText)) onRejected?.();
      return navigation.loaderId ? navigation : { ...navigation, sameDocument: () => true };
    }, timeout, waitUntil);
  }

  reload({ timeout, waitUntil, onDispatch } = {}) {
    return this.#navigate(async (signal, forget) => {
      await this.#sendToActive(signal, forget, 'Page.reload', undefined, onDispatch);
      return {};
    }, timeout, waitUntil);
  }

  async #history(offset, { timeout, waitUntil, onDispatch } = {}) {
    return this.#navigate(async (signal, forget) => {
      const { currentIndex, entries } = await this.#sendToActive(signal, forget, 'Page.getNavigationHistory');
      const entry = entries[currentIndex + offset];
      if (!entry) return;
      await this.#sendToActive(signal, forget, 'Page.navigateToHistoryEntry', { entryId: entry.id }, onDispatch);
      return { sameDocument: url => url === entry.url };
    }, timeout, waitUntil);
  }

  goBack(options) { return this.#history(-1, options); }
  goForward(options) { return this.#history(1, options); }

  setViewportSize({ width, height }) {
    return this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  }

  #setColorScheme(sessionId, colorScheme) {
    return this.client.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: colorScheme }],
    }, sessionId);
  }

  async emulateMedia({ colorScheme }) {
    await this.#setColorScheme(await this.attach(), colorScheme);
    this.#colorScheme = colorScheme;
    const frames = await this.oopifSessions();
    const results = await Promise.allSettled(frames.map(({ sessionId }) => this.#setColorScheme(sessionId, colorScheme)));
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected' && this.#childSessions.has(frames[index].sessionId)) throw result.reason;
    }
  }

  async screenshot({ path, fullPage } = {}) {
    const params = { format: 'png' };
    if (fullPage) {
      const { cssContentSize } = await this.send('Page.getLayoutMetrics');
      params.clip = { x: 0, y: 0, width: cssContentSize.width, height: cssContentSize.height, scale: 1 };
      params.captureBeyondViewport = true;
    }
    const { data } = await this.send('Page.captureScreenshot', params);
    const png = Buffer.from(data, 'base64');
    if (path !== undefined) await writeFile(path, png);
    return png;
  }

  locator(selector) {
    const resolveObject = async () => {
      const response = await this.send('Runtime.evaluate', {
        expression: selectorExpression(selector),
      });
      evaluated(response);
      return response.result.objectId;
    };
    return new DirectElement(this, resolveObject, true);
  }

  async withRef(backendNodeId, operation, sessionId) {
    const send = (method, params, onDispatch) => this.sendTo(sessionId, method, params, onDispatch);
    const { object: { objectId } } = await send('DOM.resolveNode', { backendNodeId });
    const page = sessionId === undefined ? this : {
      send,
      press: (chord, _, onDispatch) => DirectPage.prototype.press.call(this, chord, sessionId, onDispatch),
      typeKeys: (keys, _, onDispatch) => this.typeKeys(keys, sessionId, onDispatch),
    };
    try {
      return await operation(new DirectElement(page, () => objectId), true);
    } finally {
      await send('Runtime.releaseObject', { objectId }).catch(() => {});
    }
  }

  release(objectId, sessionId) {
    return this.sendTo(sessionId, 'Runtime.releaseObject', { objectId }).catch(() => {});
  }

  get modifiers() { return this.#modifiers; }
  hasPressedKeys() { return this.#pressedKeys.size !== 0; }

  #changeKey(key, down) {
    if (key === 'ControlOrMeta') key = platformModifier;
    const events = this.#keyEvents(key);
    const [pressed, released] = events;
    const id = pressed.code ?? pressed.key;
    const bit = Object.hasOwn(modifierBits, pressed.key) ? modifierBits[pressed.key] : 0;
    if (down) {
      const autoRepeat = this.#pressedKeys.has(id);
      this.#pressedKeys.add(id);
      this.#modifiers |= bit;
      return this.send('Input.dispatchKeyEvent', { ...pressed, modifiers: pressed.modifiers | bit, autoRepeat });
    }
    this.#pressedKeys.delete(id);
    this.#modifiers &= ~bit;
    return this.send('Input.dispatchKeyEvent', { ...released, modifiers: released.modifiers & ~bit });
  }

  async press(chord, sessionId, onDispatch) {
    return this.#dispatchKeys(this.#keyEvents(chord), true, sessionId, onDispatch);
  }

  // Sends every key without waiting for the previous one; Chromium dispatches a session's input in order.
  async typeKeys(keys, sessionId, onDispatch) {
    const events = keys.map(key => this.#keyEvents(key));
    const results = await Promise.allSettled(events.map(event => this.#dispatchKeys(event, false, sessionId, onDispatch)));
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }

  async #dispatchKeys([down, up], sequential, sessionId, onDispatch) {
    const pressed = this.sendTo(sessionId, 'Input.dispatchKeyEvent', down, onDispatch);
    if (sequential) await pressed;
    await Promise.all([pressed, this.sendTo(sessionId, 'Input.dispatchKeyEvent', up, onDispatch)]);
  }

  #keyEvents(chord) {
    const parts = chord === '+' ? ['+'] : chord.replace(/\+\+$/, '+PLUS').split('+');
    const last = parts.pop().replace(/^PLUS$/, '+');
    const key = last === 'ControlOrMeta' ? platformModifier : last;
    const mask = this.#modifiers | modifierMask(parts);
    const codes = {
      Backspace: 8, Tab: 9, Enter: 13, Shift: 16, Control: 17, Alt: 18, Escape: 27, ' ': 32,
      PageUp: 33, PageDown: 34, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39,
      ArrowDown: 40, Insert: 45, Delete: 46, Meta: 91,
    };
    const punctuation = {
      ')': 48, '!': 49, '@': 50, '#': 51, '$': 52, '%': 53, '^': 54, '&': 55, '*': 56, '(': 57,
      ';': 186, ':': 186, '=': 187, '+': 187, ',': 188, '<': 188, '-': 189, '_': 189,
      '.': 190, '>': 190, '/': 191, '?': 191, '`': 192, '~': 192,
      '[': 219, '{': 219, '\\': 220, '|': 220, ']': 221, '}': 221, "'": 222, '"': 222,
    };
    const keyCodes = {
      Backspace: 'Backspace', Tab: 'Tab', Enter: 'Enter', Shift: 'ShiftLeft', Control: 'ControlLeft',
      Alt: 'AltLeft', Escape: 'Escape', ' ': 'Space', PageUp: 'PageUp', PageDown: 'PageDown',
      End: 'End', Home: 'Home', ArrowLeft: 'ArrowLeft', ArrowUp: 'ArrowUp', ArrowRight: 'ArrowRight',
      ArrowDown: 'ArrowDown', Insert: 'Insert', Delete: 'Delete', Meta: 'MetaLeft',
    };
    const punctuationCodes = {
      ')': 'Digit0', '!': 'Digit1', '@': 'Digit2', '#': 'Digit3', '$': 'Digit4', '%': 'Digit5',
      '^': 'Digit6', '&': 'Digit7', '*': 'Digit8', '(': 'Digit9',
      ';': 'Semicolon', ':': 'Semicolon', '=': 'Equal', '+': 'Equal', ',': 'Comma', '<': 'Comma',
      '-': 'Minus', '_': 'Minus', '.': 'Period', '>': 'Period', '/': 'Slash', '?': 'Slash',
      '`': 'Backquote', '~': 'Backquote', '[': 'BracketLeft', '{': 'BracketLeft',
      '\\': 'Backslash', '|': 'Backslash', ']': 'BracketRight', '}': 'BracketRight',
      "'": 'Quote', '"': 'Quote',
    };
    if (Object.hasOwn(physicalKeys, key)) return physicalKeyEvents(key, mask);
    const value = key === 'Space' ? ' ' : mask & 8 && /^[a-z]$/.test(key) ? key.toUpperCase() : key;
    const char = [...value].length === 1;
    const namedVirtualKey = Object.hasOwn(codes, value) ? codes[value]
      : /^F(?:[1-9]|1[0-2])$/.test(value) ? 111 + Number(value.slice(1)) : 0;
    const charVirtualKey = Object.hasOwn(punctuation, value) ? punctuation[value]
      : /^[a-zA-Z0-9]$/.test(value) ? value.toUpperCase().charCodeAt(0) : 0;
    if (!namedVirtualKey && !char) throw new Error('Unknown key: ' + key);
    const virtualKey = namedVirtualKey || charVirtualKey;
    const keyCode = Object.hasOwn(keyCodes, value) ? keyCodes[value]
      : /^F(?:[1-9]|1[0-2])$/.test(value) ? value
      : /^[a-zA-Z]$/.test(value) ? 'Key' + value.toUpperCase()
      : /^[0-9]$/.test(value) ? 'Digit' + value : punctuationCodes[value];
    const text = !(mask & 7) ? char ? value : value === 'Enter' ? '\r' : undefined : undefined;
    const params = { key: value, modifiers: mask, windowsVirtualKeyCode: virtualKey };
    if (keyCode) params.code = keyCode;
    return [{ ...params, type: text ? 'keyDown' : 'rawKeyDown', text }, { ...params, type: 'keyUp' }];
  }
}

class DirectElement {
  constructor(page, resolveObject, release = false) {
    this.page = page;
    this.resolveObject = resolveObject;
    this.release = release;
  }

  async #call(objectId, fn, ...args) {
    return this.#invoke(objectId, fn, args);
  }

  async #invoke(objectId, fn, args, onDispatch) {
    return evaluated(await this.page.send('Runtime.callFunctionOn', {
      objectId, functionDeclaration: fn.toString(), arguments: args.map(value => ({ value })), returnByValue: true,
    }, onDispatch));
  }

  async #use(action, timeout, state = 'visible') {
    const until = deadline(timeout);
    while (true) {
      const id = await this.resolveObject();
      if (id) {
        try {
          if (await this.#call(id, function (state) {
            if (!this.isConnected) return false;
            if (state === 'attached') return true;
            const rect = this.getBoundingClientRect();
            if (!rect.width || !rect.height || getComputedStyle(this).visibility !== 'visible') return false;
            return state !== 'enabled' || !(this.matches(':disabled') || this.closest('[aria-disabled="true"]'));
          }, state)) return await action(id);
        } finally {
          if (this.release) await this.page.release(id);
        }
      }
      if (performance.now() >= until) {
        throw new Error('Timed out waiting for target to be ' + state + ': Timeout ' + operationTimeout(timeout) + 'ms exceeded');
      }
      await delay(Math.min(50, until - performance.now()));
    }
  }

  async #point(id) {
    const [, { quads }] = await Promise.all([
      this.page.send('DOM.scrollIntoViewIfNeeded', { objectId: id }),
      this.page.send('DOM.getContentQuads', { objectId: id }),
    ]);
    if (!quads?.length) throw new Error('Target has no visible content');
    const [x1, y1, x2, y2, x3, y3, x4, y4] = quads[0];
    return { x: (x1 + x2 + x3 + x4) / 4, y: (y1 + y2 + y3 + y4) / 4 };
  }

  click({ timeout, force = false, onDispatch } = {}) {
    return this.#use(async id => {
      const point = await this.#point(id);
      await this.page.send('Input.dispatchMouseEvent', { ...point, type: 'mouseMoved' });
      if (!force) {
        const blocker = await this.#call(id, function (x, y) {
          const roots = [];
          for (let root = this.getRootNode(); root instanceof ShadowRoot; root = root.host.getRootNode()) roots.unshift(root);
          let hit = this.ownerDocument.elementFromPoint(x, y);
          for (const root of roots) {
            if (hit !== root.host) break;
            // Unlike elementFromPoint, this reports the element that holds slotted text.
            hit = root.elementsFromPoint(x, y)[0];
          }
          for (let node = hit; node; node = node.assignedSlot ?? (node instanceof ShadowRoot ? node.host : node.parentNode)) {
            if (node === this) return null;
          }
          if (!hit) return 'unknown element';
          const role = hit.getAttribute('role');
          return hit.localName + (hit.id ? '#' + hit.id : '') + [...hit.classList].map(name => '.' + name).join('')
            + (role ? '[role=' + JSON.stringify(role) + ']' : '');
        }, point.x, point.y);
        if (blocker) throw new Error('Cannot click target: obscured by ' + blocker);
      }
      await Promise.all(['mousePressed', 'mouseReleased'].map(type =>
        this.page.send('Input.dispatchMouseEvent', { ...point, type, button: 'left', clickCount: 1 }, onDispatch)));
    }, timeout, force ? 'visible' : 'enabled');
  }

  hover({ timeout, onDispatch } = {}) {
    return this.#use(async id => {
      await this.page.send('Input.dispatchMouseEvent', { ...await this.#point(id), type: 'mouseMoved' }, onDispatch);
    }, timeout);
  }

  fill(value, { timeout, onDispatch } = {}) {
    return this.#use(async id => {
      const mode = await this.#call(id, function (value) {
        if (!this.readOnly && this.matches('input:is([type=color], [type=date], [type=datetime-local], [type=month], [type=range], [type=time], [type=week])')) {
          const input = this.cloneNode();
          input.value = value;
          if (input.value !== value) {
            throw new Error('Invalid value for ' + this.type + ' input: ' + value);
          }
          return 'assign';
        }
        if (this.readOnly || !(this.isContentEditable || this.matches('textarea, input:not([type]), input:is([type=text], [type=search], [type=url], [type=tel], [type=email], [type=password], [type=number])'))) {
          throw new Error('Target is not an editable text field');
        }
        this.focus();
        if (this.isContentEditable) {
          const range = document.createRange();
          range.selectNodeContents(this);
          getSelection().removeAllRanges();
          getSelection().addRange(range);
        } else this.select();
      }, value);
      if (mode === 'assign') {
        await this.#invoke(id, function (value) {
          this.focus();
          this.value = value;
          this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          this.dispatchEvent(new Event('change', { bubbles: true }));
        }, [value], onDispatch);
      } else if (value) await this.page.send('Input.insertText', { text: value }, onDispatch);
      else await this.page.press('Backspace', undefined, onDispatch);
    }, timeout, 'enabled');
  }

  pressSequentially(text, { timeout, onDispatch } = {}) {
    return this.#use(async id => {
      await this.page.send('DOM.focus', { objectId: id });
      const keys = Array.from(text, char => char === '\n' ? 'Enter' : char === '\t' ? 'Tab' : char);
      for (let start = 0; start < keys.length; start += typingBatch) {
        await this.page.typeKeys(keys.slice(start, start + typingBatch), undefined, onDispatch);
      }
    }, timeout, 'enabled');
  }

  type(text, options) { return this.pressSequentially(text, options); }

  press(key, { timeout, onDispatch } = {}) {
    return this.#use(async id => {
      await this.page.send('DOM.focus', { objectId: id });
      await this.page.press(key, undefined, onDispatch);
    }, timeout, 'enabled');
  }

  selectOption(value, { timeout, onDispatch, onRejected } = {}) {
    return this.#use(async id => {
      const result = await this.#invoke(id, function (value) {
        if (this.localName !== 'select') return 'Target is not a select element';
        const enabled = [...this.options].filter(option => !option.disabled && !option.closest('optgroup')?.disabled);
        const option = enabled.find(option => option.value === value) ?? enabled.find(option => option.label === value);
        if (!option) return 'No enabled option with value: ' + value;
        this.selectedIndex = option.index;
        this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        this.dispatchEvent(new Event('change', { bubbles: true }));
        return [this.value];
      }, [value], onDispatch);
      if (typeof result === 'string') {
        onRejected?.();
        throw new Error(result);
      }
      return result;
    }, timeout, 'enabled');
  }

  innerText({ timeout } = {}) {
    return this.#use(id => this.#call(id, function () { return this.innerText ?? this.textContent; }), timeout, 'attached');
  }

  waitFor({ timeout } = {}) { return this.#use(() => {}, timeout); }
  waitForElementState(_, options) { return this.waitFor(options); }
}
