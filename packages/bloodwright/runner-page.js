import { randomBytes } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { copyFile, mkdir, readFile, rm, stat } from 'node:fs/promises';
import inspector from 'node:inspector';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { inspect as inspectValue, isDeepStrictEqual } from 'node:util';
import { DirectPage, modifierMask, navigationWaitUntil } from './direct-session.js';
import { operationTimeout } from './launcher.js';
import { closedMessage, manageListeners, TimeoutError, waitForEvent } from './runner-events.js';
import { mimeType } from './runner-mime.js';
import { PageRoutes } from './runner-route.js';
import { userAgentMetadata } from './runner-emulation.js';
import { plainRoles, readElement } from './runner-read-element.js';
import { ariaRefState, roleUtils } from './runner-role-utils.js';
import { answerBinding, bindingChannel, disposable, installBinding } from './runner-bindings.js';
import { Clock } from './runner-clock.js';
import { Drag } from './runner-drag.js';
import { enginesSource, parseSelector, visitAllSelectorParts } from './playwright-selectors.js';
import { PageMessages } from './runner-messages.js';
import { PageNetwork } from './runner-network.js';
import { PageWebSockets } from './runner-websocket.js';
import { Worker } from './runner-worker.js';
import { Coverage } from './runner-coverage.js';
import { WebMCP } from './runner-webmcp.js';
import { Screencast } from './runner-screencast.js';
import { WebStorage } from './runner-web-storage.js';
import { watchTargets } from './runner-targets.js';
import { hasFrameSelector, inspectAcrossFrames } from './runner-frames.js';
import { elementScreenshot, pageScreenshot, writeCapture } from './runner-screenshot.js';
import { insertScriptTag, urlMatcher } from './runner-navigation.js';
import { createHandle, ElementHandle, elementHandles, Frame, thrown } from './runner-handles.js';
import { argumentSource, decodeResult, encodeArgument, functionSource, remoteValue, resultSource } from './runner-serialize.js';

const paperFormats = new Map(Object.entries({
  letter: [8.5, 11], legal: [8.5, 14], tabloid: [11, 17], ledger: [17, 11],
  a0: [33.1, 46.8], a1: [23.4, 33.1], a2: [16.54, 23.4], a3: [11.7, 16.54],
  a4: [8.27, 11.7], a5: [5.83, 8.27], a6: [4.13, 5.83],
}));
const unitPixels = { px: 1, in: 96, cm: 37.8, mm: 3.78 };

function printInches(value) {
  if (value === undefined) return 0;
  const unit = typeof value === 'string' ? value.slice(-2).toLowerCase() : '';
  const hasUnit = Object.hasOwn(unitPixels, unit);
  const amount = Number(hasUnit ? value.slice(0, -2) : value);
  if (!Number.isFinite(amount)) throw new Error('Failed to parse parameter value: ' + value);
  return amount * (hasUnit ? unitPixels[unit] : 1) / 96;
}

function buildMotionTrackerSource(ev) {
  const q = JSON.stringify(ev + '_q');
  const p = JSON.stringify(ev + '_p');
  const h = JSON.stringify(ev + '_h');
  const ei = JSON.stringify(ev + '_i');
  const eo = JSON.stringify(ev + '_o');
  return `(() => {
  'use strict';
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (typeof location !== 'undefined' && location.href === 'about:blank') return;
  const _rApply = Reflect.apply;
  const _defProps = Object.defineProperties;
  const _perf = window.performance;
  const _pNow = (_perf && typeof Performance !== 'undefined' && Performance.prototype.now) ? Performance.prototype.now : () => Date.now();
  const _now = () => (_perf ? _rApply(_pNow, _perf, []) : Date.now());
  const _raf = window.requestAnimationFrame;
  const _caf = window.cancelAnimationFrame;
  const _st  = window.setTimeout;
  const _ct  = window.clearTimeout;
  const _si  = window.setInterval;
  const _ci  = window.clearInterval;
  const _pd  = Event.prototype.preventDefault;
  const _sAdd = Set.prototype.add;
  const _sDel = Set.prototype.delete;
  const _sHas = Set.prototype.has;
  const _sSize = Object.getOwnPropertyDescriptor(Set.prototype, 'size').get;
  const _toLow = String.prototype.toLowerCase;
  const _slice = Array.prototype.slice;
  const _toNum = Number;
  const _isFin = Number.isFinite;
  const _preserveMeta = (wrapped, orig) => {
    try {
      _defProps(wrapped, {
        name: { value: orig.name, configurable: true },
        length: { value: orig.length, configurable: true },
      });
    } catch {}
    return wrapped;
  };
  const _classifyDelay = (hasDelay, raw) => {
    if (!hasDelay || raw === undefined || raw === null) return { isShort: true, ms: 0 };
    if (typeof raw === 'number') {
      const isShort = !_isFin(raw) || raw <= 250 || raw > 2147483647;
      return { isShort, ms: raw };
    }
    if (typeof raw === 'string') {
      const ms = _toNum(raw);
      const isShort = !_isFin(ms) || ms <= 250 || ms > 2147483647;
      return { isShort, ms };
    }
    if (typeof raw === 'boolean') return { isShort: true, ms: raw ? 1 : 0 };
    // Never coerce BigInt, Symbol, or objects (which may have side-effecting valueOf/toString)
    // ahead of native WebIDL validation; fail closed by treating them as short timers if native accepts them.
    return { isShort: true, ms: 0 };
  };
  const _addEL = typeof EventTarget !== 'undefined' ? EventTarget.prototype.addEventListener : null;
  const _hoverNames = new Set([
    'mousemove','mouseenter','mouseover','mouseleave','mouseout',
    'pointermove','pointerenter','pointerover','pointerleave','pointerout',
  ]);
  const activeRafs = new Set();
  const activeShort = new Set();
  const activeIntv = new Set();
  const canTrackCancellation = id => typeof id === 'number' || typeof id === 'string' || id === null || id === undefined;
  let lastRafAt = -1e9, lastTimerAt = -1e9, lastScrollAt = -1e9, internalDepth = 0;
  let hasHoverListener = false, hasShadow = false;
  if (typeof _addEL === 'function') {
    const wrappedAddEL = {
      addEventListener(type, listener) {
        if (internalDepth === 0) {
          if (typeof type !== 'string') hasHoverListener = true;
          else if (_rApply(_sHas, _hoverNames, [_rApply(_toLow, type, [])])) hasHoverListener = true;
        }
        return _rApply(_addEL, this, arguments);
      }
    }.addEventListener;
    EventTarget.prototype.addEventListener = _preserveMeta(wrappedAddEL, _addEL);
  }
  const _hoverProps = [
    'onmousemove','onmouseenter','onmouseover','onmouseleave','onmouseout',
    'onpointermove','onpointerenter','onpointerover','onpointerleave','onpointerout',
  ];
  const _wrapDom0Host = host => {
    if (!host) return;
    for (let i = 0; i < _hoverProps.length; i++) {
      const prop = _hoverProps[i];
      const desc = Object.getOwnPropertyDescriptor(host, prop);
      if (desc && desc.configurable && typeof desc.set === 'function') {
        const origGet = desc.get;
        const origSet = desc.set;
        Object.defineProperty(host, prop, {
          configurable: true,
          enumerable: desc.enumerable,
          get: origGet,
          set(v) {
            if (v != null) hasHoverListener = true;
            return _rApply(origSet, this, [v]);
          },
        });
      }
    }
  };
  _wrapDom0Host(typeof HTMLElement !== 'undefined' && HTMLElement.prototype);
  _wrapDom0Host(typeof SVGElement !== 'undefined' && SVGElement.prototype);
  _wrapDom0Host(typeof Element !== 'undefined' && Element.prototype);
  _wrapDom0Host(typeof Document !== 'undefined' && Document.prototype);
  _wrapDom0Host(typeof Window !== 'undefined' && Window.prototype);
  _wrapDom0Host(window);
  if (typeof Element !== 'undefined') {
    const _origAttach = Element.prototype.attachShadow;
    if (typeof _origAttach === 'function') {
      Element.prototype.attachShadow = _preserveMeta({
        attachShadow(init) {
          hasShadow = true;
          return _rApply(_origAttach, this, arguments);
        }
      }.attachShadow, _origAttach);
    }
    const _origSetHtml = Element.prototype.setHTMLUnsafe;
    if (typeof _origSetHtml === 'function') {
      Element.prototype.setHTMLUnsafe = _preserveMeta({
        setHTMLUnsafe(html) {
          hasShadow = true;
          return _rApply(_origSetHtml, this, arguments);
        }
      }.setHTMLUnsafe, _origSetHtml);
    }
  }
  if (typeof _raf === 'function') {
    window.requestAnimationFrame = _preserveMeta(function requestAnimationFrame(cb) {
      const recv = this == null ? window : this;
      if (internalDepth > 0 || typeof cb !== 'function') return _rApply(_raf, recv, arguments);
      let id = 0;
      id = _rApply(_raf, recv, [function(ts) {
        _rApply(_sDel, activeRafs, [id]);
        lastRafAt = _now();
        try { return cb(ts); } finally { lastRafAt = _now(); }
      }]);
      if (id) _rApply(_sAdd, activeRafs, [id | 0]);
      return id;
    }, _raf);
  }
  if (typeof _caf === 'function') {
    window.cancelAnimationFrame = _preserveMeta(function cancelAnimationFrame(id) {
      const result = _rApply(_caf, this == null ? window : this, arguments);
      if (canTrackCancellation(id)) _rApply(_sDel, activeRafs, [id | 0]);
      return result;
    }, _caf);
  }
  if (typeof _st === 'function') {
    window.setTimeout = _preserveMeta(function setTimeout(cb) {
      const recv = this == null ? window : this;
      if (internalDepth > 0) return _rApply(_st, recv, arguments);
      const hasDelay = arguments.length >= 2;
      const rawDelay = hasDelay ? arguments[1] : undefined;
      const { isShort, ms } = _classifyDelay(hasDelay, rawDelay);
      if (typeof cb !== 'function') {
        const id = _rApply(_st, recv, arguments);
        if (isShort) {
          const clamped = (!_isFin(ms) || ms < 0 || ms > 2147483647) ? 0 : ms;
          const exp = _now() + clamped;
          if (exp > lastTimerAt) lastTimerAt = exp;
        }
        return id;
      }
      const args = arguments.length > 2 ? _rApply(_slice, arguments, [2]) : null;
      let id = 0;
      const wrapped = function() {
        if (isShort) _rApply(_sDel, activeShort, [id]);
        lastTimerAt = _now();
        try { return args ? _rApply(cb, window, args) : _rApply(cb, window, []); } finally { lastTimerAt = _now(); }
      };
      id = _rApply(_st, recv, hasDelay ? [wrapped, rawDelay] : [wrapped]);
      if (isShort && id) _rApply(_sAdd, activeShort, [id | 0]);
      return id;
    }, _st);
  }
  if (typeof _ct === 'function') {
    window.clearTimeout = _preserveMeta(function clearTimeout(id) {
      const result = _rApply(_ct, this == null ? window : this, arguments);
      if (canTrackCancellation(id)) {
        const n = id | 0;
        _rApply(_sDel, activeShort, [n]);
        _rApply(_sDel, activeIntv, [n]);
      }
      return result;
    }, _ct);
  }
  if (typeof _si === 'function') {
    window.setInterval = _preserveMeta(function setInterval(cb) {
      const recv = this == null ? window : this;
      if (internalDepth > 0) return _rApply(_si, recv, arguments);
      const hasDelay = arguments.length >= 2;
      const rawDelay = hasDelay ? arguments[1] : undefined;
      const { isShort } = _classifyDelay(hasDelay, rawDelay);
      let id = 0;
      if (typeof cb === 'function') {
        const args = arguments.length > 2 ? _rApply(_slice, arguments, [2]) : null;
        const wrapped = function() {
          lastTimerAt = _now();
          try { return args ? _rApply(cb, window, args) : _rApply(cb, window, []); } finally { lastTimerAt = _now(); }
        };
        id = _rApply(_si, recv, hasDelay ? [wrapped, rawDelay] : [wrapped]);
      } else {
        id = _rApply(_si, recv, arguments);
      }
      if (isShort && id) _rApply(_sAdd, activeIntv, [id | 0]);
      return id;
    }, _si);
  }
  if (typeof _ci === 'function') {
    window.clearInterval = _preserveMeta(function clearInterval(id) {
      const result = _rApply(_ci, this == null ? window : this, arguments);
      if (canTrackCancellation(id)) {
        const n = id | 0;
        _rApply(_sDel, activeIntv, [n]);
        _rApply(_sDel, activeShort, [n]);
      }
      return result;
    }, _ci);
  }
  internalDepth++;
  try {
    window.addEventListener('scroll', ev => {
      const t = ev && ev.target;
      if (t && t.nodeType === 1 && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
      lastScrollAt = _now();
    }, { capture: true, passive: true });
    document.addEventListener(${ei}, () => { internalDepth++; });
    document.addEventListener(${eo}, () => { if (internalDepth > 0) internalDepth--; });
    document.addEventListener(${p}, ev => { _rApply(_pd, ev, []); });
    document.addEventListener(${h}, ev => { if (!hasHoverListener && !hasShadow) _rApply(_pd, ev, []); });
    document.addEventListener(${q}, ev => {
      const now = _now();
      if (document.readyState !== 'complete') return;
      if (document.fonts && document.fonts.status === 'loading') return;
      if (_rApply(_sSize, activeRafs, []) > 0 || _rApply(_sSize, activeIntv, []) > 0 || _rApply(_sSize, activeShort, []) > 0) return;
      if (now < lastRafAt || now < lastTimerAt || now < lastScrollAt) return;
      if ((now - lastRafAt) < 60 || (now - lastTimerAt) < 60 || (now - lastScrollAt) < 60) return;
      _rApply(_pd, ev, []);
    });
  } finally {
    internalDepth--;
  }
})()`;
}

const normalize = value => String(value ?? '').replace(/\s+/g, ' ').trim();

// The error of an action that its `signal` option stopped, as in Playwright.
function abortError({ reason }, message = reason instanceof Error ? reason.message : String(reason)) {
  return Object.assign(new Error(message, { cause: reason }), { name: 'AbortError' });
}

export async function within(promise, ms, signal) {
  const { promise: ended, resolve, reject } = Promise.withResolvers();
  const timer = setTimeout(resolve, ms);
  const abort = () => reject(signal.reason);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([promise, ended]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

// As in Playwright, a trial hover moves the mouse but keeps the page from seeing `mousemove`.
function hideNextMouseMove(el) {
  const win = el.ownerDocument.defaultView;
  win.addEventListener('mousemove', function hide(event) {
    if (!event.isTrusted) return;
    win.removeEventListener('mousemove', hide, true);
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
}

export const contextLost = /Could not find object with given id|Cannot find context with|context was destroyed|navigated or closed|No node found for given backend id|Document is not active/i;

/** Resolves with undefined when a navigation replaces the document that the probe was reading. */
async function unlessNavigated(probe) {
  try { return await probe(); }
  catch (error) { if (!contextLost.test(error.message)) throw error; }
}

// `strict` fails a probe that has not passed by the deadline, for probes that run user code.
export async function poll(probe, timeout, message, signal, strict = false) {
  const ms = operationTimeout(timeout);
  const deadline = ms ? performance.now() + ms : Infinity;
  for (let interval = 8;; interval = Math.min(100, interval * 2)) {
    signal?.throwIfAborted();
    const attempt = probe(deadline - performance.now());
    // A page that is busy or navigating can hold an attempt past the deadline.
    const result = await (ms ? within(attempt, Math.max(0, deadline - performance.now()), signal) : attempt);
    signal?.throwIfAborted();
    if (result !== undefined && (!strict || performance.now() < deadline)) return result;
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    await delay(Math.min(interval, remaining), undefined, { signal });
    if (performance.now() >= deadline) break;
  }
  throw new TimeoutError(typeof message === 'function' ? message() : message);
}

/** Waits for the stylesheets that are loading around a visible element. It never fails: the element was already visible. */
export async function stylesApplied(locator, deadline, signal) {
  try {
    for (let interval = 8; performance.now() < deadline; interval = Math.min(50, interval * 2)) {
      await delay(Math.min(interval, deadline - performance.now()), undefined, { signal });
      const state = await within(locator.inspect('state'), Math.min(1_000, deadline - performance.now()), signal);
      if (!state?.stylesPending) return;
    }
  } catch { signal?.throwIfAborted(); }
}

const moduleStartLimit = 250;

function whenModulesIdle(timeout) {
  return document.querySelector('script[type=module],link[rel=modulepreload]') !== null
    && new Promise(resolve => requestIdleCallback(() => resolve(true), { timeout }));
}

async function inspect({ selectors, operation, value, remaining, previous, guard, motionEv, readKey, position, frame, engineCount, force, scroll, roleRules, readElement, plainRoles, ariaRefState }, element) {
  const normalize = text => String(text ?? '').replace(/\s+/g, ' ').trim();
  const match = (text, query, { rawRegex = false } = {}) => {
    if (query.pattern !== undefined) return new RegExp(query.pattern, query.flags).test(rawRegex ? text : normalize(text));
    text = normalize(text);
    return query.exact ? text === query.text : text.toLowerCase().includes(query.text.toLowerCase());
  };
  const textOf = el => el.matches('input[type=button],input[type=submit],input[type=reset]')
    ? el.value : el.textContent;
  function assertionText(el) {
    if (el.matches?.('script,style,noscript,head,head *')) return '';
    if (el.matches?.('input[type=button],input[type=submit],input[type=reset]')) return el.value;
    let text = '';
    for (const child of el.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) text += child.nodeValue;
      else if (child.nodeType === Node.ELEMENT_NODE) text += assertionText(child);
    }
    return text + (el.shadowRoot ? assertionText(el.shadowRoot) : '');
  }
  const styleOf = (el, pseudo) => el.ownerDocument.defaultView.getComputedStyle(el, pseudo);
  function frameChain(el) {
    const frames = [];
    for (let win = el.ownerDocument.defaultView; win && win !== window;) {
      const frame = win.frameElement;
      if (!frame) break;
      frames.push(frame);
      win = frame.ownerDocument.defaultView;
    }
    return frames;
  }
  function frameOffset(el) {
    let x = frame?.offsetX ?? 0, y = frame?.offsetY ?? 0;
    for (const host of frameChain(el)) {
      const rect = host.getBoundingClientRect();
      const style = styleOf(host);
      x += rect.left + host.clientLeft + (parseFloat(style.paddingLeft) || 0);
      y += rect.top + host.clientTop + (parseFloat(style.paddingTop) || 0);
    }
    return [x, y];
  }
  const generated = (el, pseudo) => {
    const content = styleOf(el, pseudo).content;
    return /^".*"$/.test(content) ? content.slice(1, -1) : '';
  };
  const labelText = el => generated(el, '::before') + textOf(el) + generated(el, '::after');
  const ariaLabel = el => {
    const refs = el.getAttribute('aria-labelledby')?.trim().split(/\s+/)
      .map(id => el.ownerDocument.getElementById(id)).filter(Boolean);
    return normalize(refs?.length ? refs.map(labelText).join(' ') : '')
      || normalize(el.getAttribute('aria-label'));
  };
  const label = el => ariaLabel(el) || [...(el.labels ?? [])].map(labelText).join(' ');
  // A stylesheet that a script added does not hold back rendering, so its element shows before it has its styles.
  // Each stylesheet counts for a limited time, because one that was blocked can look the same as one that is loading.
  function stylesPending(el) {
    const seen = inspect.stylesheets ??= new WeakMap();
    const now = new Event('now').timeStamp;
    return [...new Set([el.ownerDocument, el.getRootNode()])].some(root => [...root.querySelectorAll('link[rel~=stylesheet i][href]')].some(link => {
      if (link.sheet || link.disabled || link.relList.contains('alternate')) return false;
      if (link.ownerDocument.defaultView.performance.getEntriesByName(link.href).length) return false;
      if (!seen.has(link)) seen.set(link, now);
      return now - seen.get(link) < 500;
    }));
  }
  // Content that the browser skips, as in a closed details element, can still have a size and visible styles.
  const skipped = el => !Element.prototype.checkVisibility.call(el);
  function visible(el) {
    const visibleRect = node => {
      const rect = node.getBoundingClientRect();
      return styleOf(node).visibility === 'visible' && rect.width > 0 && rect.height > 0 && !skipped(node);
    };
    // An element with display: contents has no box of its own, but its content can have one.
    function rendered(node) {
      if (styleOf(node).display !== 'contents') return visibleRect(node);
      return [...node.childNodes].some(child => {
        if (child.nodeType === Node.ELEMENT_NODE) return rendered(child);
        if (child.nodeType !== Node.TEXT_NODE) return false;
        const range = node.ownerDocument.createRange();
        range.selectNode(child);
        const { width, height } = range.getBoundingClientRect();
        return width > 0 && height > 0;
      });
    }
    return (frame ? frame.visible : true) && rendered(el) && frameChain(el).every(visibleRect);
  }
  const enabled = el => !el.matches(':disabled') && !el.closest('[aria-disabled="true"]');
  const checked = el => el.matches(':checked') || el.getAttribute('aria-checked') === 'true';
  const shadowParent = el => el.parentElement ?? el.getRootNode().host;
  /** The control that a label or the content of a button stands for. */
  function controlOf(el) {
    const own = node => node.matches('input,textarea,select') || node.isContentEditable;
    if (own(el)) return el;
    const target = el.closest('button,[role=button],[role=checkbox],[role=radio]') ?? el;
    return own(target) || target.matches('a,button,[role=link],[role=button],[role=checkbox],[role=radio]')
      ? target : target.closest('label')?.control ?? target;
  }
  async function elementState(el, state) {
    if (!el.isConnected) {
      if (state === 'hidden' || state === 'stable') return true;
      throw detached();
    }
    if (state === 'visible') return visible(el);
    if (state === 'hidden') return !visible(el);
    if (state === 'stable') {
      const { setTimeout, requestAnimationFrame } = globalThis[Symbol.for('bloodwright.clock')]?.native ?? globalThis;
      const target = el.nodeType === Node.ELEMENT_NODE ? el : el.parentElement;
      const rect = () => JSON.stringify(target.getBoundingClientRect());
      // A page that renders no frames would never answer.
      const frame = () => new Promise(resolve => { requestAnimationFrame(() => resolve(true)); setTimeout(resolve, 500); });
      if (!await frame()) return false;
      const before = rect();
      return Boolean(await frame()) && rect() === before;
    }
    el = controlOf(el);
    if (state === 'enabled') return enabled(el);
    if (state === 'disabled') return !enabled(el);
    // Of the elements below, only these two have an implicit role that the lists contain.
    const elementRole = el.getAttribute('role')?.trim().split(/\s+/)[0] || { OPTION: 'option', TH: 'columnheader' }[el.tagName];
    if (state === 'checked') {
      if (el.matches('input:is([type=checkbox],[type=radio])')) return el.checked;
      if (!['checkbox', 'menuitemcheckbox', 'option', 'radio', 'switch', 'menuitemradio', 'treeitem'].includes(elementRole)) {
        throw new Error('Not a checkbox or radio button');
      }
      return el.getAttribute('aria-checked') === 'true';
    }
    if (el.matches('input,textarea,select')) return enabled(el) && !el.hasAttribute('readonly');
    if (['checkbox', 'combobox', 'grid', 'gridcell', 'listbox', 'radiogroup', 'slider', 'spinbutton', 'textbox', 'columnheader', 'rowheader',
      'searchbox', 'switch', 'treegrid'].includes(elementRole)) return enabled(el) && el.getAttribute('aria-readonly') !== 'true';
    if (el.isContentEditable) return enabled(el);
    throw new Error('Element is not an <input>, <textarea>, <select> or [contenteditable] and does not have a role allowing [aria-readonly]');
  }
  function queryOpenRoots(root, query) {
    const matches = [...root.querySelectorAll(query)];
    function appendShadow(host) {
      if (host.shadowRoot) matches.push(...queryOpenRoots(host.shadowRoot, query));
    }
    appendShadow(root);
    for (const host of root.querySelectorAll('*')) appendShadow(host);
    return matches;
  }
  const needsEngines = Symbol('needs engines');
  const detached = () => new Error('Element is not attached to the DOM');
  function queryEngine(part, nodes, root) {
    if (inspect.engines?.count !== engineCount) throw needsEngines;
    return inspect.engines.queryPart(part, nodes, root);
  }
  // Browser CSS gives Playwright's result unless the selector could look above its root or through a shadow root.
  function queryCSS({ query, part, native }, nodes, root) {
    if (!part) return [...new Set(nodes.flatMap(el => queryOpenRoots(el, query)))];
    if (!native || nodes.length !== 1 || nodes[0].nodeType !== Node.DOCUMENT_NODE) return queryEngine(part, nodes, root);
    for (const el of nodes[0].querySelectorAll('*')) if (el.shadowRoot) return queryEngine(part, nodes, root);
    return [...nodes[0].querySelectorAll(query)];
  }
  function select(selectors, root = document) {
    const captured = selectors.findIndex(selector => selector.capture);
    if (captured !== -1) {
      const last = selectors.at(-1).pick ? selectors.at(-1) : undefined;
      const inner = selectors.slice(captured + 1, last && -1);
      if ([...selectors.slice(0, captured), ...inner].some(({ kind }) => kind === 'nth')) {
        throw new Error("Can't query n-th element in a request with the capture.");
      }
      const matches = select([...selectors.slice(0, captured), { ...selectors[captured], capture: undefined }], root)
        .filter(el => !inner.length || select(inner, el).length);
      return last ? matches.slice(0, 1) : matches;
    }
    let nodes = [root];
    for (const selector of selectors) {
      const { kind, query, index, negate = false } = selector;
      if (kind === 'element') {
        if (operation === 'state' && selectors.length > 1 && !element.isConnected) throw detached();
        if (selectors.length > 1 && !element.querySelectorAll) throw new Error('Node is not queryable.');
        nodes = [root = element];
      } else if (kind === 'or') {
        nodes = [...new Set([...nodes, ...select(query, root)])].sort((a, b) => {
          if (a === b) return 0;
          if (a.ownerDocument !== b.ownerDocument) {
            const aPath = [...frameChain(a).reverse(), a], bPath = [...frameChain(b).reverse(), b];
            const index = aPath.findIndex((node, i) => node !== bPath[i]);
            if (index === -1) return -1;
            if (!bPath[index]) return 1;
            [a, b] = [aPath[index], bPath[index]];
          }
          return a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
        });
      } else if (kind === 'and') {
        const others = new Set(select(query, root));
        nodes = nodes.filter(el => others.has(el));
      } else if (kind === 'chain') {
        nodes = [...new Set(nodes.flatMap(el => select(query, el)))];
      } else if (kind === 'has') {
        nodes = nodes.filter(el => select(query, el).length > 0 !== negate);
      } else if (kind === 'nth') {
        const node = nodes.at(index);
        nodes = node ? [node] : [];
      } else if (kind === 'visible') {
        nodes = nodes.filter(visible);
      } else if (kind === 'filter') {
        nodes = nodes.filter(el => match(assertionText(el), query, { rawRegex: true }) !== negate);
      } else if (kind === 'css') {
        nodes = queryCSS(selector, nodes, root);
      } else if (kind === 'engine') {
        nodes = queryEngine(selector.part, nodes, root);
      } else if (kind === 'testId') {
        const matchesId = query.pattern === undefined ? id => id === query.text
          : id => id !== null && new RegExp(query.pattern, query.flags).test(id);
        nodes = [...new Set(nodes.flatMap(el => queryOpenRoots(el, selector.attributes.map(name => '[' + name + ']').join())))]
          .filter(el => selector.attributes.some(name => matchesId(el.getAttribute(name))));
      } else if (kind === 'attribute') {
        const { attribute } = selector;
        const matches = value => query.pattern !== undefined ? new RegExp(query.pattern, query.flags).test(value)
          : query.exact ? value === query.text : value.toLowerCase().includes(query.text.toLowerCase());
        nodes = [...new Set(nodes.flatMap(el => queryOpenRoots(el, '[' + attribute + ']')))].filter(el => matches(el.getAttribute(attribute)));
      } else if (kind === 'frame') {
        nodes = nodes.flatMap(el => {
          if (el.tagName !== 'IFRAME' && el.tagName !== 'FRAME') return [];
          try {
            return el.contentDocument ? [el.contentDocument] : [];
          } catch (error) {
            if (error.name !== 'SecurityError') throw error;
            return [];
          }
        });
      } else {
        // As in Playwright, getByText() can also match the element it starts from.
        const candidates = el => [...(kind === 'text' && el.nodeType === Node.ELEMENT_NODE ? [el] : []), ...queryOpenRoots(el, '*')];
        nodes = [...new Set(nodes.flatMap(candidates))].filter(el => {
          if (kind === 'label') return match(label(el), query) && (el.labels?.length
            || el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby'));
          return !el.matches('script,style,noscript,head,head *') && match(assertionText(el), query);
        });
        if (kind === 'text') {
          const ancestors = new Set();
          for (const el of nodes) for (let parent = shadowParent(el); parent; parent = shadowParent(parent)) ancestors.add(parent);
          nodes = nodes.filter(el => !ancestors.has(el));
        }
      }
    }
    return nodes;
  }
  function pointerTargets() {
    const key = Symbol.for('bloodwright.pointerTargets');
    if (globalThis[key]) return globalThis[key];
    const ids = new WeakMap();
    const targets = new Map();
    const collected = new FinalizationRegistry(id => targets.delete(id));
    const prefix = Math.random().toString(36).slice(2) + ':';
    let nextId = 0;
    return globalThis[key] = {
      remember(target) {
        let id = ids.get(target);
        if (id !== undefined) return id;
        id = prefix + ++nextId;
        ids.set(target, id);
        targets.set(id, new WeakRef(target));
        collected.register(target, id);
        return id;
      },
      get(id) { return targets.get(id)?.deref(); },
    };
  }
  const clickGuard = Symbol.for('bloodwright.clickGuard');
  if (previous?.guard) {
    const current = globalThis[clickGuard];
    // The guard is gone once the target got the press, or with the document that the click replaced.
    if (current?.id !== previous.guard) return { count: 1, point: previous.point };
    if (previous.wait) return await current.verdict;
    current.remove();
    return current.result ?? { count: 1, point: previous.point };
  }
  let nodes;
  if (previous) {
    const target = pointerTargets().get(previous.targetId);
    if (!target?.isConnected) return { count: 0 };
    nodes = [target];
  } else {
    try { nodes = select(selectors); }
    catch (error) {
      if (error === needsEngines) return 'bloodwright: needs engines';
      throw error;
    }
  }
  const removed = operation !== 'count' && nodes.length && selectors.find(({ part }) => part?.name.endsWith(':light'));
  if (removed) throw new Error('"' + removed.part.name + '" selector is not supported');
  // As in Playwright, a handle still gives access to an element that was removed, and acts on the parent of a text node.
  if (selectors.at(-1)?.kind === 'element' && !['elements', 'element', 'count'].includes(operation)) {
    const reads = ['read', 'state', 'file-input'].includes(operation);
    if (element.nodeType !== Node.ELEMENT_NODE && readKey !== 'box' && value !== 'stable') {
      if (reads) throw new Error('Node is not queryable.');
      if (operation === 'focus') throw new Error('Node is not an element');
      nodes = [element.parentElement];
    }
    if (!reads && !nodes[0]?.isConnected) throw detached();
  }
  if (operation === 'elements') return nodes;
  if (operation === 'count') return nodes.length;
  if (operation === 'texts') return nodes.map(el => el.textContent ?? '');
  if (operation === 'expect-all') {
    if (value.expression === 'class') return nodes.map(el => el.classList.toString());
    return nodes.map(el => value.useInnerText ? el.innerText : assertionText(el));
  }
  if (operation === 'expect') {
    if (!nodes.length) return { count: 0 };
    const needsRoles = Symbol('needs roles');
    try {
      const result = readElement(nodes.length > 1 ? nodes : nodes[0], value,
        { roles: roleRules ?? plainRoles(needsRoles), visible, textOf: assertionText });
      return value.expression === 'visible' && result.matches ? { ...result, stylesPending: stylesPending(nodes[0]) } : result;
    } catch (error) {
      if (error !== needsRoles) throw error;
      return { needsRoles: true };
    }
  }
  if (operation === 'aria-snapshot') {
    if (!nodes.length || nodes.length > 1 && value.strict) return { count: nodes.length };
    const root = nodes[0];
    const doc = root.ownerDocument;
    const state = ariaRefState(doc);
    const options = { ...value, refState: state };
    const snapshot = roleRules.generateAriaTree(root, options);
    const rendered = roleRules.renderAriaTreeAsJSON(snapshot, options);
    state.info = snapshot.info;
    return { count: 1, ...rendered, baseURI: doc.baseURI, frameId: value.frameId };
  }
  if (operation === 'state') {
    const shown = nodes.length === 1 && visible(nodes[0]);
    return { count: nodes.length, visible: shown, stylesPending: shown && stylesPending(nodes[0]) };
  }
  if (operation === 'element') return nodes.length === 1 ? nodes[0] : nodes.length;
  if (operation === 'file-input') {
    if (nodes.length !== 1) return nodes.length;
    const target = nodes[0].closest('label')?.control ?? nodes[0];
    if (!target.matches('input[type=file]')) throw new Error('Locator does not point to a file input');
    if (value.multiple && !target.multiple && !target.webkitdirectory) {
      throw new Error('Non-multiple file input can only accept a single file');
    }
    if (value.directory && !target.webkitdirectory) throw new Error('File input does not support directories');
    if (value.hasFiles && !value.directory && target.webkitdirectory) {
      throw new Error('File input requires a path to a directory');
    }
    return target;
  }
  if (nodes.length !== 1) return { count: nodes.length };
  let [el] = nodes;
  const doc = el.ownerDocument;
  const view = doc.defaultView;
  if (operation === 'viewport-ratio') {
    const { setTimeout, requestAnimationFrame } = globalThis[Symbol.for('bloodwright.clock')]?.native ?? globalThis;
    const ratio = await new Promise(resolve => {
      const finish = result => {
        observer.disconnect();
        resolve(result);
      };
      const observer = new IntersectionObserver(([entry]) => finish(entry.intersectionRatio));
      observer.observe(el);
      // The observer runs with a frame, which a headless browser may not produce without a request.
      requestAnimationFrame(() => {});
      // A page that renders no frames has no answer yet, and the caller tries again until its timeout.
      setTimeout(() => finish(null), 500);
    });
    return { count: 1, ratio };
  }
  if (operation === 'read') {
    if (readKey === 'elementState') return { count: 1, elementState: await elementState(el, value) };
    if (readKey === 'text') return { count: 1, text: el.textContent };
    if (readKey === 'checked') return { count: 1, checked: checked(el) };
    if (readKey === 'value') return { count: 1, value: el.matches('input,textarea,select') ? el.value : undefined };
    if (readKey === 'attribute') return { count: 1, attribute: value === undefined ? undefined : el.getAttribute(value) };
    if (readKey === 'innerText') {
      if (el.namespaceURI !== 'http://www.w3.org/1999/xhtml') throw new Error('Node is not an HTMLElement');
      return { count: 1, innerText: el.innerText };
    }
    if (readKey === 'innerHTML') return { count: 1, innerHTML: el.innerHTML };
    const bounds = () => {
      if (el.nodeType === Node.TEXT_NODE) {
        const range = doc.createRange();
        range.selectNodeContents(el);
        el = { getClientRects: () => range.getClientRects(), getBoundingClientRect: () => range.getBoundingClientRect(), parent: el.parentElement };
      }
      const source = el.parent ?? el;
      if (!el.getClientRects().length || styleOf(source).visibility !== 'visible' || (frame && !frame.inBox)) return null;
      const { x, y, width, height } = el.getBoundingClientRect();
      const [offsetX, offsetY] = frameOffset(source);
      return { x: x + offsetX, y: y + offsetY, width, height };
    };
    if (readKey === 'box') return { count: 1, box: bounds() };
    return { count: 1, visible: visible(el), enabled: enabled(el), checked: checked(el),
      focused: el.getRootNode().activeElement === el,
      box: bounds(),
      text: textOf(el), innerText: el.innerText ?? textOf(el),
      empty: el.matches('input,textarea') ? el.value === '' : !el.textContent?.trim(),
      value: el.matches('input,textarea,select') ? el.value : undefined,
      attribute: value === undefined ? undefined : el.getAttribute(value) };
  }
  const blocked = reason => ({ count: 1, reason });
  if (operation === 'selectOption') el = el.closest('label')?.control ?? el;
  if (operation === 'focus' || operation === 'blur') {
    el[operation]?.();
    return { count: 1 };
  }
  if (!['hover', 'visible', 'selectText'].includes(operation) && !force && !enabled(el)) return blocked('element disabled');
  if (!force && !visible(el)) return blocked('element not visible');
  if (operation === 'visible') return { count: 1 };
  if (operation === 'selectText') {
    el = controlOf(el);
    if (el.matches('input,textarea')) el.select();
    else {
      const range = doc.createRange();
      range.selectNodeContents(el);
      const selection = view.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    }
    el.focus?.();
    return { count: 1 };
  }
  if (operation === 'selectOption') {
    el = controlOf(el);
    if (el.localName !== 'select') throw new Error('Locator does not point to a select element');
    const remaining = new Set(value);
    const selected = [];
    for (const option of el.options) {
      if (option.disabled || option.closest('optgroup')?.disabled) continue;
      const matches = [...remaining].filter(criteria => Object.entries(criteria).every(([key, expected]) =>
        key === 'valueOrLabel' ? option.value === expected || option.label === expected : option[key] === expected));
      if (!matches.length) continue;
      selected.push(option);
      if (!el.multiple) {
        remaining.clear();
        break;
      }
      for (const criteria of matches) remaining.delete(criteria);
    }
    if (remaining.size) return blocked('matching options not found or disabled');
    el.selectedIndex = -1;
    for (const option of selected) option.selected = true;
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { count: 1, values: selected.map(option => option.value) };
  }
  if (operation === 'fill') {
    if (!el.readOnly && el.matches('input:is([type=color],[type=date],[type=datetime-local],[type=month],[type=range],[type=time],[type=week])')) {
      const probe = el.cloneNode();
      probe.value = value;
      if (probe.value !== value && el.type !== 'range') throw new Error('Invalid value for ' + el.type + ' input: ' + value);
      el.focus();
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { count: 1, assigned: true };
    }
    if (!force && el.readOnly || !(el.isContentEditable || el.matches('textarea, input:not([type]), input:is([type=text],[type=search],[type=url],[type=tel],[type=email],[type=password],[type=number])'))) {
      throw new Error('Locator does not point to an editable text field');
    }
    el.focus();
    if (el.isContentEditable) {
      const range = doc.createRange();
      range.selectNodeContents(el);
      const selection = view.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    } else el.select();
    return { count: 1 };
  }
  if (operation === 'check') {
    if (!el.matches('input:is([type=checkbox],[type=radio]),[role=checkbox],[role=radio],[role=switch]')) {
      throw new Error('Locator does not point to a checkbox or radio button');
    }
    if (checked(el) === value) return { count: 1 };
  }
  function box() {
    const { x, y, width, height } = el.getBoundingClientRect();
    return [x, y, width, height, ...frameOffset(el)];
  }
  const isShadowRoot = node => node.nodeType === Node.DOCUMENT_FRAGMENT_NODE && node.host;
  function elementAtPoint(target, x, y) {
    const roots = [];
    for (let root = target.getRootNode(); isShadowRoot(root); root = root.host.getRootNode()) roots.unshift(root);
    let hit = target.ownerDocument.elementFromPoint(x, y);
    for (const root of roots) {
      if (hit !== root.host) break;
      hit = root.elementsFromPoint(x, y)[0];
    }
    return hit;
  }
  function receivesPointer(hit) {
    for (let node = hit; node; node = node.assignedSlot ?? (isShadowRoot(node) ? node.host : node.parentNode)) {
      if (node === el) return true;
    }
    return false;
  }
  function clickPoint([x, y, width, height]) {
    if (position) return { x: x + el.clientLeft + position.x, y: y + el.clientTop + position.y };
    let left = Math.max(0, x), right = Math.min(view.innerWidth, x + width);
    let top = Math.max(0, y), bottom = Math.min(view.innerHeight, y + height);
    if (left >= right || top >= bottom) return;
    const center = () => ({ x: (left + right) / 2, y: (top + bottom) / 2 });
    const viewportPoint = center();
    if (receivesPointer(elementAtPoint(el, viewportPoint.x, viewportPoint.y))) return viewportPoint;
    for (let parent = el.parentElement; parent && parent !== doc.scrollingElement; parent = parent.parentElement) {
      const { overflowX, overflowY } = styleOf(parent);
      if (overflowX === 'visible' && overflowY === 'visible') continue;
      const rect = parent.getBoundingClientRect();
      const clipX = rect.left + parent.clientLeft, clipY = rect.top + parent.clientTop;
      if (overflowX !== 'visible') {
        left = Math.max(left, clipX);
        right = Math.min(right, clipX + parent.clientWidth);
      }
      if (overflowY !== 'visible') {
        top = Math.max(top, clipY);
        bottom = Math.min(bottom, clipY + parent.clientHeight);
      }
    }
    if (left < right && top < bottom) return center();
  }
  // As in Playwright, `force` skips the checks that wait, and fails at once when there is no point to use.
  function forcedPoint() {
    if (!el.getClientRects().length) throw new Error('Element is not visible');
    const inView = ({ x, y }) => x >= 0 && y >= 0 && x < view.innerWidth && y < view.innerHeight;
    const find = () => {
      if (position) {
        const [x, y] = box();
        return { x: x + el.clientLeft + position.x, y: y + el.clientTop + position.y };
      }
      for (const { left, top, right, bottom } of el.getClientRects()) {
        const x1 = Math.max(0, left), x2 = Math.min(view.innerWidth, right);
        const y1 = Math.max(0, top), y2 = Math.min(view.innerHeight, bottom);
        if (x2 > x1 && y2 > y1 && (x2 - x1) * (y2 - y1) > 0.99) return { x: (x1 + x2) / 2, y: (y1 + y2) / 2 };
      }
    };
    if (scroll !== 'none') {
      el.scrollIntoViewIfNeeded();
      const point = position && find();
      if (point && !inView(point)) view.scrollBy(point.x - view.innerWidth / 2, point.y - view.innerHeight / 2);
    }
    const point = find();
    if (!point || !inView(point)) throw new Error('Element is outside of the viewport');
    const [offsetX, offsetY] = frameOffset(el);
    // The caller adds the offset of the frame itself.
    return { count: 1, point: { x: point.x + offsetX - (frame?.offsetX ?? 0), y: point.y + offsetY - (frame?.offsetY ?? 0) } };
  }
  if (force) return forcedPoint();
  function hitTest(point) {
    if (!point) return blocked('element outside the viewport');
    let { x, y } = point;
    const covered = hit => blocked('element covered by ' + (hit ? '<' + hit.localName + '>' : 'no element')
      + ' at (' + x + ', ' + y + ')');
    const hit = elementAtPoint(el, x, y);
    if (!receivesPointer(hit)) return covered(hit);
    for (const frame of frameChain(el)) {
      const rect = frame.getBoundingClientRect();
      x += rect.left + frame.clientLeft;
      y += rect.top + frame.clientTop;
      const frameHit = elementAtPoint(frame, x, y);
      if (frameHit !== frame) return covered(frameHit);
    }
    return { count: 1, point: { x, y }, localPoint: point };
  }
  const sameBox = (a, b) => a.every((value, index) => value === b[index]);
  const timing = globalThis[Symbol.for('bloodwright.clock')]?.native ?? globalThis;
  const enterInt = () => { if (motionEv) document.dispatchEvent(new Event(motionEv + '_i')); };
  const exitInt = () => { if (motionEv) document.dispatchEvent(new Event(motionEv + '_o')); };
  const internalRaf = cb => { enterInt(); try { return timing.requestAnimationFrame(cb); } finally { exitInt(); } };
  const internalSt = (cb, ms) => { enterInt(); try { return timing.setTimeout(cb, ms); } finally { exitInt(); } };
  const paintOnlyProps = new Set([
    'color', 'background-color',
    'border-color', 'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
    'outline-color',
    'text-decoration', 'text-decoration-line', 'text-decoration-color', 'text-decoration-style', 'text-decoration-thickness',
    'caret-color', 'cursor', 'accent-color',
  ]);
  const hoverAttributes = '[onmousemove],[onmouseenter],[onmouseover],[onmouseleave],[onmouseout],'
    + '[onpointermove],[onpointerenter],[onpointerover],[onpointerleave],[onpointerout]';
  const keyframeMeta = new Set(['offset', 'computedOffset', 'easing', 'composite']);
  // A colour transition cannot move an element or change what is on top of it.
  const isPaintOnlyAnimation = ({ effect }) => {
    const frames = effect?.getKeyframes?.();
    return Boolean(frames?.length) && frames.every(frame => Object.keys(frame).every(key => keyframeMeta.has(key)
      || paintOnlyProps.has(key.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase()))));
  };
  const rootHasAnim = root => {
    if (!root || typeof root.getAnimations !== 'function') return false;
    const anims = root.getAnimations();
    for (let i = 0; i < anims.length; i++) {
      if ((anims[i].playState === 'running' || anims[i].pending) && !isPaintOnlyAnimation(anims[i])) return true;
    }
    return false;
  };
  const hasAnim = node => {
    const seenDocs = new Set();
    let cur = node;
    while (cur && cur.nodeType === 1) {
      const rn = cur.getRootNode ? cur.getRootNode() : cur.ownerDocument;
      if (rn && !seenDocs.has(rn)) { seenDocs.add(rn); if (rootHasAnim(rn)) return true; }
      if (cur.ownerDocument && !seenDocs.has(cur.ownerDocument)) { seenDocs.add(cur.ownerDocument); if (rootHasAnim(cur.ownerDocument)) return true; }
      const next = cur.assignedSlot || cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
      if (next) { cur = next; continue; }
      const cw = cur.ownerDocument && cur.ownerDocument.defaultView;
      cur = (cw && cw !== window.top && cw.frameElement) ? cw.frameElement : null;
    }
    return false;
  };
  const probeDocMotion = doc => {
    if (!motionEv || !doc) return 0;
    const present = new Event(motionEv + '_p', { cancelable: true });
    doc.dispatchEvent(present);
    if (!present.defaultPrevented) return 0;
    if (doc.readyState !== 'complete') return -1;
    if (doc.fonts && doc.fonts.status === 'loading') return -1;
    const ev = new Event(motionEv + '_q', { cancelable: true });
    doc.dispatchEvent(ev);
    return ev.defaultPrevented ? 1 : -1;
  };
  const probeTreeMotion = node => {
    let w = node.ownerDocument && node.ownerDocument.defaultView;
    let sawTracked = false;
    while (w) {
      const st = probeDocMotion(w.document);
      if (st < 0) return -1;
      if (st === 1) sawTracked = true;
      if (w === window.top) break;
      if (!w.frameElement) return -1;
      try { w = w.parent; } catch { return -1; }
    }
    return sawTracked ? 1 : 0;
  };
  const mayRunHoverCode = doc => {
    const probe = new Event(motionEv + '_h', { cancelable: true });
    doc.dispatchEvent(probe);
    return !probe.defaultPrevented;
  };
  // The box comparison above already includes `:hover` styles. With no hover code to run, no moving
  // animation, and no pending page timer or frame, nothing is left that could move the element later.
  const hoverSettled = node => motionEv && !node.ownerDocument.querySelector(hoverAttributes)
    && !mayRunHoverCode(node.ownerDocument) && node.ownerDocument.defaultView === window.top && probeTreeMotion(node) === 1;
  if (previous) {
    if (!sameBox(previous.box, box())) return blocked('element position not stable');
    if (hasAnim(el) || (previous.recheckHover && !hoverSettled(el))) {
      const settled = await new Promise(resolve => {
        const timer = remaining === undefined ? undefined : internalSt(() => {
          timing.cancelAnimationFrame(frame);
          resolve(false);
        }, Math.max(0, remaining));
        let frame = internalRaf(() => {
          const first = box();
          if (!sameBox(previous.box, first)) {
            timing.clearTimeout(timer);
            resolve(false);
            return;
          }
          frame = internalRaf(() => {
            timing.clearTimeout(timer);
            resolve(sameBox(first, box()));
          });
        });
      });
      if (!el.isConnected) return { count: 0 };
      if (!settled) return blocked('element position not stable');
    }
    return hitTest(previous.localPoint);
  }
  let scrolled = false;
  let initial = hitTest(clickPoint(box()));
  if (initial.reason && scroll !== 'none') {
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    scrolled = true;
    initial = hitTest(clickPoint(box()));
  }
  if (initial.reason) return initial;
  const noHoverEffect = (node, hitPoint) => {
    if (!motionEv) return false;
    const hoverProps = ['onmousemove', 'onmouseenter', 'onmouseover', 'onmouseleave', 'onmouseout',
      'onpointermove', 'onpointerenter', 'onpointerover', 'onpointerleave', 'onpointerout'];
    const isPaintOnlyStyle = style => {
      if (!style) return false;
      for (let i = 0; i < style.length; i++) {
        const prop = style[i];
        if (!prop || prop.startsWith('--') || !paintOnlyProps.has(prop)) return false;
      }
      return true;
    };
    const splitTopComma = sel => {
      const parts = [];
      let cur = '', q = '', esc = false, pd = 0, bd = 0;
      for (let i = 0; i < sel.length; i++) {
        const ch = sel[i];
        if (esc) { cur += ch; esc = false; continue; }
        if (ch === '\\') { cur += ch; esc = true; continue; }
        if (q) { cur += ch; if (ch === q) q = ''; continue; }
        if (ch === '"' || ch === "'") { cur += ch; q = ch; continue; }
        if (ch === '(') pd++; else if (ch === ')') pd--;
        else if (ch === '[') bd++; else if (ch === ']') bd--;
        if (pd === 0 && bd === 0 && ch === ',') { parts.push(cur.trim()); cur = ''; continue; }
        cur += ch;
      }
      if (cur.trim()) parts.push(cur.trim());
      return parts;
    };
    const extractHoverHost = sel => {
      let q = '', esc = false, pd = 0, bd = 0, hitIdx = -1;
      for (let i = 0; i < sel.length; i++) {
        const ch = sel[i];
        if (esc) { esc = false; continue; }
        if (ch === '\\') { esc = true; continue; }
        if (q) { if (ch === q) q = ''; continue; }
        if (ch === '"' || ch === "'") { q = ch; continue; }
        if (ch === '(') pd++; else if (ch === ')') pd--;
        else if (ch === '[') bd++; else if (ch === ']') bd--;
        if (ch === ':' && /^:hover(?![a-z0-9_-])/i.test(sel.slice(i))) {
          if (pd !== 0 || bd !== 0 || hitIdx !== -1) return null;
          hitIdx = i;
        }
      }
      if (hitIdx === -1) return '';
      const prefix = sel.slice(0, hitIdx).trim();
      if (!prefix || /[\s>+~]$/.test(prefix)) return '*';
      return prefix;
    };
    const startNode = (hitPoint && node.ownerDocument.elementFromPoint(hitPoint.x, hitPoint.y)) || node;
    const affectedSet = new Set();
    const addChain = el => {
      for (let cur = el; cur && cur.nodeType === 1; ) {
        if (cur.shadowRoot) return false;
        for (let i = 0; i < hoverProps.length; i++) {
          if (cur[hoverProps[i]] != null) return false;
        }
        affectedSet.add(cur);
        cur = cur.assignedSlot || cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
      }
      return true;
    };
    if (!addChain(startNode)) return false;
    const targetDoc = node.ownerDocument;
    if (targetDoc) {
      const prevHovered = targetDoc.querySelectorAll(':hover');
      for (let i = 0; i < prevHovered.length; i++) {
        if (!addChain(prevHovered[i])) return false;
      }
    }
    const affectedNodes = [...affectedSet];
    let w = node.ownerDocument && node.ownerDocument.defaultView;
    let rulesLeft = 400;
    const matchesAnyAffected = hostSel => {
      if (hostSel === '*') return true;
      for (let i = 0; i < affectedNodes.length; i++) {
        try { if (affectedNodes[i].matches(hostSel)) return true; }
        catch { return true; }
      }
      return false;
    };
    const scanSheet = (sheet, isTopDoc, inHoverScope) => {
      if (!sheet) return false;
      let rules;
      try { rules = sheet.cssRules; } catch { return false; }
      return scanRules(rules, isTopDoc, inHoverScope);
    };
    const scanRules = (rules, isTopDoc, inHoverScope) => {
      if (!rules) return true;
      for (let i = 0; i < rules.length; i++) {
        if (--rulesLeft < 0) return false;
        const r = rules[i];
        if (r.type === 3 || ('href' in r && 'styleSheet' in r)) {
          if (!scanSheet(r.styleSheet, isTopDoc, inHoverScope)) return false;
          continue;
        }
        if (('start' in r || 'end' in r) && (/:hover\b/i.test(r.start || '') || /:hover\b/i.test(r.end || ''))) {
          return false;
        }
        if (inHoverScope && r.style && !isPaintOnlyStyle(r.style)) return false;
        const hasNested = Boolean(r.cssRules && r.cssRules.length > 0);
        let childHoverScope = inHoverScope;
        if (r.selectorText && /:hover\b/i.test(r.selectorText)) {
          const selfSafe = isPaintOnlyStyle(r.style);
          if (!selfSafe || hasNested) {
            if (!isTopDoc) return false;
            let matchedHost = false;
            const parts = splitTopComma(r.selectorText);
            for (let p = 0; p < parts.length; p++) {
              if (!/:hover\b/i.test(parts[p])) continue;
              const hostSel = extractHoverHost(parts[p]);
              if (hostSel === null || matchesAnyAffected(hostSel)) { matchedHost = true; break; }
            }
            if (matchedHost) {
              if (!selfSafe) return false;
              childHoverScope = true;
            }
          }
        }
        if (hasNested && !scanRules(r.cssRules, isTopDoc, childHoverScope)) return false;
      }
      return true;
    };
    while (w) {
      const doc = w.document;
      if (!doc) return false;
      const isTargetDoc = (doc === node.ownerDocument);
      if (mayRunHoverCode(doc)) return false;
      for (let i = 0; i < hoverProps.length; i++) {
        const k = hoverProps[i];
        if (w[k] != null || doc[k] != null) return false;
      }
      if (doc.querySelector(hoverAttributes)) return false;
      if (doc.querySelector('template[shadowrootmode]')) return false;
      const sheets = doc.styleSheets;
      if (sheets) {
        for (let i = 0; i < sheets.length; i++) {
          if (!scanSheet(sheets[i], isTargetDoc, false)) return false;
        }
      }
      const adopted = doc.adoptedStyleSheets;
      if (adopted) {
        for (let i = 0; i < adopted.length; i++) {
          if (!scanSheet(adopted[i], isTargetDoc, false)) return false;
        }
      }
      if (w === window.top) break;
      if (!w.frameElement) return false;
      try { w = w.parent; } catch { return false; }
    }
    return true;
  };
  // Checks the target when the press arrives, and keeps the click from the page when something else would get it.
  const guardClick = () => {
    globalThis[clickGuard]?.remove();
    const types = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'auxclick', 'dblclick', 'contextmenu'];
    const windows = [view, ...frameChain(el).map(host => host.ownerDocument.defaultView)];
    const { promise: verdict, resolve } = Promise.withResolvers();
    const current = { id: Math.random().toString(36).slice(2), verdict };
    const listener = event => {
      if (!event.isTrusted) return;
      current.result ??= !el.isConnected ? { count: 0 }
        : event.currentTarget === view ? hitTest({ x: event.clientX, y: event.clientY })
          : blocked('element covered by <' + event.target.localName + '>');
      resolve(current.result);
      if (current.result.point) {
        current.remove();
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    current.remove = () => {
      for (const win of windows) for (const type of types) win.removeEventListener(type, listener, true);
      delete globalThis[clickGuard];
      resolve({ count: 1, point: {} });
    };
    for (const win of windows) for (const type of types) win.addEventListener(type, listener, { capture: true, passive: false });
    globalThis[clickGuard] = current;
    return current.id;
  };
  const finishStability = (stable, fast = false, recheckHover = false) => {
    if (!el.isConnected) return { count: 0 };
    if (!stable) return blocked('element position not stable');
    if (!visible(el)) return blocked('element not visible');
    if (operation !== 'hover' && !enabled(el)) return blocked('element disabled');
    const res = { ...hitTest(clickPoint(stable)), box: stable };
    if (res.point) res.targetId = pointerTargets().remember(el);
    if (fast && res.point && (operation === 'click' || operation === 'check')) {
      res.fastPipeline = true;
    } else if (recheckHover && res.point && operation !== 'hover') {
      res.recheckHover = true;
    }
    if (guard && res.point && !res.fastPipeline) res.guard = guardClick();
    return res;
  };
  const start = box();
  const animBefore = hasAnim(el);
  const treeMotion = probeTreeMotion(el);
  const canFastClick = !frame && view === window && (operation === 'click' || operation === 'check')
    && !scrolled && !animBefore && treeMotion === 1;
  const hoverSafe = canFastClick ? noHoverEffect(el, initial.localPoint) : false;
  const hoverGuardRejected = canFastClick && !hoverSafe;
  const stable = await new Promise(resolve => {
    const timer = remaining === undefined ? undefined : internalSt(() => {
      timing.cancelAnimationFrame(frame);
      resolve();
    }, Math.max(0, remaining));
    const settle = (before, after) => {
      timing.clearTimeout(timer);
      resolve(sameBox(before, after) ? after : undefined);
    };
    let frame = internalRaf(() => {
      const first = box();
      frame = internalRaf(() => settle(first, box()));
      if (!canFastClick || !sameBox(start, first)) return;
      // The second frame is not needed on a page with nothing pending that could move the element. Resize and
      // intersection observers run last in a frame, so this one tells when the page's own have run.
      new IntersectionObserver((_, observer) => {
        observer.disconnect();
        internalSt(() => {
          if (!sameBox(first, box()) || hasAnim(el) || probeTreeMotion(el) !== 1) return;
          timing.cancelAnimationFrame(frame);
          settle(start, first);
        }, 0);
      }).observe(el);
    });
  });
  return finishStability(stable, canFastClick && hoverSafe, hoverGuardRejected);
}

function textQuery(value, exact = false) {
  return value instanceof RegExp ? { pattern: value.source, flags: value.flags } : { text: normalize(value), exact };
}

const builtInEngines = new Set([
  'css', 'css:light', 'xpath', 'xpath:light', 'text', 'text:light', 'id', 'id:light', 'data-testid', 'data-testid:light',
  'data-test-id', 'data-test-id:light', 'data-test', 'data-test:light', 'nth', 'visible', 'role', 'internal:control', 'internal:has',
  'internal:has-not', 'internal:has-text', 'internal:has-not-text', 'internal:and', 'internal:or', 'internal:chain',
  'internal:attr', 'internal:label', 'internal:text', 'internal:role', 'internal:testid', 'internal:describe', 'aria-ref',
]);
const customEngines = new Map();
let testIdAttribute = 'data-testid';
/** Playwright's `selectors`: the custom engines and test ID attribute of every page in this process. */
export const selectors = {
  async register(name, script, { contentScript = false } = {}) {
    if (customEngines.has(name)) throw new Error('selectors.register: "' + name + '" selector engine has been already registered');
    if (!/^[a-zA-Z_0-9-]+$/.test(name)) throw new Error('Selector engine name may only contain [a-zA-Z0-9_] characters');
    if (builtInEngines.has(name) || name === 'zs') throw new Error('"' + name + '" is a predefined selector engine');
    const source = typeof script === 'function' ? scriptSource(script) : typeof script === 'string' ? script
      : script.content ?? await readFile(script.path, 'utf8');
    customEngines.set(name, { source, contentScript });
  },
  setTestIdAttribute(name) { testIdAttribute = name; },
};

/** Installs the engines on the inspector function that `this` is. */
const installEngines = () => 'function () { const engines = ' + enginesSource + ';'
  + 'const ariaRefState = ' + ariaRefState + ';'
  + 'engines.register("aria-ref", { queryAll(root, ref) { const doc = root.ownerDocument ?? root;'
  + 'const element = ariaRefState(doc).info.get(ref)?.element; return element?.isConnected ? [element] : []; } });'
  + [...customEngines].map(([name, { source }]) => 'engines.register(' + JSON.stringify(name) + ', ' + source + '\n);').join('')
  + 'engines.count = ' + customEngines.size + '; this.engines = engines; }';

// Browser CSS reads these the same way as Playwright's own CSS engine does.
const nativeFunctions = new Set(['not', 'is', 'where', 'has']);
const isNative = list => list.every(({ simples }) => simples.every(({ selector }) => selector.functions.every(({ name, args }) =>
  nativeFunctions.has(name) && args.length > 0 && args.every(arg => typeof arg === 'object' && isNative([arg])))));

function selectorError(steps) {
  // Steps with an id lead to the `Frame` that the selector belongs to, and are not part of the selector.
  steps = steps.slice(rootLength(steps));
  if (steps[0]?.kind === 'element' && steps[1]?.kind === 'anyFrame') steps = steps.slice(1);
  if (steps[0]?.kind === 'anyFrame') {
    steps = steps.slice(1);
    if (!steps.length) return new Error('Selector cannot be empty after frameLocator(), while parsing selector internal:control=any-frame');
  }
  const lastFrame = steps.findLastIndex(({ kind }) => kind === 'frame');
  if (steps[0]?.kind === 'frame') return new Error('Selector cannot start with entering frame, select the iframe first');
  if (lastFrame !== -1 && lastFrame === steps.length - 1) return new Error('Selector cannot end with entering frame');
  if (steps.slice(0, lastFrame + 1).some(({ capture }) => capture)) {
    return new Error('Can not capture the selector before diving into the frame. Only use * after the last frame has been selected');
  }
  if (steps.filter(({ capture }) => capture).length > 1) return new Error('Only one of the selectors can capture using * modifier');
  for (const { kind, query, names = [] } of steps) {
    if (kind === 'invalid') return query;
    if (kind === 'anyFrame') return new Error('"any-frame" is only allowed as the first selector token, while parsing selector ' + query);
    const unknown = names.find(name => !builtInEngines.has(name) && !customEngines.has(name));
    if (unknown !== undefined) return new Error('Unknown engine "' + unknown + '" while parsing selector ' + query);
    if (!Array.isArray(query)) continue;
    if (query.some(step => step.kind === 'anyFrame')) return new Error('frameLocator() is not allowed inside composite locators');
    if (query.some(step => step.kind === 'frame')) return new Error('Frame locators are not allowed inside composite locators');
    const nested = selectorError(query);
    if (nested) return nested;
  }
}
const inMainWorld = steps => steps.some(({ query, names = [] }) => Array.isArray(query) ? inMainWorld(query)
  : names.some(name => name === 'aria-ref' || customEngines.get(name)?.contentScript === false));
const frameRef = steps => steps[0]?.part?.name === 'aria-ref' && /^f\d+e\d+$/.test(steps[0].part.body);

/** Applies the locateOnlyVisible option: hidden elements are dropped before nth() and from the result. */
function onlyVisible(selectors, result = true) {
  const visible = { kind: 'visible' };
  const alreadyRestricted = step => step?.kind === 'nth' || step?.kind === 'visible'
    || (step?.kind === 'engine' && step.part.name === 'visible');
  return [
    ...selectors.flatMap((selector, i) => {
      if (selector.kind === 'nth') return alreadyRestricted(selectors[i - 1]) ? [selector] : [visible, selector];
      return [Array.isArray(selector.query) ? { ...selector, query: onlyVisible(selector.query, false) } : selector];
    }),
    ...(result && !alreadyRestricted(selectors.at(-1)) ? [visible] : []),
  ];
}

// A Playwright selector string as runner selector steps. As in Playwright, a bad selector fails when it is used.
function compileSelector(selector) {
  if (typeof selector !== 'string') throw new TypeError('Selector must be a string');
  let parsed;
  try { parsed = parseSelector(selector); } catch (error) { return [{ kind: 'invalid', query: error }]; }
  return parsed.parts.map((part, index) => {
    const capture = parsed.capture === index || undefined;
    const names = [];
    visitAllSelectorParts({ parts: [part] }, ({ name }) => names.push(name));
    if (part.name === 'nth' && /^-?\d+$/.test(part.body)) return { kind: 'nth', index: Number(part.body), capture };
    if (part.name === 'internal:control' && part.body === 'enter-frame') return { kind: 'frame' };
    if (part.name === 'internal:control' && part.body === 'any-frame') {
      return { kind: 'anyFrame', query: selector };
    }
    if (part.name !== 'css') return { kind: 'engine', part, names, query: selector, capture };
    const [{ simples }] = part.body;
    const plain = part.body.length === 1 && simples.length === 1 && !simples[0].selector.functions.length;
    return { kind: 'css', query: part.source, capture, ...(!plain && { part, native: isNative(part.body) }) };
  });
}

const attributeValue = (value, exact) => {
  if (typeof value === 'string') return '"' + value.replace(/["\\]/g, '\\$&') + '"' + (exact ? 's' : 'i');
  return value.unicode || value.unicodeSets ? String(value)
    : String(value).replace(/(^|[^\\])(\\\\)*(["'`])/g, '$1$2\\$3').replace(/>>/g, '\\>\\>');
};

function roleSelector(role, { exact, includeHidden, name, description, ...options } = {}) {
  const text = value => value === undefined ? undefined : attributeValue(value, exact);
  const attributes = { ...options, 'include-hidden': includeHidden, name: text(name), description: text(description) };
  return 'internal:role=' + role + ['checked', 'disabled', 'selected', 'expanded', 'include-hidden', 'level', 'name', 'description', 'pressed']
    .filter(key => attributes[key] !== undefined).map(key => '[' + key + '=' + attributes[key] + ']').join('');
}

const buttonBits = { left: 1, right: 2, middle: 4 };

class Touchscreen {
  #page;
  constructor(page) { this.#page = page; }

  async tap(x, y) {
    for (const [name, value] of Object.entries({ x, y })) {
      if (typeof value !== 'number') throw new Error(`touchscreen.tap: ${name}: expected float, got ${value === null ? 'null' : typeof value}`);
    }
    if (!this.#page.options.hasTouch) throw new Error('touchscreen.tap: hasTouch must be enabled on the browser context before using the touchscreen.');
    const { modifiers } = this.#page;
    await this.#page.sendBatch([
      ['Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }], modifiers }],
      ['Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [], modifiers }],
    ]);
  }
}

class Mouse {
  #x = 0;
  #y = 0;
  #buttons = 0;
  #drag;

  constructor(page) {
    this.page = page;
    this.#drag = new Drag(page);
  }

  #dispatch(type, params) {
    return this.page.send('Input.dispatchMouseEvent', { x: this.#x, y: this.#y, type, buttons: this.#buttons,
      ...params, modifiers: params?.modifiers ?? this.page.modifiers });
  }

  async move(x, y, { steps = 1, modifiers } = {}) {
    const fromX = this.#x, fromY = this.#y;
    const button = Object.keys(buttonBits).find(name => this.#buttons & buttonBits[name]) ?? 'none';
    for (let step = 1; step <= steps; step++) {
      this.#x = fromX + (x - fromX) * step / steps;
      this.#y = fromY + (y - fromY) * step / steps;
      const move = () => this.#dispatch('mouseMoved', { button, modifiers });
      await (this.#buttons & buttonBits.left ? this.#drag.move(this.#x, this.#y, modifiers ?? this.page.modifiers, move) : move());
    }
  }

  async down({ button = 'left', clickCount = 1, modifiers } = {}) {
    this.#buttons |= buttonBits[button];
    if (!this.#drag.active) await this.#dispatch('mousePressed', { button, clickCount, modifiers });
  }

  async up({ button = 'left', clickCount = 1, modifiers } = {}) {
    this.#buttons &= ~buttonBits[button];
    if (this.#drag.active) await this.#drag.drop(modifiers ?? this.page.modifiers);
    else await this.#dispatch('mouseReleased', { button, clickCount, modifiers });
  }

  async click(x, y, { button, clickCount = 1, delay: hold = 0, fastPipeline = false, modifiers = this.page.modifiers } = {}) {
    const btn = button === undefined ? 'left' : button;
    if (!hold && (clickCount === 1 || (fastPipeline && clickCount === 2)) && Object.hasOwn(buttonBits, btn)) {
      const moveBtn = Object.keys(buttonBits).find(name => this.#buttons & buttonBits[name]) ?? 'none';
      let buttons = this.#buttons;
      const cmds = [
        ['Input.dispatchMouseEvent', { x, y, type: 'mouseMoved', buttons, button: moveBtn, modifiers }],
      ];
      for (let count = 1; count <= clickCount; count++) {
        buttons |= buttonBits[btn];
        cmds.push(['Input.dispatchMouseEvent', { x, y, type: 'mousePressed', buttons, button: btn, clickCount: count, modifiers }]);
        buttons &= ~buttonBits[btn];
        cmds.push(['Input.dispatchMouseEvent', { x, y, type: 'mouseReleased', buttons, button: btn, clickCount: count, modifiers }]);
      }
      await this.page.sendBatch(cmds);
      this.#x = x;
      this.#y = y;
      this.#buttons = buttons;
      return;
    }
    await this.move(x, y, { modifiers });
    for (let count = 1; count <= clickCount; count++) {
      await this.down({ button, clickCount: count, modifiers });
      if (hold) await delay(hold, undefined, { signal: this.page.signal });
      await this.up({ button, clickCount: count, modifiers });
    }
  }

  async downUp({ button = 'left', clickCount = 1, modifiers = this.page.modifiers } = {}) {
    let buttons = this.#buttons | buttonBits[button];
    const downParams = { x: this.#x, y: this.#y, type: 'mousePressed', buttons, button, clickCount, modifiers };
    buttons &= ~buttonBits[button];
    const upParams = { x: this.#x, y: this.#y, type: 'mouseReleased', buttons, button, clickCount, modifiers };
    await this.page.sendBatch([
      ['Input.dispatchMouseEvent', downParams],
      ['Input.dispatchMouseEvent', upParams],
    ]);
    this.#buttons = buttons;
  }

  dblclick(x, y, options) { return this.click(x, y, { ...options, clickCount: 2 }); }
  wheel(deltaX, deltaY) { return this.#dispatch('mouseWheel', { deltaX, deltaY }); }
  /** Ends a drag without a drop. Resolves with false when nothing is dragged. */
  async cancelDrag() {
    if (!this.#drag.active) return false;
    await this.#drag.cancel();
    return true;
  }
  hasPressedButtons() { return this.#buttons !== 0; }
}

const scriptSource = (fn, arg) => typeof fn === 'function'
  ? functionSource(fn) + '(' + argumentSource(encodeArgument(arg)) + ')' : fn;

export async function initScriptSource(script, arg) {
  if (typeof script === 'object') script = script.content ?? await readFile(script.path, 'utf8');
  return scriptSource(script, arg);
}

/** Calls a function with an object that `Page.inspect()` or a handle returned. */
export function callElement(page, { objectId, sessionId, frameId }, fn, arg, byValue = true) {
  const frame = page.frameById(frameId);
  const handle = createHandle(page, frame, sessionId, { type: 'object', objectId });
  return byValue ? handle.evaluate(fn, arg) : handle.evaluateHandle(fn, arg);
}

async function setFiles(page, files, getElement, release = true) {
  const items = Array.isArray(files) ? files : [files];
  let paths, payloads, directory = false;
  if (items.length > 0 && items.every(item => typeof item === 'string')) {
    paths = items.map(item => resolve(item));
    const entries = await Promise.all(paths.map(path => stat(path)));
    directory = entries.some(entry => entry.isDirectory());
    if (directory && paths.length > 1) throw new Error('Expected a single directory path');
    if (page.remoteFiles && !directory) {
      if (entries.reduce((total, { size }) => total + size, 0) >= 50 * 1024 * 1024) {
        throw new Error('Cannot transfer files larger than 50Mb to a browser not co-located with the server');
      }
      payloads = await Promise.all(paths.map(async (path, i) => ({
        name: basename(path), mimeType: mimeType(path),
        base64: await readFile(path, 'base64'), lastModified: entries[i].mtimeMs,
      })));
      paths = undefined;
    }
  } else {
    payloads = items.map(item => {
      if (typeof item?.name !== 'string' || typeof item.mimeType !== 'string' || !Buffer.isBuffer(item.buffer)) {
        throw new TypeError('Expected file paths or file payloads with name, mimeType, and buffer');
      }
      return { name: item.name, mimeType: item.mimeType, base64: item.buffer.toString('base64') };
    });
  }
  const target = await getElement({ hasFiles: items.length > 0, multiple: items.length > 1, directory });
  const { objectId, sessionId } = target;
  try {
    if (paths) await page.sendTo(sessionId, 'DOM.setFileInputFiles', { files: paths, objectId });
    else await callElement(page, target, (input, payloads) => {
      const transfer = new DataTransfer();
      for (const { name, mimeType, base64, lastModified } of payloads) {
        const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
        transfer.items.add(new File([bytes], name, { type: mimeType, ...lastModified === undefined ? {} : { lastModified } }));
      }
      input.files = transfer.files;
      input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, payloads);
  } finally {
    if (release) await page.release(objectId, sessionId);
  }
}

/** Files to drop. Unlike an input, a drop target gets their content from the runner. */
function dropPayloads(files) {
  return Promise.all((Array.isArray(files) ? files : [files]).map(async file => {
    if (typeof file !== 'string') {
      const { name, mimeType: type, buffer } = file;
      if (typeof name !== 'string' || !Buffer.isBuffer(buffer)) throw new TypeError('Expected file paths or file payloads with name, mimeType, and buffer');
      return { name, type: type || 'application/octet-stream', base64: buffer.toString('base64') };
    }
    const entry = await stat(file);
    if (entry.isDirectory()) throw new Error('Dropping a directory is not supported \u2014 pass individual files.');
    return { name: basename(file), type: mimeType(file), base64: (await readFile(file)).toString('base64'), lastModified: entry.mtimeMs };
  }));
}

// Runs in the page. Returns whether the element accepted the drop.
function dropInPage(element, { payloads, entries, point }) {
  const dataTransfer = new DataTransfer();
  for (const { name, type, base64, lastModified } of payloads) {
    const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
    dataTransfer.items.add(new File([bytes], name, { type, lastModified }));
  }
  for (const [type, value] of entries) dataTransfer.setData(type, value);
  const dispatch = type => element.dispatchEvent(new DragEvent(type, {
    bubbles: true, cancelable: true, composed: true, clientX: point.x, clientY: point.y, dataTransfer,
  }));
  dispatch('dragenter');
  const accepted = !dispatch('dragover');
  dispatch(accepted ? 'drop' : 'dragleave');
  return accepted;
}

export function checkHeaders(headers) {
  const entries = Object.entries(headers).filter(([, value]) => value !== undefined);
  for (const [name, value] of entries) {
    if (typeof value !== 'string') throw new Error(`Expected value of header "${name}" to be String, but "${typeof value}" is found.`);
  }
  return Object.fromEntries(entries);
}

/** The inspector, with the role rules that only some assertions need. */
export const inspectorSource = roleRules => `(() => {
  const inspect = ${inspect}, readElement = ${readElement}, plainRoles = ${plainRoles}, roleRules = ${roleRules};
  const ariaRefState = ${ariaRefState};
  const run = (args, element) => inspect({ ...args, roleRules, readElement, plainRoles, ariaRefState }, element);
  return Object.defineProperty(run, 'engines', { set(engines) { inspect.engines = engines; } });
})()`;
const inspectSource = inspectorSource();
const needsEngines = 'bloodwright: needs engines';
const isoInspectorSource = "if(typeof location!=='undefined'&&location.href==='about:blank'){}else{globalThis.__bwInspect=" + inspectSource + ';}';
const defaultInspector = { name: '__bwInspect', script: inspectSource };
const snapshotInspector = { name: '__bwAriaSnapshot', script: inspectorSource(`(${roleUtils})()`) };
const snapshotRoot = 'body,frameset,:root:not(html)';
const documentSnapshot = compileSelector(snapshotRoot);
let renderAriaYaml;
const renderSnapshot = (json, asJSON) => asJSON ? json : (renderAriaYaml ??= roleUtils().renderAriaSnapshotAsYaml)(json);

async function captureAriaSnapshot(page, selectors, label, { mode = 'default', depth, boxes, timeout = page.options.timeout, signal } = {}) {
  if (mode !== 'default' && mode !== 'ai') throw new Error('mode: expected one of (ai|default)');
  if (depth !== undefined && typeof depth !== 'number') throw new TypeError('depth: expected number');
  if (boxes !== undefined && typeof boxes !== 'boolean') throw new TypeError('boxes: expected boolean');
  if (signal?.aborted) throw abortError(signal, 'The operation was aborted');
  const signals = [page.closedSignal, page.signal, signal].filter(Boolean);
  const combined = AbortSignal.any(signals);

  async function snapshot(selectors, strict, depth) {
    const { count, json, iframeDepths, baseURI, frameId } = await page.inspect({
      selectors, operation: 'aria-snapshot', value: { mode, depth, boxes, strict },
    }, { source: snapshotInspector, userGesture: false, useMainWorld: true });
    combined.throwIfAborted();
    if (count > 1) throw new Error('strict mode violation: locator resolved to ' + count + ' elements');
    if (!count) return;
    const path = page.frameById(frameId).path();
    async function merge(node) {
      if (typeof node === 'string') return;
      if (node.role === 'iframe' && node.ref && Object.hasOwn(iframeDepths, node.ref)) {
        const selection = compileSelector(`aria-ref=${node.ref} >> internal:control=enter-frame >> ${snapshotRoot}`);
        const childDepth = depth ? depth - iframeDepths[node.ref] - 1 : undefined;
        const child = await snapshot([...path, ...selection], false, childDepth).catch(() => undefined);
        if (child) {
          node.baseURI = child.baseURI;
          if (child.json.length) {
            delete node.text;
            node.children = child.json;
          }
        }
      } else if (node.children) await Promise.all(node.children.map(merge));
    }
    if (mode === 'ai') await Promise.all(json.map(merge));
    return { json, baseURI };
  }

  const { promise: aborted, reject } = Promise.withResolvers();
  const onAbort = () => reject(combined.reason);
  combined.addEventListener('abort', onAbort, { once: true });
  try {
    const pending = poll(async remaining => {
      if (mode !== 'ai' && selectors && page.hasLocatorHandlers) await page.runLocatorHandlers(remaining);
      const result = await unlessNavigated(() => snapshot(selectors ?? documentSnapshot, Boolean(selectors), depth));
      if (!result && selectors && mode === 'ai') throw new Error(`Selector "${label}" does not match any element`);
      return result;
    }, timeout, () => 'Timed out waiting for ' + label, combined);
    const result = await Promise.race([pending, aborted]);
    return result.json;
  } catch (error) {
    throw signal?.aborted ? abortError(signal) : error;
  } finally {
    combined.removeEventListener('abort', onAbort);
  }
}
const callInspector = 'function (args) { return (0, this)(args); }';

function mediaParams({ media, colorScheme, reducedMotion, forcedColors, contrast }) {
  return {
    media: media ?? '',
    features: [
      { name: 'prefers-color-scheme', value: colorScheme ?? '' },
      { name: 'prefers-reduced-motion', value: reducedMotion ?? '' },
      { name: 'forced-colors', value: forcedColors ?? '' },
      { name: 'prefers-contrast', value: contrast ?? '' },
    ],
  };
}

const contextMedia = ({ colorScheme, reducedMotion, forcedColors, contrast }) =>
  Object.fromEntries(Object.entries({ colorScheme, reducedMotion, forcedColors, contrast }).filter(([, value]) => value !== undefined));

const conditions = offline => ({ offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
const pageConditions = offline => ['Network.emulateNetworkConditions', conditions(offline)];
const workerConditions = offline => ['Network.emulateNetworkConditionsByRule',
  { matchedNetworkConditions: [{ urlPattern: '', ...conditions(offline) }] }];

const blockServiceWorkers = `if (self.ServiceWorkerContainer) ServiceWorkerContainer.prototype.register = async () => {
  console.warn('Service Worker registration blocked by Playwright');
};`;

export class DownloadStore {
  #directory;
  #enabled;
  #pending = new Map();
  #files = [];

  constructor(client, browserContextId, pages, { acceptDownloads = true, downloadsPath, remote } = {}) {
    this.remote = remote;
    this.accept = acceptDownloads;
    this.downloadsPath = downloadsPath;
    this.client = client;
    this.browserContextId = browserContextId;
    this.pages = pages;
  }

  #event = ({ method, params }) => {
    if (method === 'Browser.downloadWillBegin') {
      const page = this.pages().find(page => page.sessionInfo().frameId === params.frameId);
      if (!page) return;
      const { guid, url, suggestedFilename } = params;
      const { promise, resolve } = Promise.withResolvers();
      this.#pending.set(guid, resolve);
      const file = join(this.#directory, guid);
      this.#files.push(file);
      let deleted = false;
      const path = async () => {
        const failure = await promise;
        if (failure) throw new Error(failure);
        return file;
      };
      const readable = async () => {
        if (deleted) throw new Error(closedMessage());
        await path();
        if (this.remote && !existsSync(file)) {
          throw new Error('The browser saved this download on another machine, and bloodwright cannot copy it from there');
        }
        return file;
      };
      const denied = 'Pass { acceptDownloads: true } when you are creating your browser context.';
      const refuse = async () => { throw new Error(denied); };
      const cancel = async () => {
        await this.client.send('Browser.cancelDownload', { guid, browserContextId: this.browserContextId });
      };
      page.announce('download', {
        page: () => page, url: () => url, suggestedFilename: () => suggestedFilename,
        ...(this.accept ? {
          failure: () => promise,
          path: this.remote
            ? async () => { throw new Error('Path is not available when connecting remotely. Use saveAs() to save a local copy.'); }
            : path,
          async saveAs(destination) {
            const source = await readable();
            await mkdir(dirname(destination), { recursive: true });
            await copyFile(source, destination);
          },
          createReadStream: async () => createReadStream(await readable()),
          cancel,
          async delete() {
            await path();
            deleted = true;
            await rm(file, { force: true });
          },
        } : {
          path: refuse, failure: async () => denied, saveAs: refuse, createReadStream: refuse, cancel, async delete() {},
        }),
      });
    } else if (method === 'Browser.downloadProgress' && params.state !== 'inProgress') {
      this.#pending.get(params.guid)?.(params.state === 'completed' ? null : params.state);
      this.#pending.delete(params.guid);
    }
  };

  enable() {
    if (!this.#enabled) {
      if (this.downloadsPath) mkdirSync(this.#directory = resolve(this.downloadsPath), { recursive: true });
      else this.#directory = mkdtempSync(join(tmpdir(), 'bloodwright-download-'));
      this.client.on('event', this.#event);
      this.#enabled = this.client.send('Browser.setDownloadBehavior', {
        browserContextId: this.browserContextId, behavior: this.accept ? 'allowAndName' : 'deny',
        downloadPath: this.accept ? this.#directory : undefined, eventsEnabled: true,
      });
    }
    return this.#enabled;
  }

  async close() {
    if (!this.#directory) return;
    this.client.off('event', this.#event);
    for (const resolve of this.#pending.values()) resolve('Browser context closed');
    this.#pending.clear();
    if (this.downloadsPath) await Promise.all(this.#files.map(file => rm(file, { force: true })));
    else await rm(this.#directory, { recursive: true, force: true });
  }
}

export class Page extends DirectPage {
  get request() { return this.context().request; }

  #clock;
  #closeContext;
  #geolocation;
  #inspectors = new Map();
  #viewport;
  #motionEv = '_m' + randomBytes(5).toString('hex');
  #motionPromise;
  #reads = new Set();
  #tainted = false;
  #isoWorld = '__bw_iso_' + randomBytes(5).toString('hex');
  #isoInstalled = false;
  #isoContextId;
  #enginesContextId;
  #isoCreating;
  #frameContexts = new Map();
  #childFrames = new Map();
  #nextAriaFrame = 1;
  #mainAriaFrame = 0;
  #lastMainFrameURL;
  #ariaFrames = new WeakMap();
  #childRuntimeEnabled = new Set();
  #network;
  #requests = new Map();
  #traffic = new PageNetwork(this, (...args) => this.announce(...args));
  #messages = new PageMessages(this, (...args) => this.announce(...args));
  #workers = new Map();
  #dialog;
  #enabledEvents = new Map();
  #networkLoader;
  #startedLoader;
  #domContentLoaded = false;
  #lastNetworkActivity = performance.now();
  #networkIdle = false;
  #extraHeaders;
  #earlyRequests = new Set();
  #sentHeaders;
  #offline = false;
  #opener;
  #coverage;
  #picker;
  #bindings = new Map();
  #documentScripts = new Set();
  #locatorHandlers = new Set();
  #locatorHandlerRun;
  #screencast;

  constructor(client, targetId, options, getScope, contextRoutes) {
    super(client, targetId);
    // A page default overrides the context's, which may change later.
    this.options = Object.create(options);
    this.getScope = getScope;
    this.webSockets = new PageWebSockets(this);
    this.routing = new PageRoutes(this, contextRoutes, (method, params) => this.#earlyRequests.has(params?.requestId)
      ? client.send(method, params) : super.send(method, params));
    this.mouse = new Mouse(this);
    this.touchscreen = new Touchscreen(this);
    this.#clock = new Clock(this, (fn, arg) => this.#addInitScript(scriptSource(fn, arg)));
    this.media = {};
    manageListeners(this);
    this.on('newListener', event => this.#listenerAdded(event));
    this.on('removeListener', event => this.#listenerRemoved(event));
    this.on('protocol', (method, params) => {
      if (method === 'Runtime.executionContextCreated') {
        const ctx = params?.context;
        if (ctx?.auxData?.isDefault && ctx.auxData.frameId) {
          this.#frameContexts.set(ctx.auxData.frameId, ctx.id);
        }
        if (ctx?.name === this.#isoWorld && ctx.auxData?.isDefault === false
            && ctx.auxData?.frameId === this.sessionInfo().frameId) {
          this.#isoContextId = ctx.id;
        }
      } else if (method === 'Runtime.executionContextDestroyed') {
        for (const [frameId, id] of this.#frameContexts) {
          if (id === params?.executionContextId) this.#frameContexts.delete(frameId);
        }
        if (params?.executionContextId === this.#isoContextId) {
          this.#isoContextId = undefined;
          this.#isoCreating = undefined;
        }
      } else if (method === 'Runtime.executionContextsCleared') {
        this.#frameContexts.clear();
        this.#dropInspectors();
        this.#isoContextId = undefined;
        this.#isoCreating = undefined;
      } else if (method === 'Page.frameNavigated' && !params.frame.parentId) {
        this.#domContentLoaded = false;
        this.#dropInspectors();
      }
      this.#trackFrames(method, params);
      if (method === 'Page.lifecycleEvent' && params.name === 'init') {
        const main = params.frameId === this.sessionInfo().frameId;
        for (const [id, request] of this.#requests) {
          if ((main || request.frameId === params.frameId) && request.loaderId !== params.loaderId) this.#requests.delete(id);
        }
        if (main) {
          this.#networkLoader = params.loaderId;
          this.#resetNetworkIdle();
        }
      } else if (method === 'Network.requestWillBeSent') {
        const { requestId, frameId, loaderId, type, request } = params;
        const stale = frameId === this.sessionInfo().frameId && loaderId && this.#networkLoader
          && loaderId !== this.#networkLoader && type !== 'Document';
        if (!stale) {
          if (!this.#requests.size && performance.now() - this.#lastNetworkActivity >= 500) this.#networkIdle = true;
          this.#requests.set(requestId, { frameId, loaderId, script: type === 'Script' ? request.url : undefined });
        }
      } else if (method === 'Page.frameDetached') {
        this.#frameContexts.delete(params.frameId);
        let removed = false;
        for (const [id, request] of this.#requests) {
          if (request.frameId === params.frameId) removed = this.#requests.delete(id) || removed;
        }
        if (removed && !this.#requests.size) this.#lastNetworkActivity = performance.now();
      }
      if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
        if (this.#requests.delete(params.requestId) && !this.#requests.size) this.#lastNetworkActivity = performance.now();
      }
      this.#observe(method, params);
      if (method === 'Runtime.bindingCalled') this.#bindingCalled(params);
      if (method === 'Page.loadEventFired') this.announce('load', this, { contextEvent: 'pageload' });
      else if (method === 'Page.domContentEventFired') {
        this.#domContentLoaded = true;
        this.emit('domcontentloaded', this);
      }
      else if (method === 'Inspector.targetCrashed') this.emit('crash', this);
      else if (method === 'Page.javascriptDialogOpening') this.#openDialog(params);
      else if (method === 'Page.javascriptDialogClosed') this.#closeDialog();
      else if (method === 'Page.fileChooserOpened' && params.backendNodeId !== undefined) void this.#fileChooser(params);
    });
    this.on('frameprotocol', (method, params, sessionId) => {
      this.#trackFrames(method, params);
      this.#observe(method, params, sessionId);
      if (method === 'Runtime.bindingCalled') this.#bindingCalled(params, sessionId);
      if (method === 'Page.javascriptDialogOpening') this.#openDialog(params, sessionId);
    });
    this.on('workerprotocol', (method, params, sessionId) => {
      const worker = this.#workers.get(sessionId);
      if (!worker) return;
      if (method === 'Inspector.workerScriptLoaded') worker.started();
      this.#observe(method, params, sessionId, worker);
    });
    const { down } = this.keyboard;
    const cancelsDrag = async key => key === 'Escape' && await this.mouse.cancelDrag();
    Object.assign(this.keyboard, {
      down: async key => { if (!await cancelsDrag(key)) await down(key); },
      press: async (key, options) => { if (!await cancelsDrag(key)) await this.pressKey(key, options); },
      insertText: text => this.#insertText(text),
      type: async (text, { delay: pause = 0, signal = this.signal } = {}) => {
        for (const char of text) {
          signal?.throwIfAborted();
          await this.pressKey(char === '\n' ? 'Enter' : char === '\t' ? 'Tab' : char, { delay: pause, signal });
        }
      },
    });
  }

  #observe(method, params, sessionId, worker) {
    this.#traffic.onProtocol(method, params, sessionId, worker);
    this.#messages.onProtocol(method, params, sessionId, worker);
  }

  /** Emits an event on the page and its context, in Playwright's order. */
  announce(event, value, { contextEvent = event, contextValue = value, pageFirst = false } = {}) {
    const context = this.context?.();
    const handled = pageFirst && this.emit(event, value);
    const inContext = context?.emit(contextEvent, contextValue) ?? false;
    return (pageFirst ? handled : this.emit(event, value)) || inContext;
  }

  #openDialog({ type, message, defaultPrompt }, sessionId) {
    const answer = async (verb, params) => {
      if (this.#dialog?.value !== dialog || this.#dialog.handled) throw new Error(`Cannot ${verb} dialog which is already handled!`);
      this.#dialog.handled = true;
      await this.sendTo(sessionId, 'Page.handleJavaScriptDialog', params);
      this.#closeDialog();
    };
    const dialog = {
      page: () => this, type: () => type, message: () => message, defaultValue: () => defaultPrompt ?? '',
      accept: promptText => answer('accept', { accept: true, promptText }),
      dismiss: () => answer('dismiss', { accept: false }),
    };
    this.#dialog = { value: dialog, handled: false };
    if (!this.announce('dialog', dialog)) {
      void (type === 'beforeunload' ? dialog.accept() : dialog.dismiss()).catch(() => {});
    }
  }

  #closeDialog() {
    const dialog = this.#dialog?.value;
    this.#dialog = undefined;
    if (dialog) this.announce('dialogclosed', dialog);
  }

  mainFrameNavigated(frame) { this.announce('framenavigated', frame); }

  // #openDialog answers the dialogs that nobody listens for.
  handlesDialogs() { return true; }

  /** Chrome holds back a service worker's script until the context is ready for it only when the page attaches to it too. */
  targetFilter() { return [{ type: 'iframe' }, { type: 'worker' }, { type: 'service_worker' }]; }
  workers() { return [...this.#workers.values()]; }

  workerAttached(sessionId, { url }) {
    const worker = new Worker(this, sessionId, url);
    this.#workers.set(sessionId, worker);
    const commands = [
      ['Runtime.enable', {}], ['Network.enable', {}], ...this.#networkCommands(true), ...this.frameCommands().filter(([method]) => method === 'Emulation.setUserAgentOverride'),
      ['Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: 'worker' }] }],
      ['Runtime.runIfWaitingForDebugger', {}],
    ];
    for (const [method, params] of commands) void this.client.send(method, params, sessionId).catch(() => {});
    this.emit('worker', worker);
  }

  workerDetached(sessionId) {
    const worker = this.#workers.get(sessionId);
    this.#workers.delete(sessionId);
    worker?.close();
  }

  frameByContext(sessionId, contextId) {
    const prefix = sessionId === undefined ? '' : sessionId + ':';
    for (const [key, id] of this.#frameContexts) {
      if (id === contextId && key.startsWith(prefix) && (prefix || !key.includes(':'))) return this.frameById(key.slice(prefix.length));
    }
  }

  async requests() { return this.#traffic.requests(); }
  networkRequest(requestId) { return this.#traffic.request(requestId); }
  requestPaused(params) { this.#traffic.paused(params); }
  /** Whether requests pause before they are sent, and are announced only then. */
  holdRequests(hold) { this.#traffic.hold(hold); }
  async consoleMessages({ filter } = {}) { return this.#messages.console.list(filter); }
  async clearConsoleMessages() { this.#messages.console.clear(); }
  async pageErrors({ filter } = {}) { return this.#messages.errors.list(filter); }
  async clearPageErrors() { this.#messages.errors.clear(); }

  async #fileChooser({ backendNodeId, frameId, mode }) {
    const isMultiple = mode === 'selectMultiple';
    const { object } = await this.send('DOM.resolveNode', { backendNodeId });
    const element = createHandle(this, this.frameById(frameId), undefined, object);
    this.emit('filechooser', {
      page: () => this, isMultiple: () => isMultiple, element: () => element,
      setFiles: files => setFiles(this, files, async ({ multiple }) => {
        if (multiple && !isMultiple) throw new Error('File input does not support multiple files');
        return element.remote();
      }, false),
    });
  }

  #trackFrames(method, params) {
    if (method === 'Page.lifecycleEvent') {
      const main = params.frameId === this.sessionInfo().frameId;
      (main ? this.mainFrame() : this.#childFrames.get(params.frameId))?.document.event(params);
    } else if (method === 'Page.frameAttached') {
      const parent = this.#childFrames.get(params.parentFrameId)
        ?? (params.parentFrameId === this.sessionInfo().frameId ? this.mainFrame() : undefined);
      if (parent && !this.#childFrames.has(params.frameId)) this.announce('frameattached', this.childFrame(params.frameId, parent));
    } else if (method === 'Page.frameNavigated') {
      const frame = params.frame.id === this.sessionInfo().frameId ? this.mainFrame() : this.#childFrames.get(params.frame.id);
      if (!frame) return;
      for (const child of frame.childFrames()) this.#detachFrame(child);
      frame.navigated(params.frame);
      if (frame === this.mainFrame()) {
        if (this.#lastMainFrameURL && this.#lastMainFrameURL !== 'about:blank') this.#mainAriaFrame = this.#nextAriaFrame++;
        this.#lastMainFrameURL = params.frame.url;
        this.#messages.navigated();
      }
      else this.announce('framenavigated', frame);
    } else if (method === 'Page.navigatedWithinDocument') {
      const frame = this.#childFrames.get(params.frameId);
      frame?.navigated({ url: params.url });
      if (frame) this.announce('framenavigated', frame);
    } else if (method === 'Page.frameDetached' && params.reason !== 'swap') {
      const frame = this.#childFrames.get(params.frameId);
      if (frame) this.#detachFrame(frame);
    }
  }

  frameDetached(sessionId) { this.routing.frameDetached(sessionId); }

  async frameAttached(sessionId, frameId) {
    this.routing.frameAttached(sessionId, (method, params) => this.client.send(method, params, sessionId));
    for (const [method, params] of [['Network.enable', {}], ['Log.enable', {}], ...this.#networkCommands()]) {
      void this.client.send(method, params, sessionId).catch(() => {});
    }
    void this.getFrameDefaultContextId(sessionId, frameId);
    await this.client.send('Page.enable', {}, sessionId);
    await this.client.send('Page.setLifecycleEventsEnabled', { enabled: true }, sessionId);
    const { frameTree } = await this.client.send('Page.getFrameTree', {}, sessionId);
    const add = ({ frame, childFrames = [] }, parent) => {
      const known = parent ? this.childFrame(frame.id, parent) : this.#childFrames.get(frameId);
      known?.navigated(frame);
      if (known) for (const child of childFrames) add(child, known);
    };
    add(frameTree);
  }

  #detachFrame(frame) {
    for (const child of frame.childFrames()) this.#detachFrame(child);
    for (const [id, known] of this.#childFrames) if (known === frame) this.#childFrames.delete(id);
    frame.detach();
    this.announce('framedetached', frame);
  }

  childFrame(id, parent) {
    let frame = this.#childFrames.get(id);
    if (!frame) {
      this.#childFrames.set(id, frame = new Frame(this, id, parent));
      this.#ariaFrames.set(frame, this.#nextAriaFrame++);
    }
    return frame;
  }

  frameById(id) { return this.#childFrames.get(id) ?? this.mainFrame(); }

  ariaRefPrefix(id) {
    const frame = this.#childFrames.get(id);
    const sequence = frame ? this.#ariaFrames.get(frame) : this.#mainAriaFrame;
    return sequence ? 'f' + sequence : '';
  }

  ariaRefFrame(sequence) {
    if (sequence === this.#mainAriaFrame) return this.mainFrame();
    return this.frames().find(frame => this.#ariaFrames.get(frame) === sequence);
  }

  createMainFrame() { return new Frame(this); }
  frames() { return [this.mainFrame(), ...this.#childFrames.values()]; }
  frame(selector) {
    const { name, url } = typeof selector === 'string' ? { name: selector } : selector;
    if (!name && !url) throw new Error('Either name or url matcher should be specified');
    const matches = name ? undefined : urlMatcher(url, this.options.baseURL);
    return this.frames().find(frame => name ? frame.name() === name : matches(frame.url())) ?? null;
  }
  evaluateHandle(expression, arg) { return this.mainFrame().evaluateHandle(expression, arg); }

  /** Presses a key or a chord and holds the last key for `delay` milliseconds. */
  async pressKey(chord, { delay: hold = 0, signal = this.signal } = {}) {
    const keys = chord === '+' ? ['+'] : chord.replace(/\+\+$/, '+PLUS').split('+').map(key => key === 'PLUS' ? '+' : key);
    if (!hold && keys.length === 1) {
      await this.press(chord);
      return;
    }
    const down = [];
    try {
      for (const key of keys) {
        await this.keyboard.down(key);
        down.unshift(key);
      }
      if (hold) await delay(hold, undefined, { signal });
    } finally {
      for (const key of down) await this.keyboard.up(key);
    }
  }

  // Chrome never answers when a navigation to another process replaces the document that was getting the text.
  async #insertText(text) {
    const { promise: navigated, resolve } = Promise.withResolvers();
    const onProtocol = (method, params) => {
      if (method === 'Page.frameNavigated' && !params.frame.parentId) resolve();
    };
    this.on('protocol', onProtocol);
    try { await Promise.race([this.send('Input.insertText', { text }), navigated]); }
    finally { this.off('protocol', onProtocol); }
  }

  get clock() { return this.#clock; }
  get screencast() {
    this.#tainted = true;
    return this.#screencast ??= new Screencast(this, (method, params) => super.send(method, params));
  }
  video() { return this.#screencast?.video ?? null; }
  traceScreencast(onFrame) { return this.screencast.trace(onFrame); }
  closeRecordings() { return this.#screencast?.close(); }
  get signal() { return this.getScope()?.signal; }

  async trackStep(label, action) {
    const pending = this.getScope()?.pendingSteps;
    const step = { label };
    pending?.add(step);
    try {
      const tracing = this.getTracing?.();
      return await (tracing ? tracing.action(label, this, () => action(step)) : action(step));
    }
    finally { pending?.delete(step); }
  }

  static async create(client, contextId, options, getScope, contextRoutes, closeContext) {
    const targets = watchTargets(client);
    await targets.ready;
    const { targetId } = await client.send('Target.createTarget', { url: 'about:blank', browserContextId: contextId });
    return Page.open(client, { targetId, session: targets.session(targetId) }, options, getScope, contextRoutes, closeContext);
  }

  /** Prepares a page the browser attached to and then lets it run. `prepare` can add settings before its first script. */
  static async open(client, { targetId, session }, options, getScope, contextRoutes, closeContext, prepare, created) {
    const page = new Page(client, targetId, options, getScope, contextRoutes);
    page.openSession = () => session;
    page.#closeContext = closeContext;
    try {
      const viewport = options.viewport === undefined ? { width: 1280, height: 720 } : options.viewport;
      page.#viewport = viewport && { width: viewport.width, height: viewport.height };
      const commands = [['Runtime.enable', {}], ['Network.enable', {}], ['Log.enable', {}], ...options.noDefaults ? [] : [['Emulation.setFocusEmulationEnabled', { enabled: true }]]];
      if (viewport) commands.push(['Emulation.setDeviceMetricsOverride', page.metrics(viewport)]);
      page.remoteFiles = options.remoteFiles;
      page.media = options.noDefaults ? {} : contextMedia(options);
      if (Object.keys(page.media).length) {
        commands.push(['Emulation.setEmulatedMedia', mediaParams(page.media)]);
      }
      commands.push(...page.frameCommands());
      const setup = async () => {
        const attached = page.attach(commands);
        created?.(page);
        await attached;
        const { timezoneId } = options;
        if (timezoneId) await page.overrideTimezone(timezoneId);
        if (options.extraHTTPHeaders) await page.updateExtraHeaders();
        await page.routing.update();
        await prepare?.(page);
      };
      if (prepare) await page.setUpPopup(setup);
      else {
        await setup();
        await page.send('Runtime.runIfWaitingForDebugger');
      }
      return page;
    } catch (error) {
      page.dispose();
      await client.send('Target.closeTarget', { targetId }).catch(() => {});
      throw error;
    }
  }

  static fromSession(client, targetId, sessionId, frameId, options, getScope, contextRoutes, motionEv, motionPromise, isoWorld, isoInstalled) {
    const page = new Page(client, targetId, options, getScope, contextRoutes);
    const viewport = options.viewport === undefined ? { width: 1280, height: 720 } : options.viewport;
    page.#viewport = viewport && { width: viewport.width, height: viewport.height };
    page.media = contextMedia(options);
    if (motionEv) page.#motionEv = motionEv;
    if (motionPromise) page.#motionPromise = motionPromise;
    if (isoWorld) {
      page.#isoWorld = isoWorld;
      page.#isoInstalled = Boolean(isoInstalled);
    }
    page.attachExisting(sessionId, frameId, 'about:blank');
    return page;
  }

  /** Resets a page for reuseContext and returns its new session. The browser undoes what the old session set when it detaches. */
  static async resetForReuse(client, browserContextId, targetId, oldSessions, origins) {
    await Promise.allSettled(oldSessions.map(sessionId => client.send('Target.detachFromTarget', { sessionId })));
    const targets = watchTargets(client);
    const attached = targets.session(targetId);
    await client.send('Target.attachToTarget', { targetId, flatten: true });
    const sessionId = await attached;
    const otherPages = async () => (await client.send('Target.getTargets')).targetInfos
      .filter(target => target.type === 'page' && target.browserContextId === browserContextId && target.targetId !== targetId);
    await Promise.allSettled((await otherPages()).map(({ targetId }) => client.send('Target.closeTarget', { targetId })));
    for (let tries = 0; (await otherPages()).length; tries++) {
      if (tries === 100) throw new Error('A page of the previous test did not close');
      await delay(10);
    }
    await client.send('Page.enable', {}, sessionId);
    await client.send('Page.setLifecycleEventsEnabled', { enabled: true }, sessionId);
    await Page.resetForRecycle(client, browserContextId, targetId, sessionId, targetId, origins, { keepName: true });
    return sessionId;
  }

  static async resetForRecycle(client, browserContextId, targetId, sessionId, frameId, origins = [], { keepName = false, maxHeap = Infinity } = {}) {
    let currentFrameId = frameId;
    const { promise: loaded, resolve: onLoaded, reject: onLoadErr } = Promise.withResolvers();
    void loaded.catch(() => {});
    let loaderId;
    let sawLoad = false;
    const seenLoaders = new Set();
    let timedOut = false;
    const { promise: deadlinePromise, reject: onDeadline } = Promise.withResolvers();
    void deadlinePromise.catch(() => {});
    const timer = setTimeout(() => {
      timedOut = true;
      const err = new Error('Recycle timed out');
      onLoadErr(err);
      onDeadline(err);
    }, 2000);
    const onEvent = msg => {
      if (msg.sessionId !== sessionId) return;
      if (msg.method === 'Page.javascriptDialogOpening') {
        const accept = msg.params?.type === 'beforeunload';
        void client.send('Page.handleJavaScriptDialog', { accept }, sessionId).catch(() => {});
      } else if (msg.method === 'Page.frameNavigated' && !msg.params.frame?.parentId) {
        currentFrameId = msg.params.frame.id;
      } else if (msg.method === 'Page.lifecycleEvent' && msg.params.frameId === currentFrameId && msg.params.name === 'load') {
        if (loaderId) {
          if (msg.params.loaderId === loaderId) { sawLoad = true; onLoaded(); }
        } else {
          seenLoaders.add(msg.params.loaderId);
        }
      }
    };
    const onDisc = () => {
      const err = new Error('CDP disconnected during recycle');
      onLoadErr(err);
      onDeadline(err);
    };
    client.on('event', onEvent);
    client.once('disconnect', onDisc);
    try {
      const runReset = async () => {
        const runBatch = (cmds, opts) => (typeof client.sendBatch === 'function'
          ? client.sendBatch(cmds, opts)
          : (opts?.settled ? Promise.allSettled : Promise.all).call(Promise, cmds.map(([m, p, s]) => client.send(m, p, s))));
        const [, navOutcome] = await runBatch([
          ['Runtime.evaluate', { expression: 'try{sessionStorage.clear();}catch{}' }, sessionId],
          ['Page.navigate', { url: 'about:blank' }, sessionId],
        ], { settled: true });
        if (navOutcome.status === 'rejected') throw navOutcome.reason;
        const nav = navOutcome.value;
        if (nav?.errorText) throw new Error(nav.errorText);
        loaderId = nav?.loaderId;
        if (loaderId && !sawLoad && !seenLoaders.has(loaderId)) await loaded;
        if (timedOut) throw new Error('Recycle timed out');
        const clearBatch = [
          // Playwright's reuseContext keeps the name.
          ...keepName ? [] : [['Runtime.evaluate', { expression: "window.name = ''" }, sessionId]],
          ...origins.map(origin => ['Storage.clearDataForOrigin', { origin, storageTypes: 'all' }, sessionId]),
          ['Storage.clearCookies', { browserContextId }],
          ['Network.clearBrowserCache', {}, sessionId],
          ['Browser.resetPermissions', { browserContextId }],
          ['Page.resetNavigationHistory', {}, sessionId],
          ['Runtime.getHeapUsage', {}, sessionId],
          ['Target.getTargets', {}],
        ];
        const results = await runBatch(clearBatch);
        const [{ totalSize, embedderHeapUsedSize = 0, backingStorageSize = 0 }, { targetInfos: targets }] = results.slice(-2);
        if (totalSize + embedderHeapUsedSize + backingStorageSize > maxHeap) throw new Error('The page holds too much memory to recycle');
        const ctxTargets = targets.filter(t => t.browserContextId === browserContextId && (keepName ? t.type === 'page' : t.type !== 'browser_ui'));
        if (ctxTargets.length !== 1 || ctxTargets[0].targetId !== targetId || ctxTargets[0].type !== 'page') {
          throw new Error('BrowserContext had unexpected targets during recycle');
        }
        return { frameId: currentFrameId };
      };
      return await Promise.race([runReset(), deadlinePromise]);
    } finally {
      clearTimeout(timer);
      client.off('event', onEvent);
      client.off('disconnect', onDisc);
    }
  }

  #isChromium() {
    return this.options.engine !== 'blood'
      && !/(?:^|[\\/])blood-browser(?:\.exe)?$/i.test(this.options.executablePath ?? '');
  }

  isRecyclable() {
    if (this.#tainted || this.isClosed() || !this.#isChromium()) return false;
    if (this.options.storageState !== undefined || this.options.extraHTTPHeaders !== undefined) return false;
    if (this.mouse.hasPressedButtons() || this.hasPressedKeys()) return false;
    if (Object.hasOwn(this.client, 'send')) return false;
    const { sessionId, frameId, sawSubframe, sawNonHttpOrigin } = this.sessionInfo();
    if (sawSubframe || sawNonHttpOrigin) return false;
    return Boolean(sessionId && frameId);
  }

  recycleDescriptor() {
    const { sessionId, frameId, origins } = this.sessionInfo();
    return {
      targetId: this.targetId,
      sessionId,
      frameId,
      origins,
      motionEv: this.#motionEv,
      motionPromise: this.#motionPromise ?? null,
      isoWorld: this.#isoWorld,
      isoInstalled: this.#isoInstalled,
    };
  }

  #ensureMotionTracker() {
    if (!this.#isChromium()) return Promise.resolve();
    if (!this.#motionPromise) {
      const p = this.sendBatch([
        ['Page.addScriptToEvaluateOnNewDocument', { source: buildMotionTrackerSource(this.#motionEv) }],
        ['Page.addScriptToEvaluateOnNewDocument', { source: isoInspectorSource, worldName: this.#isoWorld }],
      ]).then(() => {
        this.#isoInstalled = true;
      }, err => {
        if (this.#motionPromise === p) this.#motionPromise = undefined;
        throw err;
      });
      this.#motionPromise = p;
    }
    return this.#motionPromise;
  }

  async close({ reason } = {}) {
    this.closeReason ??= reason;
    this.#tainted = true;
    if (this.#closeContext) return this.#closeContext();
    try { await this.closeRecordings(); }
    finally { if (!this.isClosed()) await super.close(); }
  }

  async [Symbol.asyncDispose]() { await this.close(); }

  setDefaultTimeout(timeout) { this.options.timeout = timeout; }
  setDefaultNavigationTimeout(timeout) { this.options.navigationTimeout = timeout; }

  get navigationTimeout() {
    const own = name => Object.hasOwn(this.options, name) ? this.options[name] : undefined;
    return own('navigationTimeout') ?? own('timeout') ?? this.options.navigationTimeout ?? this.options.timeout;
  }

  async setExtraHTTPHeaders(headers) {
    this.#tainted = true;
    this.#extraHeaders = checkHeaders(headers);
    await this.updateExtraHeaders();
  }

  async updateExtraHeaders() {
    await this.#ensureNetwork();
    const headers = new Map();
    for (const [name, value] of [...Object.entries(this.options.extraHTTPHeaders ?? {}), ...Object.entries(this.#extraHeaders ?? {})]) {
      headers.set(name.toLowerCase(), [name, value]);
    }
    this.#sentHeaders = { headers: Object.fromEntries(headers.values()) };
    await this.send('Network.setExtraHTTPHeaders', this.#sentHeaders);
    await this.#toChildren('Network.setExtraHTTPHeaders', this.#sentHeaders);
  }

  /** Sends a command to the frames in other processes and the workers, which can go away meanwhile. */
  async #toChildren(method, params, workerMethod = method, workerParams = params) {
    await Promise.allSettled([
      ...(await this.oopifSessions()).map(({ sessionId }) => this.sendTo(sessionId, method, params)),
      ...[...this.#workers.keys()].map(sessionId => this.sendTo(sessionId, workerMethod, workerParams)),
    ]);
  }

  #networkCommands(worker) {
    return [
      ...(this.#sentHeaders ? [['Network.setExtraHTTPHeaders', this.#sentHeaders]] : []),
      ...(this.#offline ? [worker ? workerConditions(true) : pageConditions(true)] : []),
    ];
  }

  /** Handles a request that started before this page's own session could see it. The browser's session paused it. */
  earlyRequest(params) {
    const { requestId, networkId, redirectedRequestId, request, frameId } = params;
    this.#earlyRequests.add(requestId);
    if (!redirectedRequestId && !this.networkRequest(networkId)) {
      this.emit('protocol', 'Network.requestWillBeSent', { requestId: networkId, loaderId: networkId, documentURL: request.url, request, frameId,
        type: 'Document', initiator: { type: 'other' }, wallTime: Date.now() / 1000 });
    }
    if (!redirectedRequestId) this.#finishEarly(networkId);
    this.emit('protocol', 'Fetch.requestPaused', params);
  }

  /** Chrome only reports the end of a request to sessions that were ready for it. A parsed document has also finished. */
  #finishEarly(requestId) {
    let answered, timestamp;
    const listener = (method, params) => {
      if (params?.requestId === requestId) {
        if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') return void this.off('protocol', listener);
        if (method === 'Network.responseReceived') answered = true;
      } else if (method === 'Page.lifecycleEvent' && params.loaderId === requestId && params.name === 'DOMContentLoaded') timestamp = params.timestamp;
      else return;
      if (answered && timestamp) this.emit('protocol', 'Network.loadingFinished', { requestId, timestamp });
    };
    this.on('protocol', listener);
  }

  setOpener(page) { this.#opener = page; }
  async opener() { return this.#opener && !this.#opener.isClosed() ? this.#opener : null; }

  get coverage() {
    this.#tainted = true;
    return this.#coverage ??= new Coverage(this);
  }
  get localStorage() { return new WebStorage(this, 'localStorage'); }
  get sessionStorage() { return new WebStorage(this, 'sessionStorage'); }
  async pause() {
    if (inspector.url()) return;
    // A paused test is not held to its time limit, and keeps running without one.
    void this.getScope()?.withoutDeadline?.(() => new Promise(() => {}));
    await this.context().debugger.pauseCall();
  }
  get webmcp() { return new WebMCP(this); }
  /** Playwright's highlight and element picker code is large, so it loads on first use. */
  async picker() {
    this.#tainted = true;
    this.#picker ??= import('./runner-picker.js').then(({ Picker }) => new Picker(this, () => ({
      testIdAttribute, engines: [...customEngines].map(([name, { source }]) => ({ name, source })),
    })));
    return this.#picker;
  }
  async pickLocator() { return this.locator(await (await this.picker()).pick()); }
  async cancelPickLocator() { await (await this.#picker)?.cancel(); }
  async hideHighlight() { await (await this.#picker)?.clear(); }
  async requestGC() { await this.send('HeapProfiler.collectGarbage'); }

  async clearCache() { await this.send('Network.clearBrowserCache'); }

  send(method, params) {
    this.signal?.throwIfAborted();
    if (this.#screencast?.decorating) {
      const annotation = this.#annotateInput(method, params);
      if (annotation) return annotation.then(() => super.send(method, params));
    }
    return super.send(method, params);
  }

  #annotateInput(method, params) {
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
      return this.#screencast.annotate('Click', { x: params.x, y: params.y });
    }
    if (method === 'Input.dispatchTouchEvent' && params.type === 'touchStart') {
      return this.#screencast.annotate('Tap', params.touchPoints[0]);
    }
    if (method === 'Input.dispatchKeyEvent' && ['rawKeyDown', 'keyDown'].includes(params.type)) {
      return this.#screencast.annotate('Press ' + params.key);
    }
    if (method === 'Input.insertText') return this.#screencast.annotate('Insert text');
  }

  route(...args) {
    this.#tainted = true;
    return this.routing.routes.route(...args);
  }
  unroute(...args) {
    this.#tainted = true;
    return this.routing.routes.unroute(...args);
  }
  async routeFromHAR(path, options = {}) {
    this.#tainted = true;
    if (options.update) await this.context().recordHar(path, options, this);
    else await this.routing.routes.route(options.url ?? '**/*', await (await import('./runner-har-router.js')).harHandler(path, options));
  }
  async routeWebSocket(url, handler) {
    this.#tainted = true;
    this.webSockets.routes.add(url, handler);
    await this.webSockets.install();
  }

  unrouteAll() {
    this.#tainted = true;
    return this.routing.routes.unrouteAll();
  }

  sendBatch(commands) {
    this.signal?.throwIfAborted();
    if (this.#screencast?.decorating) {
      for (const [method, params] of commands) {
        const annotation = this.#annotateInput(method, params);
        if (annotation) return annotation.then(() => super.sendBatch(commands));
      }
    }
    return super.sendBatch(commands);
  }

  dispose() {
    if (this.isClosed()) return;
    void this.closeRecordings()?.catch(() => {});
    this.#traffic.dispose();
    this.routing.dispose();
    super.dispose();
    for (const sessionId of [...this.#workers.keys()]) this.workerDetached(sessionId);
    this.announce('close', this, { contextEvent: 'pageclose' });
  }

  evaluate(expression, arg) {
    const tracing = this.getTracing?.();
    if (!tracing?.active) return this.mainFrame().evaluate(expression, arg);
    return tracing.action('page.evaluate()', this, () => this.mainFrame().evaluate(expression, arg));
  }

  /** Evaluates out of reach of the page's own overrides. */
  async evaluateIsolated(fn, arg) {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', {
      contextId: await this.#ensureIsoContext(), expression: resultSource(scriptSource(fn, arg)), awaitPromise: true, returnByValue: true,
    });
    if (exceptionDetails) throw thrown(exceptionDetails);
    return decodeResult(result);
  }

  #dropInspectors() {
    for (const inspector of this.#inspectors.values()) void inspector.then(id => this.release(id), () => {});
    this.#inspectors.clear();
  }

  async #installInspector({ script }) {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', { expression: script });
    if (exceptionDetails) throw thrown(exceptionDetails);
    return result.objectId;
  }

  /**
   * Resolves once the module scripts of a new document have run. They don't delay its `load` event, so a click right
   * after a navigation can otherwise land before the page has attached its handlers.
   */
  async modulesStarted() {
    const loader = this.#networkLoader;
    if (!loader || loader === this.#startedLoader || !this.#isoInstalled) return;
    const deadline = performance.now() + moduleStartLimit;
    try {
      for (let remaining = moduleStartLimit; remaining > 0 && loader === this.#networkLoader; remaining = deadline - performance.now()) {
        const { result } = await this.send('Runtime.evaluate', {
          contextId: await this.#ensureIsoContext(), expression: '(' + whenModulesIdle + ')(' + remaining + ')',
          awaitPromise: true, returnByValue: true,
        });
        if (!result.value || !this.#loadingOwnScripts(loader)) break;
      }
    } catch (error) {
      if (!contextLost.test(error.message)) throw error;
      return;
    }
    if (loader === this.#networkLoader) this.#startedLoader = loader;
  }

  #loadingOwnScripts(loader) {
    const { origin } = new URL(this.url());
    return [...this.#requests.values()].some(({ loaderId, script }) => loaderId === loader && script?.startsWith(origin + '/'));
  }

  async #ensureIsoContext() {
    if (this.#isoContextId !== undefined) return this.#isoContextId;
    if (!this.#isoCreating) {
      const creating = (async () => {
        const frameId = this.sessionInfo().frameId;
        const { executionContextId } = await this.send('Page.createIsolatedWorld', {
          frameId, worldName: this.#isoWorld,
        });
        await this.send('Runtime.evaluate', {
          contextId: executionContextId,
          expression: 'if (!globalThis.__bwInspect) { ' + isoInspectorSource + ' }',
          returnByValue: true,
        });
        if (this.#isoCreating === creating) this.#isoContextId = executionContextId;
        return executionContextId;
      })().finally(() => {
        if (this.#isoCreating === creating) this.#isoCreating = undefined;
      });
      this.#isoCreating = creating;
    }
    return this.#isoCreating;
  }

  get isoWorld() { return this.#isoWorld; }

  async getFrameDefaultContextId(sessionId, frameId) {
    if (sessionId === undefined) return this.#frameContexts.get(frameId);
    const key = sessionId + ':' + frameId;
    if (this.#frameContexts.has(key)) return this.#frameContexts.get(key);
    if (!this.#childRuntimeEnabled.has(sessionId)) {
      this.#childRuntimeEnabled.add(sessionId);
      const onEvent = message => {
        if (message.sessionId !== sessionId) return;
        const { method, params } = message;
        if (method === 'Runtime.executionContextCreated') {
          const ctx = params?.context;
          if (ctx?.auxData?.isDefault && ctx.auxData.frameId) {
            this.#frameContexts.set(sessionId + ':' + ctx.auxData.frameId, ctx.id);
          }
        } else if (method === 'Runtime.executionContextDestroyed') {
          for (const [k, id] of this.#frameContexts) {
            if (k.startsWith(sessionId + ':') && id === params?.executionContextId) this.#frameContexts.delete(k);
          }
        } else if (method === 'Runtime.executionContextsCleared') {
          for (const k of [...this.#frameContexts.keys()]) {
            if (k.startsWith(sessionId + ':')) this.#frameContexts.delete(k);
          }
        }
      };
      this.client.on('event', onEvent);
      this.closedSignal.addEventListener('abort', () => this.client.off('event', onEvent), { once: true });
      try { await this.sendTo(sessionId, 'Runtime.enable', {}); }
      catch { return undefined; }
    }
    return this.#frameContexts.get(key);
  }

  /** `source` is the script that answers, with the name it is kept under in the page. */
  // One-shot reads have no retry loop of their own, and a redirect can replace several documents in a row.
  async inspect(args, options) {
    const invalid = selectorError(args.selectors);
    if (invalid) throw invalid;
    for (let attempt = 1; ; attempt++) {
      try { return await this.#inspect(args, options); }
      catch (error) {
        if (attempt === 10 || this.isClosed() || !contextLost.test(error.message)) throw error;
        await delay(attempt, undefined, { signal: this.signal });
      }
    }
  }

  #installIsoEngines(contextId, source = defaultInspector) {
    return this.send('Runtime.evaluate', {
      contextId, expression: '(' + installEngines() + ').call(globalThis.' + source.name + ')', returnByValue: true,
    });
  }

  async #inspect(args, { returnByValue = true, userGesture = true, source = defaultInspector, useMainWorld = false } = {}) {
    const payload = { ...args, engineCount: customEngines.size,
      ...(this.options.locateOnlyVisible && { selectors: onlyVisible(args.selectors) }),
      ...(this.#motionPromise && { motionEv: this.#motionEv }) };
    const mainWorld = useMainWorld || !returnByValue || inMainWorld(args.selectors);
    if (hasFrameSelector(args.selectors) || frameRef(args.selectors)) {
      return inspectAcrossFrames(this, payload, { returnByValue, userGesture, mainWorld }, {
        source, decode: remoteValue, thrown, needsEngines, installEngines,
      });
    }
    if (args.operation === 'aria-snapshot') {
      const { frameId } = this.sessionInfo();
      payload.value = { ...args.value, refPrefix: this.ariaRefPrefix(frameId), frameId };
    }
    if (!mainWorld && this.#isoInstalled && this.#isChromium() && this.url() !== 'about:blank') {
      const installed = 'globalThis.' + source.name;
      const expr = installed + ' ? ' + installed + '(' + JSON.stringify(payload) + ') : { __needIso: true }';
      const install = source === defaultInspector ? isoInspectorSource : installed + ' = ' + source.script + '; undefined';
      for (let attempt = 0; attempt < 2; attempt++) {
        let contextId = this.#isoContextId;
        if (contextId === undefined) {
          try { contextId = await this.#ensureIsoContext(); }
          catch { break; }
        }
        // Sent ahead of the query so that the first one in a document costs no extra round trips.
        if (source === defaultInspector && contextId !== this.#enginesContextId && args.selectors.some(({ kind }) => kind === 'engine')) {
          this.#enginesContextId = contextId;
          this.#installIsoEngines(contextId).catch(() => {});
        }
        let response;
        try {
          response = await this.send('Runtime.evaluate', {
            contextId, expression: expr, awaitPromise: true, returnByValue: true, userGesture,
          });
        } catch (error) {
          if (this.#isoContextId === contextId) this.#isoContextId = undefined;
          if (!attempt && contextLost.test(error.message)) {
            continue;
          }
          throw error;
        }
        if (response.exceptionDetails) throw thrown(response.exceptionDetails);
        const val = remoteValue(response.result);
        if (val && typeof val === 'object' && val.__needIso) {
          if (this.#isoContextId === contextId) this.#isoContextId = undefined;
          try {
            await this.send('Runtime.evaluate', { contextId, expression: install, returnByValue: true });
            if (this.#isoContextId === undefined) this.#isoContextId = contextId;
          } catch {
            if (this.#isoContextId === contextId) this.#isoContextId = undefined;
          }
          continue;
        }
        if (val === needsEngines) {
          const installed = await this.#installIsoEngines(contextId, source);
          if (installed.exceptionDetails) throw thrown(installed.exceptionDetails);
          attempt--;
          continue;
        }
        return val;
      }
    }
    for (let attempt = 0; ; attempt++) {
      let inspector = this.#inspectors.get(source.name);
      if (!inspector) this.#inspectors.set(source.name, inspector = this.#installInspector(source));
      let response;
      try {
        response = await this.send('Runtime.callFunctionOn', {
          objectId: await inspector, functionDeclaration: callInspector,
          arguments: [{ value: payload }], awaitPromise: true, returnByValue, userGesture,
        });
      } catch (error) {
        if (this.#inspectors.get(source.name) === inspector) this.#inspectors.delete(source.name);
        if (attempt || !contextLost.test(error.message)) {
          throw error;
        }
        continue;
      }
      if (response.exceptionDetails) throw thrown(response.exceptionDetails);
      if (response.result.value === needsEngines) {
        const installed = await this.send('Runtime.callFunctionOn', { objectId: await inspector, functionDeclaration: installEngines() });
        if (installed.exceptionDetails) throw thrown(installed.exceptionDetails);
        attempt--;
        continue;
      }
      return returnByValue ? remoteValue(response.result) : response.result;
    }
  }

  async emulateMedia(options = {}) {
    this.#tainted = true;
    Object.assign(this.media, Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)));
    await this.send('Emulation.setEmulatedMedia', mediaParams(this.media));
  }

  viewportSize() {
    if (arguments.length) throw new TypeError('page.viewportSize() takes no arguments');
    return this.#viewport && { ...this.#viewport };
  }

  async setViewportSize({ width, height }) {
    this.#tainted = true;
    this.#viewport = { width, height };
    await this.send('Emulation.setDeviceMetricsOverride', this.metrics({ width, height }));
  }

  async addInitScript(script, arg) {
    return disposable(await this.installScript(await initScriptSource(script, arg)));
  }

  /** Runs a script in each new document of every frame, after `commands`. Returns a function that removes it. */
  async installScript(source, commands = []) {
    this.#tainted = true;
    const script = { source, commands };
    this.#documentScripts.add(script);
    const installed = [];
    const install = async sessionId => {
      const results = [...commands, ['Page.addScriptToEvaluateOnNewDocument', { source }]]
        .map(([method, params]) => this.sendTo(sessionId, method, params));
      installed.push({ sessionId, identifier: (await Promise.all(results)).at(-1).identifier });
    };
    try {
      await install();
      // A frame can go away meanwhile.
      if (this.#childFrames.size) await Promise.allSettled((await this.oopifSessions()).map(({ sessionId }) => install(sessionId)));
    } catch (error) {
      this.#documentScripts.delete(script);
      throw error;
    }
    return async () => {
      this.#documentScripts.delete(script);
      await Promise.allSettled(installed.map(({ sessionId, identifier }) =>
        this.sendTo(sessionId, 'Page.removeScriptToEvaluateOnNewDocument', { identifier })));
    };
  }

  /** Evaluates in each frame that has a document now, and does not wait for the others. */
  async evaluateEverywhere(expression) {
    const main = this.sessionInfo().frameId;
    const targets = [...this.#frameContexts].filter(([key]) => key !== main).map(([key, contextId]) => {
      const [sessionId] = key.includes(':') ? key.split(':') : [];
      return [sessionId, { expression, contextId }];
    });
    await Promise.allSettled([[undefined, { expression }], ...targets].map(([sessionId, params]) => this.sendTo(sessionId, 'Runtime.evaluate', params)));
  }

  hasBinding(name) { return this.#bindings.has(name); }

  async exposeBinding(name, callback) {
    if (this.#bindings.has(name)) throw new Error('Function "' + name + '" has been already registered');
    if (this.context().bindings.has(name)) throw new Error('Function "' + name + '" has been already registered in the browser context');
    this.#bindings.set(name, callback);
    try {
      const remove = await installBinding(this, name);
      return disposable(async () => {
        if (this.#bindings.get(name) !== callback) return;
        this.#bindings.delete(name);
        await remove();
      });
    } catch (error) {
      this.#bindings.delete(name);
      throw error;
    }
  }

  exposeFunction(name, callback) { return this.exposeBinding(name, (source, ...args) => callback(...args)); }

  #bindingCalled(params, sessionId) {
    if (params.name !== bindingChannel) return;
    void answerBinding(this, name => this.#bindings.get(name) ?? this.context().bindings.get(name), params, sessionId);
  }

  metrics({ width, height }) {
    const { deviceScaleFactor = 1, isMobile, screen = { width, height } } = this.options;
    const landscape = width > height;
    return {
      width, height, deviceScaleFactor, mobile: Boolean(isMobile), screenWidth: screen.width, screenHeight: screen.height,
      screenOrientation: isMobile && !landscape ? { angle: 0, type: 'portraitPrimary' } : { angle: isMobile ? 90 : 0, type: 'landscapePrimary' },
    };
  }

  frameCommands() {
    const { userAgent, locale, isMobile, hasTouch, ignoreHTTPSErrors, javaScriptEnabled, bypassCSP, serviceWorkers } = this.options;
    return [
      ...(userAgent === undefined && !locale ? [] : [['Emulation.setUserAgentOverride',
        { userAgent: userAgent ?? '', acceptLanguage: locale, userAgentMetadata: userAgentMetadata(userAgent, isMobile) }]]),
      ...(locale ? [['Emulation.setLocaleOverride', { locale }]] : []),
      ...(hasTouch ? [['Emulation.setTouchEmulationEnabled', { enabled: true }]] : []),
      ...(ignoreHTTPSErrors ? [['Security.setIgnoreCertificateErrors', { ignore: true }]] : []),
      ...(javaScriptEnabled === false ? [['Emulation.setScriptExecutionDisabled', { value: true }]] : []),
      ...(bypassCSP ? [['Page.setBypassCSP', { enabled: true }]] : []),
      ...(serviceWorkers === 'block' ? [['Page.addScriptToEvaluateOnNewDocument', { source: blockServiceWorkers }]] : []),
      ...(this.#geolocation ? [['Emulation.setGeolocationOverride', this.#geolocation]] : []),
      ...[...this.#documentScripts].flatMap(({ source, commands }) => [...commands, ['Page.addScriptToEvaluateOnNewDocument', { source }]]),
    ];
  }

  async setGeolocation(geolocation) {
    this.#tainted = true;
    this.#geolocation = geolocation;
    const [method, params] = geolocation
      ? ['Emulation.setGeolocationOverride', geolocation] : ['Emulation.clearGeolocationOverride', {}];
    await this.send(method, params);
    // A frame can go away meanwhile.
    await Promise.allSettled((await this.oopifSessions()).map(({ sessionId }) => this.sendTo(sessionId, method, params)));
  }

  async setOffline(offline) {
    this.#tainted = true;
    this.#offline = offline;
    await this.send(...pageConditions(offline));
    await this.#toChildren(...pageConditions(offline), ...workerConditions(offline));
  }

  waitForTimeout(timeout) {
    return delay(operationTimeout(timeout), undefined, { signal: this.signal });
  }

  #waitForTraffic(event, urlOrPredicate, { timeout = this.options.timeout, signal } = {}) {
    const method = event === 'request' ? 'waitForRequest' : 'waitForResponse';
    let predicate;
    if (typeof urlOrPredicate === 'function') predicate = urlOrPredicate;
    else if (typeof urlOrPredicate === 'string' || urlOrPredicate instanceof RegExp) {
      const match = urlMatcher(urlOrPredicate, this.options.baseURL);
      predicate = item => match(item.url());
    } else throw new TypeError(method + ' expects a URL string, RegExp or predicate function');
    const promise = this.trackStep('page.' + method + '()', () => this.waitForEvent(event, { predicate, timeout, signal }));
    void promise.catch(() => {});
    return promise;
  }

  waitForResponse(urlOrPredicate, options) { return this.#waitForTraffic('response', urlOrPredicate, options); }
  waitForRequest(urlOrPredicate, options) { return this.#waitForTraffic('request', urlOrPredicate, options); }

  waitForEvent(event, options = {}) {
    const { predicate, timeout = this.options.timeout } = typeof options === 'function' ? { predicate: options } : options;
    const closed = () => new Error(closedMessage(this.closeReason));
    const promise = this.trackStep('page.waitForEvent(' + JSON.stringify(event) + ')', () => {
      if (this.isClosed()) throw closed();
      const { promise, fail } = waitForEvent(this, event, {
        predicate, timeout, signal: options.signal, scope: this.signal,
        failures: [...options.failures ?? [], [this, 'close', closed], [this, 'crash', () => new Error('Page crashed')], [this.client, 'disconnect', closed]],
      });
      void this.#enabledEvents.get(event)?.catch(fail);
      return promise;
    });
    void promise.catch(() => {});
    return promise;
  }

  /** Some events need a browser setting while anyone listens. The browser applies it before later actions. */
  #listenerAdded(event) {
    if (this.listenerCount(event) || this.isClosed()) return;
    let enabled;
    if (event === 'download') enabled = this.enableDownloads?.();
    else if (event === 'filechooser') enabled = super.send('Page.setInterceptFileChooserDialog', { enabled: true });
    else return;
    this.#tainted = true;
    this.#enabledEvents.set(event, enabled);
    void enabled?.catch(() => {});
  }

  #listenerRemoved(event) {
    if (event !== 'filechooser' || this.listenerCount(event) || this.isClosed()) return;
    void super.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
  }

  async #addInitScript(source) {
    this.#tainted = true;
    const { identifier } = await this.send('Page.addScriptToEvaluateOnNewDocument', { source });
    return identifier;
  }

  addStyleTag(options) { return this.trackStep('page.addStyleTag()', () => this.mainFrame().addStyleTag(options)); }

  screenshot(options) {
    return this.trackStep('page.screenshot()', () => pageScreenshot(this, options));
  }

  pdf({
    path, scale = 1, displayHeaderFooter = false, headerTemplate = '', footerTemplate = '',
    printBackground = false, landscape = false, pageRanges = '', format, width, height,
    preferCSSPageSize = false, margin = {}, outline = false, tagged = false,
  } = {}) {
    return this.trackStep('page.pdf()', async () => {
      const size = format ? paperFormats.get(format.toLowerCase()) : [printInches(width) || 8.5, printInches(height) || 11];
      if (!size) throw new Error('Unknown paper format: ' + format);
      const [paperWidth, paperHeight] = size;
      const { stream } = await this.send('Page.printToPDF', {
        transferMode: 'ReturnAsStream', scale, displayHeaderFooter, headerTemplate, footerTemplate,
        printBackground, landscape, pageRanges, paperWidth, paperHeight, preferCSSPageSize,
        marginTop: printInches(margin.top), marginRight: printInches(margin.right),
        marginBottom: printInches(margin.bottom), marginLeft: printInches(margin.left),
        generateDocumentOutline: outline, generateTaggedPDF: tagged,
      });
      const chunks = [];
      try {
        for (;;) {
          const { data, base64Encoded, eof } = await this.send('IO.read', { handle: stream });
          chunks.push(Buffer.from(data, base64Encoded ? 'base64' : 'utf8'));
          if (eof) break;
        }
      } finally {
        await this.send('IO.close', { handle: stream }).catch(() => {});
      }
      const buffer = Buffer.concat(chunks);
      await writeCapture(path, buffer);
      return buffer;
    });
  }

  addScriptTag({ url, path, content, type = '' } = {}) {
    return this.trackStep('page.addScriptTag()', async () => {
      if (path) content = await readFile(path, 'utf8') + '\n//# sourceURL=' + path.replace(/\n/g, '');
      if (!url && !content) throw new Error('Provide an object with a `url`, `path` or `content` property');
      return this.#withPolicyErrors(() => this.evaluateHandle(insertScriptTag, { url, content, type }));
    });
  }

  /** Fails when the page's Content Security Policy blocks what `action` adds. */
  async #withPolicyErrors(action) {
    const blocked = Promise.withResolvers();
    const watch = message => {
      if (message.type() === 'error' && /Content[- ]Security[- ]Policy/.test(message.text())) blocked.resolve(message.text());
    };
    this.on('console', watch);
    try {
      let result, error, text;
      await Promise.race([action().then(value => { result = value; }, reason => { error = reason; }), blocked.promise.then(value => { text = value; })]);
      if (text !== undefined) throw new Error(text);
      if (error) throw error;
      return result;
    } finally {
      this.off('console', watch);
    }
  }

  async waitForSelector(selector, { state = 'visible', strict, timeout = this.options.timeout } = {}) {
    if (!['attached', 'detached', 'visible', 'hidden'].includes(state)) throw new Error('state: expected one of (attached|detached|visible|hidden)');
    return this.#target(selector, { strict }).waitForHandle(state, timeout);
  }

  /** Waits for the main frame to navigate, and returns the response of the new document. */
  waitForNavigation({ url, waitUntil = 'load', timeout = this.navigationTimeout, signal } = {}) {
    const promise = this.trackStep('page.waitForNavigation()', () => {
      navigationWaitUntil(waitUntil);
      const matches = urlMatcher(url, this.options.baseURL);
      const ms = operationTimeout(timeout), started = performance.now();
      let latest;
      const onRequest = request => { if (request.isNavigationRequest() && request.frame() === this.mainFrame()) latest = request; };
      this.on('request', onRequest);
      return this.#navigationResponse(async committed => {
        try {
          await this.waitForEvent('framenavigated', {
            timeout: ms, signal,
            predicate: frame => frame === this.mainFrame() && matches(frame.url()),
            failures: [[this, 'requestfailed', request => request === latest ? new Error(request.failure().errorText) : undefined]],
          });
        } finally { this.off('request', onRequest); }
        const loaderId = committed();
        if (waitUntil !== 'commit') await this.waitForLoadState(waitUntil, { timeout: ms && Math.max(1, Math.floor(ms - (performance.now() - started))) });
        return loaderId;
      });
    });
    void promise.catch(() => {});
    return promise;
  }

  /** Runs `handler` when an action finds the locator visible, before it continues. */
  async addLocatorHandler(locator, handler, { times, noWaitAfter = false } = {}) {
    if (locator.page() !== this) throw new Error('Locator must belong to the main frame of this page');
    if (times === 0) return;
    this.#tainted = true;
    this.#locatorHandlers.add({ locator, handler, times, noWaitAfter });
  }

  async removeLocatorHandler(locator) {
    for (const entry of this.#locatorHandlers) {
      if (isDeepStrictEqual(entry.locator.selectors, locator.selectors)) this.#locatorHandlers.delete(entry);
    }
  }

  get hasLocatorHandlers() {
    return this.#locatorHandlers.size > 0 && !(performance.now() < this.#locatorHandlerRun?.until);
  }

  async runLocatorHandlers(remaining = Infinity) {
    const deadline = performance.now() + remaining;
    for (const entry of [...this.#locatorHandlers]) {
      if (!await entry.locator.isVisible() || !this.#locatorHandlers.has(entry)) continue;
      // The action has ended, so its last attempt must not run a handler.
      if (performance.now() >= deadline) return;
      const run = this.#locatorHandlerRun = { until: Infinity };
      let hidden = true;
      try {
        if (entry.times !== undefined) entry.times--;
        if (entry.times === 0) this.#locatorHandlers.delete(entry);
        // As in Playwright, the action continues and the error fails the test.
        try { await entry.handler(entry.locator); }
        catch (error) { void Promise.reject(error); }
        if (!entry.noWaitAfter) {
          // The action can end a moment before its deadline. The next one can then run the handler again.
          run.until = deadline - 2;
          hidden = await poll(async () => !await entry.locator.first().isVisible() || undefined,
            remaining === Infinity ? 0 : Math.max(1, Math.ceil(deadline - performance.now())), 'Timed out', this.signal)
            .catch(error => { if (!(error instanceof TimeoutError)) throw error; });
        }
      } finally { if (this.#locatorHandlerRun === run) this.#locatorHandlerRun = undefined; }
      // The action has no time left to continue, and must not run the handler again.
      if (!hidden) return void await delay(Math.max(1, deadline - performance.now() + 5), undefined, { signal: this.signal });
    }
  }

  waitForFunction(fn, arg, options) {
    return this.trackStep('page.waitForFunction()', () => this.mainFrame().waitForFunction(fn, arg, options));
  }

  setContent(html, { timeout = this.navigationTimeout } = {}) {
    return this.trackStep('page.setContent()', async () => {
      await this.#ensureNetwork();
      this.#domContentLoaded = false;
      this.#resetNetworkIdle();
      await this.evaluate((html) => {
        document.open();
        document.write(html);
        document.close();
      }, html);
      await poll(async () => await this.evaluate('document.readyState') === 'complete' || undefined,
        timeout, 'Timed out waiting for page content to load', this.signal);
    });
  }

  #ensureNetwork() {
    return this.#network ??= this.send('Network.enable').catch(error => {
      this.#network = undefined;
      throw error;
    });
  }

  #resetNetworkIdle() {
    this.#networkIdle = false;
    this.#lastNetworkActivity = performance.now();
  }

  waitForLoadState(state = 'load', { timeout = this.navigationTimeout } = {}) {
    return this.trackStep('page.waitForLoadState(' + state + ')', async () => {
      if (!['load', 'domcontentloaded', 'networkidle'].includes(state)) throw new TypeError('Unknown load state: ' + state);
      if (state === 'networkidle') await this.#ensureNetwork();
      await poll(async () => {
        const ready = await unlessNavigated(() => this.evaluate('document.readyState'));
        if (state === 'load') return ready === 'complete' || undefined;
        if (state === 'domcontentloaded') return (this.#domContentLoaded || ready === 'complete') || undefined;
        if (ready !== 'complete') return;
        if (!this.#requests.size && performance.now() - this.#lastNetworkActivity >= 500) this.#networkIdle = true;
        return this.#networkIdle || undefined;
      }, timeout, 'Timed out waiting for load state: ' + state, this.signal, true);
    });
  }

  waitForURL(url, options) { return this.trackStep('page.waitForURL()', () => this.mainFrame().waitForURL(url, options)); }
  $(selector, options) { return this.mainFrame().$(selector, options); }
  $$(selector) { return this.mainFrame().$$(selector); }
  $eval(selector, fn, arg) { return this.mainFrame().$eval(selector, fn, arg); }
  $$eval(selector, fn, arg) { return this.mainFrame().$$eval(selector, fn, arg); }

  /** Keeps the document until a recording has read its responses, which Chrome drops with it. */
  holdNavigation(read) {
    this.#reads.add(read);
    void read.then(() => this.#reads.delete(read));
  }

  async #readsSettled() {
    if (!this.#reads.size) return;
    let timer;
    // A page that is stuck, such as by an open dialog, never answers.
    await Promise.race([Promise.all(this.#reads), new Promise(done => { timer = setTimeout(done, 1000); })]);
    clearTimeout(timer);
  }

  /** Within the same document no state is reached again, so this waits only when the document is not there yet. */
  async #reached(navigate, { timeout, waitUntil }) {
    const ms = operationTimeout(timeout);
    const started = performance.now();
    const loaderId = await navigate({ timeout, waitUntil });
    if (loaderId === undefined && waitUntil !== 'commit') {
      await this.waitForLoadState(waitUntil, { timeout: ms ? Math.max(1, Math.floor(ms - (performance.now() - started))) : 0 });
    }
    return loaderId;
  }

  /** `navigate` resolves to the loader ID of the document that it opened. It can ask for the last one that the browser committed. */
  async #navigationResponse(navigate) {
    await this.#ensureNetwork();
    await this.#readsSettled();
    const requests = new Map();
    let committed;
    const onDocument = request => requests.set(request.event.loaderId, request);
    const onProtocol = (method, params) => {
      if (method === 'Page.frameNavigated' && !params.frame.parentId) committed = params.frame.loaderId;
    };
    this.on('protocol', onProtocol);
    this.on('documentrequest', onDocument);
    try {
      return requests.get(await navigate(() => committed))?.existingResponse() ?? null;
    } finally {
      this.off('protocol', onProtocol);
      this.off('documentrequest', onDocument);
    }
  }

  goto(url, { timeout = this.navigationTimeout, waitUntil = 'load', referer } = {}) {
    return this.trackStep('page.goto()', async () => {
      const header = Object.entries(this.#extraHeaders ?? {}).find(([name]) => name.toLowerCase() === 'referer')?.[1];
      if (referer !== undefined && header !== undefined && header !== referer) {
        throw new Error('"referer" is already specified as extra HTTP header');
      }
      await this.#ensureMotionTracker().catch(() => {});
      const target = this.options.baseURL ? new URL(url, this.options.baseURL).href : url;
      return this.#navigationResponse(() => this.#reached(
        options => super.goto(target, { ...options, referer: referer ?? header }), { timeout, waitUntil }));
    });
  }

  reload({ timeout = this.navigationTimeout, waitUntil = 'load' } = {}) {
    return this.trackStep('page.reload()', () => this.#navigationResponse(() => super.reload({ timeout, waitUntil })));
  }

  goBack({ timeout = this.navigationTimeout, waitUntil = 'load' } = {}) {
    return this.#navigationResponse(() => this.#reached(options => super.goBack(options), { timeout, waitUntil }));
  }
  goForward({ timeout = this.navigationTimeout, waitUntil = 'load' } = {}) {
    return this.#navigationResponse(() => this.#reached(options => super.goForward(options), { timeout, waitUntil }));
  }

  content() {
    return this.evaluate(() => (document.doctype ? new XMLSerializer().serializeToString(document.doctype) : '')
      + document.documentElement.outerHTML);
  }

  #ariaSnapshot(method, options, asJSON) {
    const label = 'page.' + method + '()';
    return this.trackStep(label, async () => renderSnapshot(await captureAriaSnapshot(this, undefined, label, options), asJSON));
  }
  ariaSnapshot(options) { return this.#ariaSnapshot('ariaSnapshot', options, false); }
  ariaSnapshotJSON(options) { return this.#ariaSnapshot('ariaSnapshotJSON', options, true); }
  getByRef(ref) { return this.locator(`aria-ref=${ref}`); }

  locator(css, options) { return new Locator(this).locator(css, options); }
  frameLocator(selector) { return selector === undefined ? FrameLocator.any(this) : new Locator(this).frameLocator(selector); }
  getByRole(role, options) { return new Locator(this).getByRole(role, options); }
  getByLabel(text, options) { return new Locator(this).getByLabel(text, options); }
  getByText(text, options) { return new Locator(this).getByText(text, options); }
  getByPlaceholder(text, options) { return new Locator(this).getByPlaceholder(text, options); }
  getByTestId(id) { return new Locator(this).getByTestId(id); }
  getByAltText(text, options) { return new Locator(this).getByAltText(text, options); }
  getByTitle(text, options) { return new Locator(this).getByTitle(text, options); }

  // Page methods use the first match unless `strict` or the context's `strictSelectors` is set. Locators are always strict.
  #target(selector, { strict = this.options.strictSelectors } = {}) {
    const locator = this.locator(selector);
    return strict ? locator : new Locator(this, [...locator.selectors, { kind: 'nth', index: 0, pick: true }]);
  }

  click(selector, options) { return this.#target(selector, options).click(options); }
  dblclick(selector, options) { return this.#target(selector, options).dblclick(options); }
  dispatchEvent(selector, type, eventInit, options) { return this.#target(selector, options).dispatchEvent(type, eventInit, options); }
  hover(selector, options) { return this.#target(selector, options).hover(options); }
  focus(selector, options) { return this.#target(selector, options).focus(options); }
  fill(selector, value, options) { return this.#target(selector, options).fill(value, options); }
  type(selector, text, options) { return this.#target(selector, options).type(text, options); }
  press(selector, key, options) {
    return typeof key === 'string' ? this.#target(selector, options).press(key, options) : super.press(selector, key, options);
  }
  setInputFiles(selector, files, options) { return this.#target(selector, options).setInputFiles(files, options); }
  check(selector, options) { return this.#target(selector, options).check(options); }
  uncheck(selector, options) { return this.#target(selector, options).uncheck(options); }
  selectOption(selector, values, options) { return this.#target(selector, options).selectOption(values, options); }
  textContent(selector, options) { return this.#target(selector, options).textContent(options); }
  innerText(selector, options) { return this.#target(selector, options).innerText(options); }
  inputValue(selector, options) { return this.#target(selector, options).inputValue(options); }
  getAttribute(selector, name, options) { return this.#target(selector, options).getAttribute(name, options); }
  isVisible(selector, options) { return this.#target(selector, options).isVisible(options); }
  isHidden(selector, options) { return this.#target(selector, options).isHidden(options); }
  isChecked(selector, options) { return this.#target(selector, options).isChecked(options); }
  isDisabled(selector, options) { return this.#target(selector, options).isDisabled(options); }
  isEditable(selector, options) { return this.#target(selector, options).isEditable(options); }
  isEnabled(selector, options) { return this.#target(selector, options).isEnabled(options); }
  innerHTML(selector, options) { return this.#target(selector, options).innerHTML(options); }
  setChecked(selector, checked, options) { return this.#target(selector, options).setChecked(checked, options); }
  tap(selector, options) { return this.#target(selector, options).tap(options); }
  dragAndDrop(source, target, options) { return this.#target(source, options).dragTo(this.#target(target, options), options); }

  async touch({ x, y }, modifiers = this.modifiers) {
    await this.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: Math.round(x), y: Math.round(y) }], modifiers });
    await this.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [], modifiers });
  }
}

const quote = text => "'" + JSON.stringify(text).slice(1, -1).replaceAll('\\"', '"').replaceAll("'", "\\'") + "'";
const literal = value => value instanceof RegExp ? String(value) : quote(String(value));
const call = (method, value, { exact } = {}) => `${method}(${literal(value)}${exact && !(value instanceof RegExp) ? ', { exact: true }' : ''})`;

/** How many of the first steps lead to the `Frame` that the selector belongs to. */
const rootLength = steps => steps.findLastIndex(({ kind, id }) => kind === 'frame' && id !== undefined) + 1;

const roleStates = ['checked', 'disabled', 'selected', 'expanded', 'includeHidden', 'level', 'pressed'];

export class Locator {
  #page;
  #description;
  #name;
  /** `description` is the code that makes this locator, as Playwright prints it. */
  constructor(page, selectors = [], description = '') {
    this.#page = page;
    this.selectors = selectors;
    this.#description = description;
  }

  page() { return this.#page; }
  toString() { return this.#name || this.#description; }
  [inspectValue.custom]() { return this.toString(); }
  /** Names the locator for messages. What is built on it does not keep the name. */
  describe(name) {
    const locator = new Locator(this.#page, this.selectors, this.#description);
    if (typeof name === 'string') locator.#name = name;
    return locator;
  }
  description() { return this.#name || null; }
  #describe(step) { return (this.#description && this.#description + '.') + step; }

  #add(step, kind, query, options) {
    return new Locator(this.#page, [...this.selectors, { kind, query, ...options }], this.#describe(step));
  }
  /** A locator for the first element that this one matches now, with the selector that the element picker would give it. */
  normalize() {
    return this.#step('normalize', async () => {
      const root = this.selectors.slice(0, rootLength(this.selectors));
      const { selector, name } = await (await this.#page.picker()).normalize(this, root.at(-1)?.id);
      return new Locator(this.#page, [...root, ...compileSelector(selector)], name);
    });
  }
  #select(selector, step) { return new Locator(this.#page, [...this.selectors, ...compileSelector(selector)], this.#describe(step)); }

  first() { return this.nth(0); }
  last() { return this.nth(-1); }
  nth(index) { return this.#add(index === 0 ? 'first()' : index === -1 ? 'last()' : `nth(${index})`, 'nth', undefined, { index }); }
  /** The steps of another locator for use inside this one, without the path to a frame that both share. */
  #steps(other, what) {
    const root = ({ selectors }) => JSON.stringify(selectors.slice(0, rootLength(selectors)));
    if (!(other instanceof Locator) || other.#page !== this.#page || root(other) !== root(this)) throw new Error(what + ' must belong to the same frame.');
    const inside = other.selectors.findLastIndex(({ kind }) => kind === 'frame') + 1;
    const path = selectors => JSON.stringify(selectors.slice(0, inside));
    const shared = path(other.selectors) === path(this.selectors.filter(({ kind }) => kind !== 'anyFrame'));
    return shared ? other.selectors.slice(inside) : other.selectors;
  }
  or(other) { return this.#add(`or(${other.#description})`, 'or', this.#steps(other, 'Locators')); }
  and(other) { return this.#add(`and(${other.#description})`, 'and', this.#steps(other, 'Locators')); }
  filter({ hasText, hasNotText, has, hasNot, visible } = {}) {
    let located = this;
    if (hasText) located = located.#add(`filter({ hasText: ${literal(hasText)} })`, 'filter', textQuery(hasText));
    if (hasNotText) located = located.#add(`filter({ hasNotText: ${literal(hasNotText)} })`, 'filter', textQuery(hasNotText), { negate: true });
    if (has) located = located.#add(`filter({ has: ${has.#description} })`, 'has', this.#steps(has, 'Inner "has" locator'));
    if (hasNot) located = located.#add(`filter({ hasNot: ${hasNot.#description} })`, 'has', this.#steps(hasNot, 'Inner "hasNot" locator'), { negate: true });
    return visible === undefined ? located : located.#select('visible=' + Boolean(visible), visible ? 'visible()' : 'filter({ visible: false })');
  }
  visible() { return this.filter({ visible: true }); }
  within(outer) { return outer.locator(this); }
  locator(selector, options) {
    let located;
    if (!(selector instanceof Locator)) located = this.#select(selector, call('locator', String(selector).replace(/^css=/, '')));
    else if (['frame', 'anyFrame'].includes(this.selectors.at(-1)?.kind)) {
      this.#steps(selector, 'Locators');
      const own = selector.selectors.slice(rootLength(selector.selectors));
      located = new Locator(this.#page, [...this.selectors, ...own], this.#describe(selector.#description));
    } else located = this.#add(`locator(${selector.#description})`, 'chain', this.#steps(selector, 'Locators'));
    return options ? located.filter(options) : located;
  }
  frameLocator(selector) { return this.locator(String(selector)).contentFrame(); }
  contentFrame() { return new FrameLocator(this.#page, this.selectors, this.#description); }
  getByRole(role, options = {}) {
    const { name, description, exact } = options;
    const shown = [
      ...['name', 'description'].filter(key => options[key] !== undefined).map(key => key + ': ' + literal(options[key])),
      ...(exact && [name, description].some(text => typeof text === 'string') ? ['exact: true'] : []),
      ...roleStates.filter(key => options[key] !== undefined).map(key => key + ': ' + options[key]),
    ].join(', ');
    return this.#select(roleSelector(role, options), `getByRole(${quote(role)}${shown && `, { ${shown} }`})`);
  }
  getByLabel(text, { exact } = {}) { return this.#add(call('getByLabel', text, { exact }), 'label', textQuery(text, exact)); }
  getByText(text, { exact } = {}) { return this.#add(call('getByText', text, { exact }), 'text', textQuery(text, exact)); }
  #byAttribute(method, attribute, text, { exact } = {}) {
    const query = text instanceof RegExp ? textQuery(text) : { text: String(text), exact };
    return this.#add(call(method, text, { exact }), 'attribute', query, { attribute });
  }
  getByAltText(text, options) { return this.#byAttribute('getByAltText', 'alt', text, options); }
  getByPlaceholder(text, options) { return this.#byAttribute('getByPlaceholder', 'placeholder', text, options); }
  getByTitle(text, options) { return this.#byAttribute('getByTitle', 'title', text, options); }
  getByTestId(id) {
    return this.#add(call('getByTestId', id), 'testId', id instanceof RegExp ? textQuery(id) : { text: id }, { attributes: testIdAttribute.split(',') });
  }

  inspect(operation, value, options) {
    return this.#page.inspect({ selectors: this.selectors, operation, value, ...options });
  }

  #unique(state) {
    if (state.count > 1) throw new Error('strict mode violation: locator resolved to ' + state.count + ' elements');
    return state;
  }

  async #step(method, action, { signal } = {}) {
    if (signal?.aborted) throw abortError(signal, 'The operation was aborted');
    const [selector] = this.selectors;
    const target = this.selectors.length === 1 && selector.kind === 'css' ? selector.query : this.selectors;
    const label = this.selectors.at(-1)?.kind === 'element' ? 'elementHandle' : 'locator(' + JSON.stringify(target) + ')';
    return this.#page.trackStep(label + '.' + method + '()', async step => {
      const scope = this.#page.signal;
      step.signal = signal && scope ? AbortSignal.any([scope, signal]) : signal ?? scope;
      try { return await action(step); }
      catch (error) { throw signal?.aborted && !scope?.aborted ? abortError(signal) : error; }
    });
  }

  // Typing continues after the element has focus, so the timeout and the signal also cover the keys.
  async #typing(method, { timeout = this.#page.options.timeout, signal: aborted } = {}, action) {
    return this.#step(method, async step => {
      const ms = operationTimeout(timeout);
      const type = async signal => {
        await this.#find('focus', undefined, { timeout: ms }, step);
        signal?.throwIfAborted();
        await action(signal);
        return true;
      };
      if (!ms) {
        await type(step.signal);
        return;
      }
      const controller = new AbortController();
      const signal = step.signal ? AbortSignal.any([step.signal, controller.signal]) : controller.signal;
      const deadline = performance.now() + ms;
      try {
        if (await within(type(signal), ms, step.signal) && performance.now() < deadline) return;
        throw new TimeoutError('Timed out waiting for ' + step.label + (step.reason ? ': ' + step.reason : ''));
      } finally {
        controller.abort();
      }
    }, { signal: aborted });
  }

  #retry(probe, timeout, step, handlers = true) {
    return poll(async remaining => {
      if (this.#page.hasLocatorHandlers && handlers) await this.#page.runLocatorHandlers(remaining);
      const state = this.#unique(await unlessNavigated(() => probe(remaining)) ?? { reason: 'page navigated' });
      step.reason = state.reason ?? (state.count === 0 ? 'element not found' : undefined);
      return step.reason === undefined ? state : undefined;
    }, timeout, () => 'Timed out waiting for ' + step.label + ': ' + (step.reason ?? 'the page did not respond'), step.signal);
  }

  #find(operation, value, { timeout = this.#page.options.timeout, readKey, force } = {}, step) {
    return this.#retry(() => this.inspect(operation, value, { readKey, force }), timeout, step, operation !== 'read' && !force);
  }

  #ariaSnapshot(method, options, asJSON) {
    return this.#step(method, async step => renderSnapshot(
      await captureAriaSnapshot(this.#page, this.selectors, step.label, options), asJSON), options);
  }
  ariaSnapshot(options) { return this.#ariaSnapshot('ariaSnapshot', options, false); }
  ariaSnapshotJSON(options) { return this.#ariaSnapshot('ariaSnapshotJSON', options, true); }

  async #click(operation, value, { timeout = this.#page.options.timeout, delay: hold = 0, clickCount = 1, button = 'left',
    modifiers, position, trial = false, force = false, scroll, touch = false } = {}, step) {
    if (![undefined, 'auto', 'none'].includes(scroll)) throw new Error('scroll: expected one of (auto|none)');
    const mask = modifiers === undefined ? this.#page.modifiers : modifierMask(modifiers);
    const deadline = hold && timeout ? performance.now() + timeout : Infinity;
    const pipelined = !trial && !force && !touch && operation !== 'hover' && hold === 0 && (clickCount === 1 || clickCount === 2);
    // Reaching a frame takes several round trips, so the page cannot be asked about the press before it arrives.
    const inFrame = hasFrameSelector(this.selectors) || frameRef(this.selectors);
    const hit = await this.#retry(async remaining => {
      let started = false;
      const starting = this.#page.modulesStarted().then(() => { started = true; });
      starting.catch(() => {});
      const state = await this.inspect(operation, value, { position, force, scroll, guard: pipelined && !inFrame, remaining: Number.isFinite(remaining) ? remaining : undefined });
      // Scripts that ran after the inspection can have moved the element or added hover code, so check it again below.
      if (!started) {
        await starting;
        state.fastPipeline = false;
      }
      if (!state.point || touch) return state;
      if (force) {
        await this.#page.mouse.move(state.point.x, state.point.y, { modifiers: mask });
        return state;
      }
      if (state.fastPipeline && pipelined) return state;
      if (state.guard) {
        // Chrome runs no script while a navigation that the click starts is pending, so the page is asked before.
        let result;
        const verdict = this.inspect(operation, value, { previous: { ...state, wait: true } });
        verdict.then(value => { result = value; }, () => {});
        await this.#page.mouse.click(state.point.x, state.point.y, { button, clickCount, fastPipeline: true, modifiers: mask });
        if (!result) {
          // No press arrived yet. The click can also have closed the page or the frame.
          result = await Promise.race([verdict, this.inspect(operation, value, { previous: state })]).catch(() => state);
        }
        if (!result.point) await this.inspect(operation, value, { previous: state }).catch(() => {});
        return result.point ? { ...result, clicked: true } : result;
      }
      if (trial && operation === 'hover') await this.evaluate(hideNextMouseMove, undefined, { timeout: Number.isFinite(remaining) ? Math.max(1, Math.ceil(remaining)) : 0 });
      await this.#page.mouse.move(state.point.x, state.point.y, { modifiers: mask });
      const moved = await this.inspect(operation, value, {
        previous: state,
        remaining: Number.isFinite(remaining) ? remaining : undefined,
      });
      return operation === 'hover' && moved.count === 0 ? state : moved;
    }, timeout, step, !force);
    const { point, fastPipeline, clicked } = hit;
    if (!point || clicked || trial && !force || operation === 'hover') return;
    if (touch) {
      await this.#page.touch(point, mask);
      return;
    }
    const { mouse } = this.#page;
    if (fastPipeline && hold === 0 && (clickCount === 1 || clickCount === 2)) {
      await mouse.click(point.x, point.y, { button, clickCount, fastPipeline: true, modifiers: mask });
      return;
    }
    if (operation === 'click' && hold === 0 && clickCount === 1) {
      await mouse.downUp({ button, modifiers: mask });
    } else {
      const timedOut = () => new TimeoutError('Timed out waiting for ' + step.label);
      for (let count = 1; count <= clickCount; count++) {
        if (performance.now() >= deadline) throw timedOut();
        await mouse.down({ button, clickCount: count, modifiers: mask });
        try {
          const remaining = deadline - performance.now();
          if (hold && remaining > 0) {
            await delay(Math.min(hold, remaining), undefined, { signal: step.signal });
          }
          if (remaining <= 0 || hold >= remaining || performance.now() >= deadline) throw timedOut();
        } finally {
          await mouse.up({ button, clickCount: count, modifiers: mask });
        }
      }
    }
  }

  click(options) { return this.#step('click', step => this.#click('click', undefined, options, step), options); }
  dblclick(options) { return this.#step('dblclick', step => this.#click('click', undefined, { ...options, clickCount: 2 }, step), options); }
  async dispatchEvent(type, eventInit, options) {
    await this.evaluate((el, { type, eventInit }) => {
      if (el.nodeType !== Node.ELEMENT_NODE) throw new Error('Node is not queryable.');
      const win = el.ownerDocument.defaultView;
      const constructors = {
        mouse: /^(click|dblclick|auxclick|contextmenu|mouse\w+)$/,
        focus: /^(blur|focus|focusin|focusout)$/,
        keyboard: /^key(down|press|up)$/,
        pointer: /^(pointer\w+|gotpointercapture|lostpointercapture)$/,
        drag: /^(drag\w*|drop)$/,
        touch: /^touch(start|move|end|cancel)$/,
        wheel: /^wheel$/,
        input: /^(beforeinput|input)$/,
      };
      const key = Object.keys(constructors).find(key => constructors[key].test(type));
      const constructor = key && win[key[0].toUpperCase() + key.slice(1) + 'Event'];
      const init = { bubbles: true, cancelable: true, composed: true, ...eventInit };
      const event = constructor ? new constructor(type, init) : new win.CustomEvent(type, init);
      el.dispatchEvent(event);
    }, { type, eventInit }, options);
  }

  async highlight({ style } = {}) {
    const css = typeof style !== 'object' ? style : Object.entries(style)
      .map(([key, value]) => (key.startsWith('--') ? key : key.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase())) + ': ' + value).join('; ');
    await (await this.#page.picker()).highlight(this, css);
    const dispose = () => this.hideHighlight();
    return { dispose, [Symbol.asyncDispose]: dispose };
  }
  async hideHighlight() { await (await this.#page.picker()).unhighlight(this); }
  hover(options) { return this.#step('hover', step => this.#click('hover', undefined, options, step), options); }
  focus(options) {
    return this.#step('focus', async step => { await this.#find('focus', undefined, options, step); }, options);
  }
  blur(options) {
    return this.#step('blur', async step => { await this.#find('blur', undefined, options, step); }, options);
  }

  dragTo(target, options) { return this.#step('dragTo', step => this.#dragTo(target, options, step), options); }
  async #dragTo(target, { sourcePosition, targetPosition, steps, timeout = this.#page.options.timeout, trial = false, force = false, scroll } = {}, step) {
    const { mouse } = this.#page;
    const ms = operationTimeout(timeout), started = performance.now();
    await this.#click('hover', undefined, { position: sourcePosition, timeout: ms, trial, force, scroll }, step);
    if (!trial) await mouse.down();
    const { point } = await target.#pointIn({ position: targetPosition, force, scroll }, ms && Math.max(1, Math.ceil(ms - (performance.now() - started))), step);
    if (trial) return;
    await mouse.move(point.x, point.y, { steps });
    await mouse.up();
  }

  /** Waits until the element is visible, holds still and receives the pointer. */
  #pointIn(options, timeout, step) {
    return this.#retry(remaining => this.inspect('hover', undefined, {
      ...options, remaining: Number.isFinite(remaining) ? remaining : undefined,
    }), timeout, step, false);
  }

  drop({ files, data = {} }, { position, timeout = this.#page.options.timeout, signal } = {}) {
    return this.#step('drop', async step => {
      const payloads = files === undefined ? [] : await dropPayloads(files);
      const entries = Object.entries(data);
      if (!payloads.length && !entries.length) throw new Error('At least one of "files" or "data" must be provided.');
      if (this.#page.hasLocatorHandlers) await this.#page.runLocatorHandlers(operationTimeout(timeout) || Infinity);
      const { point } = await this.#pointIn({ position }, timeout, step);
      const element = await this.#element('element', undefined, timeout, step);
      try {
        if (!await callElement(this.#page, element, dropInPage, { payloads, entries, point })) {
          throw new Error('Drop target did not accept the drop \u2014 its dragover handler did not call preventDefault()');
        }
      } finally { await this.#page.release(element.objectId, element.sessionId); }
    }, { signal });
  }

  waitForFunction(fn, arg, { timeout = this.#page.options.timeout, signal } = {}) {
    return this.#step('waitForFunction', async step => {
      await poll(async () => {
        const element = await this.#page.inspect({ selectors: this.selectors, operation: 'element' }, { returnByValue: false, userGesture: false });
        step.reason = element.objectId ? 'the function did not return a truthy value' : 'element not found';
        if (!element.objectId) {
          this.#unique({ count: element.value });
          return;
        }
        const { objectId, sessionId, frameId } = element;
        const handle = createHandle(this.#page, this.#page.frameById(frameId), sessionId, { type: 'object', objectId });
        try { return await unlessNavigated(() => handle.satisfies(fn, arg)) || undefined; }
        finally { await this.#page.release(objectId, sessionId); }
      }, timeout, () => 'Timed out waiting for ' + step.label + ': ' + (step.reason ?? 'the page did not respond'), step.signal);
    }, { signal });
  }

  boundingBox(options) { return this.#read('boundingBox', 'box', undefined, options); }

  scrollIntoViewIfNeeded({ timeout = this.#page.options.timeout, signal } = {}) {
    return this.#step('scrollIntoViewIfNeeded', async step => {
      await this.#find('visible', undefined, { timeout }, step);
      await this.#retry(async () => (await this.inspect('read', 'stable', { readKey: 'elementState' })).elementState
        ? { count: 1 } : { reason: 'element not stable' }, timeout, step);
      const { objectId, sessionId } = await this.#element('element', undefined, timeout, step);
      try { await this.#page.sendTo(sessionId, 'DOM.scrollIntoViewIfNeeded', { objectId }); }
      finally { await this.#page.release(objectId, sessionId); }
    }, { signal });
  }

  #element(operation, value, timeout, step) {
    return poll(async remaining => {
      if (this.#page.hasLocatorHandlers) await this.#page.runLocatorHandlers(remaining);
      const result = await this.#page.inspect({ selectors: this.selectors, operation, value }, {
        returnByValue: false, userGesture: false,
      });
      if (result.objectId) return result;
      this.#unique({ count: result.value });
      step.reason = 'element not found';
    }, timeout, () => 'Timed out waiting for ' + step.label + ': ' + (step.reason ?? 'the page did not respond'), step.signal);
  }

  #evaluate(method, fn, arg, { timeout = this.#page.options.timeout, signal } = {}, byValue) {
    return this.#step(method, async step => {
      const element = await this.#element('element', undefined, timeout, step);
      try { return await callElement(this.#page, element, fn, arg, byValue); }
      finally { await this.#page.release(element.objectId, element.sessionId); }
    }, { signal });
  }

  evaluate(fn, arg, options) { return this.#evaluate('evaluate', fn, arg, options, true); }
  evaluateHandle(fn, arg, options) { return this.#evaluate('evaluateHandle', fn, arg, options, false); }

  elementHandle({ timeout = this.#page.options.timeout, signal } = {}) {
    return this.#step('elementHandle', async step => {
      const { frameId, sessionId, ...object } = await this.#element('element', undefined, timeout, step);
      return createHandle(this.#page, this.#page.frameById(frameId), sessionId, object);
    }, { signal });
  }

  /** Waits for a state and returns the element, or null when the state is `hidden` or `detached`. */
  async waitForHandle(state, timeout) {
    const ms = operationTimeout(timeout), started = performance.now();
    const left = () => ms && Math.max(1, Math.floor(ms - (performance.now() - started)));
    for (;;) {
      await this.waitFor({ state, timeout: left() });
      if (state === 'hidden' || state === 'detached') return null;
      const handle = await this.elementHandle({ timeout: left() });
      // The page can replace the element between the two steps.
      if (state === 'attached' || await handle.evaluate(element => element.isConnected).catch(() => false)) return handle;
      await handle.dispose();
    }
  }

  #elements() {
    return this.#page.inspect({ selectors: this.selectors, operation: 'elements' }, { returnByValue: false });
  }

  elementHandles() {
    return this.#step('elementHandles', async () => {
      const { frameId, sessionId, ...object } = await this.#elements();
      return elementHandles(createHandle(this.#page, this.#page.frameById(frameId), sessionId, object));
    });
  }

  evaluateAll(fn, arg) {
    return this.#step('evaluateAll', async () => {
      const elements = await this.#elements();
      try { return await callElement(this.#page, elements, fn, arg); }
      finally { await this.#page.release(elements.objectId, elements.sessionId); }
    });
  }

  setInputFiles(files, { timeout = this.#page.options.timeout, signal } = {}) {
    return this.#step('setInputFiles', step =>
      setFiles(this.#page, files, value => this.#element('file-input', value, timeout, step)), { signal });
  }
  fill(value, options) {
    return this.#step('fill', async step => {
      if (typeof value !== 'string') throw new TypeError('Locator.fill expects a string');
      const state = await this.#find('fill', value, options, step);
      if (state.assigned) return;
      if (value) await this.#page.keyboard.insertText(value);
      else await this.#page.press('Backspace');
    }, options);
  }

  clear(options) { return this.fill('', options); }

  type(text, options) { return this.#typing('type', options, signal => this.#page.keyboard.type(text, { delay: options?.delay, signal })); }
  pressSequentially(text, options) {
    return this.#typing('pressSequentially', options, signal => this.#page.keyboard.type(text, { delay: options?.delay, signal }));
  }
  press(key, options) { return this.#typing('press', options, signal => this.#page.pressKey(key, { delay: options?.delay, signal })); }

  #check(checked, options) {
    return this.#step(checked ? 'check' : 'uncheck', async step => {
      await this.#click('check', checked, options, step);
      if (options?.trial && !options.force) return;
      if ((await this.#find('read', undefined, { ...options, readKey: 'checked' }, step)).checked !== checked) {
        throw new Error('Click did not change the checked state');
      }
    }, options);
  }
  tap(options) {
    return this.#step('tap', async step => {
      // As in Playwright, only a handle can tap in a context without touch.
      if (!this.#page.options.hasTouch && this.selectors.at(-1)?.kind !== 'element') {
        throw new Error('The page does not support tap. Use hasTouch context option to enable touch support.');
      }
      await this.#click('click', undefined, { ...options, touch: true }, step);
    }, options);
  }
  setChecked(checked, options) { return checked ? this.check(options) : this.uncheck(options); }
  selectText(options) {
    return this.#step('selectText', async step => { await this.#find('selectText', undefined, options, step); }, options);
  }
  check(options) { return this.#check(true, options); }
  uncheck(options) { return this.#check(false, options); }
  selectOption(values, options) {
    return this.#step('selectOption', async step => {
      const list = values === null ? [] : Array.isArray(values) ? values : [values];
      if (list.length && list.every(value => value instanceof ElementHandle)) return this.#selectHandles(list, options, step);
      const criteria = list.map(value => {
        if (typeof value === 'string') return { valueOrLabel: value };
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid option selector');
        const { value: optionValue, label, index } = value;
        if ((optionValue === undefined || typeof optionValue === 'string')
            && (label === undefined || typeof label === 'string')
            && (index === undefined || Number.isInteger(index) && index >= 0)
            && [optionValue, label, index].some(part => part !== undefined)) {
          return Object.fromEntries(Object.entries({ value: optionValue, label, index }).filter(([, part]) => part !== undefined));
        }
        throw new TypeError('Invalid option selector');
      });
      return (await this.#find('selectOption', criteria, options, step)).values;
    }, options);
  }
  async #selectHandles(handles, { timeout = this.#page.options.timeout, force } = {}, step) {
    return (await this.#retry(async () => {
      const elements = await this.#elements();
      let criteria;
      try {
        // An option of another select gets index -1, which no option has.
        criteria = await callElement(this.#page, elements, ([el], options) => options.map(option => (
          { index: [...(el?.control ?? el)?.options ?? []].indexOf(option) })), handles);
      } finally { await this.#page.release(elements.objectId, elements.sessionId); }
      return this.inspect('selectOption', criteria, { force });
    }, timeout, step)).values;
  }
  #read(method, key, attribute, options) {
    return this.#step(method, async step => (await this.#find('read', attribute, { ...options, readKey: key }, step))[key], options);
  }
  textContent(options) { return this.#read('textContent', 'text', undefined, options); }
  innerText(options) { return this.#read('innerText', 'innerText', undefined, options); }
  innerHTML(options) { return this.#read('innerHTML', 'innerHTML', undefined, options); }
  async inputValue(options) {
    const value = await this.#read('inputValue', 'value', undefined, options);
    if (value === undefined) throw new Error('Locator does not point to an input, textarea, or select');
    return value;
  }
  getAttribute(name, options) { return this.#read('getAttribute', 'attribute', name, options); }
  count() { return this.inspect('count'); }
  async all() { return Array.from({ length: await this.count() }, (_, index) => this.nth(index)); }
  allInnerTexts() { return this.evaluateAll(elements => elements.map(element => element.innerText)); }
  allTextContents() { return this.inspect('texts'); }
  async isVisible() { return this.#unique(await this.inspect('state')).visible; }
  async isHidden() { return !await this.isVisible(); }
  #state(method, state, options) { return this.#read(method, 'elementState', state, options); }
  isChecked(options) { return this.#state('isChecked', 'checked', options); }
  isDisabled(options) { return this.#state('isDisabled', 'disabled', options); }
  isEditable(options) { return this.#state('isEditable', 'editable', options); }
  isEnabled(options) { return this.#state('isEnabled', 'enabled', options); }

  /** Waits for an element state, as `ElementHandle.waitForElementState` does. */
  async waitForState(state, { timeout = this.#page.options.timeout, signal } = {}) {
    await this.#step('waitForElementState', step => poll(
      async () => (await this.inspect('read', state, { readKey: 'elementState' })).elementState || undefined,
      timeout, 'Timed out waiting for the element to be ' + state, step.signal,
    ), { signal });
  }

  screenshot(options) {
    return this.#step('screenshot', step => elementScreenshot(this.#page, async () => {
      const { timeout } = options ?? {};
      await this.scrollIntoViewIfNeeded({ timeout });
      return (await this.#find('read', undefined, { timeout, readKey: 'box' }, step)).box;
    }, options), options);
  }
  async waitFor({ state = 'visible', timeout = this.#page.options.timeout, signal } = {}) {
    const predicates = {
      attached: result => result.count === 1, detached: result => result.count === 0,
      visible: result => result.visible, hidden: result => !result.visible,
    };
    if (!Object.hasOwn(predicates, state)) throw new Error('Unknown locator state: ' + state);
    await this.#step('waitFor', async step => {
      const ms = operationTimeout(timeout);
      const deadline = ms ? performance.now() + ms : Infinity;
      const result = await poll(
        async remaining => {
          if (this.#page.hasLocatorHandlers) await this.#page.runLocatorHandlers(remaining);
          const found = this.#unique(await this.inspect('state'));
          return predicates[state](found) ? found : undefined;
        },
        timeout, 'Timed out waiting for locator to be ' + state, step.signal,
      );
      if (state === 'visible' && result.stylesPending) await stylesApplied(this, deadline, step.signal);
    }, { signal });
  }
}

export class FrameLocator {
  #page;
  #host;
  #description;
  constructor(page, host, description) {
    this.#page = page;
    this.#host = host;
    this.#description = description;
  }

  /** `frameLocator()` with no selector: it looks in the frame at `path` and in every frame below it. */
  static any(page, path = []) { return new FrameLocator(page, [...path, { kind: 'anyFrame' }], 'frameLocator()'); }

  first() { return this.nth(0); }
  last() { return this.nth(-1); }
  nth(index) {
    if (this.#isAny()) throw new Error('Selecting the nth frame is not allowed on frameLocator().');
    return this.owner().nth(index).contentFrame();
  }
  #isAny() { return this.#host.at(-1).kind === 'anyFrame'; }
  owner() { return new Locator(this.#page, this.#host, this.#description); }
  #inside() {
    return this.#isAny() ? this.owner() : new Locator(this.#page, [...this.#host, { kind: 'frame' }], this.#description + '.contentFrame()');
  }
  frameLocator(selector) { return this.#inside().frameLocator(selector); }
  locator(selector, options) { return this.#inside().locator(selector, options); }
  getByRole(role, options) { return this.#inside().getByRole(role, options); }
  getByLabel(text, options) { return this.#inside().getByLabel(text, options); }
  getByText(text, options) { return this.#inside().getByText(text, options); }
  getByPlaceholder(text, options) { return this.#inside().getByPlaceholder(text, options); }
  getByTestId(id) { return this.#inside().getByTestId(id); }
  getByAltText(text, options) { return this.#inside().getByAltText(text, options); }
  getByTitle(text, options) { return this.#inside().getByTitle(text, options); }
}
