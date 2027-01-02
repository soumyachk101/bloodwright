import { inspect } from 'node:util';
import { createHandle } from './runner-handles.js';

const historyLimit = 200;

const stackLocation = stack => {
  const { url = '', lineNumber = 0, columnNumber = 0 } = stack?.callFrames[0] ?? {};
  return { url, lineNumber, columnNumber };
};

function sparseArray(properties) {
  const items = [];
  for (const { name, value } of properties) {
    const index = Number(name);
    if (!Number.isNaN(index) && index >= 0) items[index] = value;
  }
  let last = -1;
  const text = [];
  items.forEach((item, index) => {
    const gap = index - last - 1;
    if (gap) text.push(gap === 1 ? 'empty' : 'empty x ' + gap);
    text.push(item);
    last = index;
  });
  return '[' + text.join(', ') + ']';
}

function argumentText(object) {
  if (object.type === 'undefined') return 'undefined';
  if ('value' in object) return String(object.value);
  // Playwright prints -0 as 0, and a BigInt as undefined.
  if (object.unserializableValue) return /n$/.test(object.unserializableValue) ? 'undefined' : String(Number(object.unserializableValue));
  if (object.description === 'Object' && object.preview) {
    return '{' + object.preview.properties.map(({ name, value }) => `${name}: ${value}`).join(', ') + '}';
  }
  if (object.subtype === 'array' && object.preview) return sparseArray(object.preview.properties);
  return object.description;
}

export class ConsoleMessage {
  #page;
  #worker;
  #message;

  constructor(page, worker, message) {
    this.#page = page;
    this.#worker = worker;
    this.#message = message;
  }

  page() { return this.#page; }
  worker() { return this.#worker; }
  type() { return this.#message.type; }
  text() { return this.#message.text; }
  args() { return [...this.#message.args]; }
  timestamp() { return this.#message.timestamp; }
  location() {
    const { url, lineNumber, columnNumber } = this.#message.location;
    return { url, line: lineNumber, column: columnNumber, lineNumber, columnNumber };
  }
  [inspect.custom]() { return this.text(); }
}

export const consoleMessage = (page, worker, { type, args, stackTrace, timestamp }, handle) => new ConsoleMessage(page, worker, {
  type, text: args.map(argumentText).join(' '), args: args.map(handle), location: stackLocation(stackTrace), timestamp,
});

export class WebError {
  #page;
  #error;
  #location;

  constructor(page, error, { url, lineNumber, columnNumber }) {
    this.#page = page;
    this.#error = error;
    this.#location = { url, line: lineNumber, column: columnNumber };
  }

  page() { return this.#page; }
  error() { return this.#error; }
  location() { return this.#location; }
}

/** The error a page threw, with its own name, message and stack. */
export function pageError({ exception, text, stackTrace }) {
  let source = exception ? exception.description || String(exception.value) : text;
  if (!exception) {
    for (const { functionName, url, lineNumber, columnNumber } of stackTrace?.callFrames ?? []) {
      source += `\n    at ${functionName || '<anonymous>'} (${url}:${lineNumber + 1}:${columnNumber + 1})`;
    }
  }
  const lines = source.split('\n');
  const firstCall = lines.findIndex(line => line.startsWith('    at'));
  const heading = firstCall === -1 ? source : lines.slice(0, firstCall).join('\n');
  const separator = heading.indexOf(':');
  const error = new Error(separator === -1 || separator + 2 > heading.length ? heading : heading.slice(separator + 2));
  error.stack = firstCall === -1 ? '' : source;
  error.name = exception?.preview?.properties.find(({ name }) => name === 'name')?.value
    ?? (separator === -1 ? '' : heading.slice(0, separator));
  return error;
}

class History {
  #entries = [];

  add(value) {
    this.#entries.push({ value });
    if (this.#entries.length > historyLimit) this.#entries.shift();
  }
  mark() { if (this.#entries.length) this.#entries.at(-1).navigated = true; }
  clear() { this.#entries.length = 0; }
  list(filter = 'since-navigation') {
    const start = filter === 'all' ? 0 : this.#entries.findLastIndex(entry => entry.navigated) + 1;
    return this.#entries.slice(start).map(entry => entry.value);
  }
}

/** Turns console calls, browser log entries and uncaught errors into page and context events. */
export class PageMessages {
  #page;
  #emit;
  console = new History();
  errors = new History();

  constructor(page, emit) {
    this.#page = page;
    this.#emit = emit;
  }

  #log(worker, entry) {
    this.console.add(entry);
    worker?.emit('console', entry);
    this.#emit('console', entry, { pageFirst: true });
  }

  onProtocol(method, params, sessionId, worker) {
    if (method === 'Runtime.consoleAPICalled') {
      if (params.executionContextId === 0) return;
      const frame = worker ?? this.#page.frameByContext(sessionId, params.executionContextId) ?? this.#page.mainFrame();
      this.#log(worker, consoleMessage(this.#page, worker ?? null, params, object => createHandle(this.#page, frame, sessionId, object)));
    } else if (method === 'Log.entryAdded' && params.entry.source !== 'worker') {
      const { level, text, url = '', lineNumber = 0, timestamp, args = [] } = params.entry;
      for (const { objectId } of args) if (objectId) void this.#page.release(objectId, sessionId);
      this.#log(null, new ConsoleMessage(this.#page, null, {
        type: level, text, args: [], location: { url, lineNumber, columnNumber: 0 }, timestamp,
      }));
    } else if (method === 'Runtime.exceptionThrown') {
      const { exceptionDetails } = params;
      const error = pageError(exceptionDetails);
      this.errors.add(error);
      this.#emit('pageerror', error, {
        contextEvent: 'weberror', contextValue: new WebError(this.#page, error, stackLocation(exceptionDetails.stackTrace)),
      });
    }
  }

  navigated() {
    this.console.mark();
    this.errors.mark();
  }
}
