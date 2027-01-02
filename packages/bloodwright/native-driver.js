import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { discoverBrowser } from './launcher.js';
import { findNativeBinary, supportsNativeBundle } from './native.js';

class Driver {
  #child;
  #pending = new Map();
  #id = 0;
  #error;
  #exit;
  #closing;

  constructor(binary, env) {
    const child = this.#child = spawn(binary, ['driver', '--native'], {
      env, stdio: ['pipe', 'pipe', 'inherit'],
    });
    this.#exit = new Promise(resolve => {
      child.once('close', (code, signal) => {
        this.#fail(new Error(`Native driver exited (${signal ?? code})`));
        resolve(code);
      });
    });
    child.on('error', error => this.#fail(error));
    child.stdin.on('error', error => this.#fail(error));
    createInterface({ input: child.stdout }).on('line', line => {
      try {
        const { id, result, error } = JSON.parse(line);
        const pending = this.#pending.get(id);
        if (!pending) return;
        this.#pending.delete(id);
        if (error) pending.reject(new Error(error.message));
        else pending.resolve(result);
      } catch (error) {
        this.#fail(error);
        child.stdin.end();
      }
    });
  }

  #fail(error) {
    this.#error ??= error;
    for (const { reject } of this.#pending.values()) reject(this.#error);
    this.#pending.clear();
  }

  call(method, params = {}) {
    if (this.#error) return Promise.reject(this.#error);
    return new Promise((resolve, reject) => {
      const id = ++this.#id;
      const line = JSON.stringify({ jsonrpc: '2.0', id, method, params });
      if (Buffer.byteLength(line) > 1024 * 1024) throw new Error('JSON-RPC line exceeds 1 MiB');
      this.#pending.set(id, { resolve, reject });
      this.#child.stdin.write(line + '\n');
    });
  }

  stop() {
    return this.#closing ??= this.#stop();
  }

  async #stop() {
    try {
      await this.call('close');
    } finally {
      this.#child.stdin.end();
      await this.#exit;
    }
  }
}

function navigationResponse(response) {
  if (!response) return null;
  const headers = Object.fromEntries(Object.entries(response.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]));
  return {
    status: () => response.status,
    statusText: () => response.statusText,
    url: () => response.url,
    ok: () => response.status === 0 || (response.status >= 200 && response.status <= 299),
    headers: () => ({ ...headers }),
  };
}

function browserApi(driver) {
  let closed;
  return {
    backend: 'native',
    async newContext() {
      if (closed) throw new Error('Browser is closed');
      const { contextId } = await driver.call('newContext');
      let contextClosed;
      return {
        async newPage() {
          if (closed || contextClosed) throw new Error('Context is closed');
          const { pageId } = await driver.call('newPage', { contextId });
          return pageApi(driver, pageId, () => closed || contextClosed);
        },
        async close() {
          if (closed) return;
          return contextClosed ??= driver.call('closeContext', { contextId }).then(() => undefined);
        },
      };
    },
    close() {
      return closed ??= driver.stop();
    },
  };
}

function pageApi(driver, pageId, contextClosed) {
  let address = 'about:blank';
  let closed;
  async function call(method, params) {
    if (closed || contextClosed()) throw new Error('Page is closed');
    const { value, url } = await driver.call(method, { ...params, pageId });
    address = url;
    return value;
  }
  const target = (selector, options, strict) => ({ selector, timeout: options?.timeout, strict: strict || options?.strict });
  const click = (selector, options, strict) =>
    call('click', { ...target(selector, options, strict), force: options?.force }).then(() => undefined);
  const fill = (selector, value, options, strict) =>
    call('fill', { ...target(selector, options, strict), value }).then(() => undefined);
  const textContent = (selector, options, strict) => call('textContent', target(selector, options, strict));
  return {
    async goto(url, options) {
      if (options?.waitUntil !== undefined && options.waitUntil !== 'load')
        throw new Error('The native prototype supports only waitUntil: load');
      return navigationResponse(await call('goto', { url, timeout: options?.timeout }));
    },
    click: (selector, options) => click(selector, options, false),
    fill: (selector, value, options) => fill(selector, value, options, false),
    textContent: (selector, options) => textContent(selector, options, false),
    async evaluate(pageFunction, arg) {
      const expression = typeof pageFunction === 'function'
        ? `(${pageFunction})(${arg === undefined ? 'undefined' : JSON.stringify(arg)})`
        : pageFunction;
      return (await call('evaluate', { expression })).value;
    },
    title: () => call('title'),
    url: () => address,
    locator(selector) {
      return {
        click: options => click(selector, options, true),
        fill: (value, options) => fill(selector, value, options, true),
        textContent: options => textContent(selector, options, true),
        ariaSnapshot: options => call('ariaSnapshot', target(selector, options, true)),
      };
    },
    async close() {
      if (contextClosed()) return;
      return closed ??= driver.call('closePage', { pageId }).then(() => undefined);
    },
  };
}

export const chromium = {
  async launch(options = {}) {
    const { executablePath, chromiumSandbox = false, headless = true, native = true } = options;
    if (Object.keys(options).some(key => !['executablePath', 'chromiumSandbox', 'headless', 'native'].includes(key)))
      throw new Error('Unsupported browser launch options for bloodwright-core/native-driver');
    const binary = headless && native && process.env.BLOODWRIGHT_NATIVE !== '0'
      && findNativeBinary({ includeBundled: supportsNativeBundle() });
    if (!binary) {
      const { chromium: direct } = await import('./runner.js');
      const resolved = await discoverBrowser({ engine: 'chromium', executablePath, headless, chromiumSandbox });
      const browser = await direct.launch({ executablePath: resolved.executablePath, chromiumSandbox, headless });
      return Object.assign(browser, { backend: 'direct' });
    }
    const env = executablePath ? { ...process.env, BLOODWRIGHT_BROWSER_PATH: executablePath } : process.env;
    const driver = new Driver(binary, env);
    try {
      await driver.call('launch', { chromiumSandbox });
    } catch (error) {
      await driver.stop().catch(() => {});
      throw error;
    }
    return browserApi(driver);
  },
};
