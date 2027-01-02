import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { launchDirect } from './direct.js';
import { linuxGroupHasLiveProcesses, operationTimeout, profileParent, timeoutSignal } from './launcher.js';
import { processAlive, reapZombieProfiles } from './profile-reaper.js';

export { reapZombieProfiles };

function count(value, name, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new RangeError(name + ' must be an integer >= ' + minimum);
  }
  return value;
}

function requestSignal(timeout, signal, message) {
  const controller = new AbortController();
  const timer = timeout && setTimeout(() => controller.abort(new Error(message)), timeout);
  return {
    signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    clear: () => clearTimeout(timer),
  };
}

async function bounded(operation, timeout, signal) {
  const deadline = timeoutSignal(timeout);
  const combined = signal ? AbortSignal.any([deadline, signal]) : deadline;
  combined.throwIfAborted();
  let abort;
  try {
    return await Promise.race([
      new Promise((_, reject) => {
        abort = () => reject(combined.reason);
        combined.addEventListener('abort', abort, { once: true });
      }),
      operation(),
    ]);
  } finally {
    combined.removeEventListener('abort', abort);
  }
}

export class BrowserPool {
  #options;
  #min;
  #browsers = new Set();
  #launching = new Set();
  #retiring = new Set();
  #allocating = new Set();
  #leases = new Map();
  #queue = new Set();
  #requests = new Set();
  #warmers = new Set();
  #timers = [];
  #idleTimer;
  #retryTimer;
  #failures = 0;
  #lastLaunchError;
  #controller = new AbortController();
  #closing;
  #health;
  #reaping;
  #stats = { acquired: 0, released: 0, crashesRecovered: 0, zombiesReaped: 0, profilesCleaned: 0, launches: 0, launchFailures: 0 };

  constructor({
    minBrowsers = 0, maxBrowsers = 4, maxContextsPerBrowser = 8, maxContextUses = 100,
    browserIdleMs = 300_000, acquireTimeoutMs = 30_000, healthCheckIntervalMs = 15_000,
    reapIntervalMs = 30_000, profileDir, launchOptions, launcher = launchDirect, reaper = reapZombieProfiles,
  } = {}) {
    count(maxBrowsers, 'maxBrowsers', 1);
    this.#min = Math.min(count(minBrowsers, 'minBrowsers'), maxBrowsers);
    this.#options = {
      maxBrowsers, maxContextsPerBrowser: count(maxContextsPerBrowser, 'maxContextsPerBrowser', 1),
      maxContextUses: count(maxContextUses, 'maxContextUses', 1),
      browserIdleMs: operationTimeout(browserIdleMs), acquireTimeoutMs: operationTimeout(acquireTimeoutMs),
      profileDir: profileDir === undefined ? undefined : resolve(profileDir),
      launchOptions: { ...launchOptions }, launcher, reaper,
    };
    healthCheckIntervalMs = operationTimeout(healthCheckIntervalMs);
    reapIntervalMs = operationTimeout(reapIntervalMs);
    if (healthCheckIntervalMs) {
      this.#timers.push(setInterval(() => this.#checkHealth(), healthCheckIntervalMs).unref());
    }
    if (reapIntervalMs) {
      this.#timers.push(setInterval(() => { void this.reapZombies().catch(() => {}); }, reapIntervalMs).unref());
    }
    this.#pump();
  }

  async prewarm(browsers = this.#min) {
    this.#controller.signal.throwIfAborted();
    const target = Math.min(count(browsers, 'count'), this.#options.maxBrowsers);
    this.#min = target;
    const request = requestSignal(this.#options.acquireTimeoutMs, this.#controller.signal, 'Browser pool prewarm timed out');
    return new Promise((resolve, reject) => {
      const warmer = { target, finish: error => {
        this.#warmers.delete(warmer);
        request.clear();
        request.signal.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve();
      } };
      const abort = () => warmer.finish(this.#lastLaunchError && !this.#controller.signal.aborted
        ? new Error(request.signal.reason.message, { cause: this.#lastLaunchError }) : request.signal.reason);
      request.signal.addEventListener('abort', abort, { once: true });
      this.#warmers.add(warmer);
      this.#pump();
    });
  }

  async acquire({ timeout = this.#options.acquireTimeoutMs, signal, contextOptions } = {}) {
    this.#controller.signal.throwIfAborted();
    signal?.throwIfAborted();
    if (contextOptions !== undefined && (!contextOptions || typeof contextOptions !== 'object' || Array.isArray(contextOptions))) {
      throw new TypeError('contextOptions must be an object');
    }
    const deadline = requestSignal(operationTimeout(timeout), signal, 'Browser pool acquire timed out');
    return new Promise((resolve, reject) => {
      const request = { contextOptions, finish: (error, lease) => {
        if (!this.#requests.delete(request)) return false;
        this.#queue.delete(request);
        deadline.clear();
        deadline.signal.removeEventListener('abort', abort);
        if (lease) resolve(lease);
        else reject(error);
        return true;
      } };
      const abort = () => request.finish(deadline.signal.reason);
      deadline.signal.addEventListener('abort', abort, { once: true });
      this.#queue.add(request);
      this.#requests.add(request);
      this.#pump();
    });
  }

  #warmCount() {
    return [...this.#browsers].filter(browser => browser.uses < this.#options.maxContextUses).length;
  }

  #warmTarget() {
    return Math.max(this.#min, ...[...this.#warmers].map(warmer => warmer.target));
  }

  #pump() {
    if (this.#controller.signal.aborted) return;
    while (this.#queue.size) {
      const browser = [...this.#browsers].find(browser =>
        browser.leases.size + browser.pending < this.#options.maxContextsPerBrowser
        && browser.uses + browser.pending < this.#options.maxContextUses);
      if (!browser) break;
      const request = this.#queue.values().next().value;
      this.#queue.delete(request);
      browser.pending++;
      const allocation = this.#allocate(browser, request).finally(() => this.#allocating.delete(allocation));
      this.#allocating.add(allocation);
    }

    const warm = this.#warmCount();
    for (const warmer of this.#warmers) {
      if (warm >= warmer.target) warmer.finish();
    }
    const capacity = Math.min(this.#options.maxContextsPerBrowser, this.#options.maxContextUses);
    while (!this.#retryTimer && this.#browsers.size + this.#launching.size + this.#retiring.size < this.#options.maxBrowsers
      && (warm + this.#launching.size < this.#warmTarget() || this.#queue.size > this.#launching.size * capacity)) {
      const launch = this.#launch().finally(() => {
        this.#launching.delete(launch);
        this.#pump();
      });
      this.#launching.add(launch);
    }
    this.#scheduleIdle();
  }

  async #launch() {
    const signal = this.#controller.signal;
    const { profileDir, launcher, launchOptions } = this.#options;
    try {
      if (profileDir) await mkdir(profileDir, { recursive: true, mode: 0o700 });
      signal.throwIfAborted();
      const client = await launcher({ ...launchOptions, [profileParent]: profileDir }, signal);
      if (signal.aborted) {
        await client.close();
        return;
      }
      const browser = {
        id: randomUUID(), client, leases: new Set(), pending: 0, uses: 0, idleSince: performance.now(),
        controller: new AbortController(), disconnect: () => { void this.#retire(browser, true); },
      };
      this.#browsers.add(browser);
      client.once('disconnect', browser.disconnect);
      this.#stats.launches++;
      this.#failures = 0;
      this.#lastLaunchError = undefined;
    } catch (error) {
      if (signal.aborted) return;
      this.#stats.launchFailures++;
      this.#lastLaunchError = error;
      const backoff = Math.min(5_000, 100 * 2 ** Math.min(this.#failures++, 6));
      clearTimeout(this.#retryTimer);
      this.#retryTimer = setTimeout(() => {
        this.#retryTimer = undefined;
        this.#pump();
      }, backoff).unref();
    }
  }

  async #allocate(browser, request) {
    const { client, controller } = browser;
    let browserContextId;
    let creating = false;
    try {
      const { targetId, sessionId } = await bounded(async () => {
        creating = true;
        ({ browserContextId } = await client.send('Target.createBrowserContext', request.contextOptions));
        if (!browserContextId) throw new Error('Browser returned no context ID');
        controller.signal.throwIfAborted();
        if (!this.#requests.has(request)) return {};
        const { targetId } = await client.send('Target.createTarget', { url: 'about:blank', browserContextId });
        if (!targetId) throw new Error('Browser returned no target ID');
        controller.signal.throwIfAborted();
        if (!this.#requests.has(request)) return {};
        const { sessionId } = await client.send('Target.attachToTarget', { targetId, flatten: true });
        if (!sessionId) throw new Error('Browser returned no session ID');
        return { targetId, sessionId };
      }, 30_000, controller.signal);
      controller.signal.throwIfAborted();
      if (this.#requests.has(request)) {
        const leaseId = randomUUID();
        const record = { browser, browserContextId, leaseId };
        const lease = {
          leaseId, browserId: browser.id, browserContextId, targetId, sessionId, client,
          release: () => this.#release(record),
          destroy: async () => {
            if (this.#leases.has(leaseId)) await this.#retire(browser, true);
          },
        };
        this.#leases.set(leaseId, record);
        browser.leases.add(record);
        this.#stats.acquired++;
        request.finish(undefined, lease);
        browserContextId = undefined;
      }
    } catch (error) {
      request.finish(error);
      if (error.name === 'TimeoutError' || (creating && !browserContextId && typeof error.code !== 'number')) {
        void this.#retire(browser, true);
      }
    } finally {
      if (browserContextId) await this.#dispose(browser, browserContextId);
      if (creating) browser.uses++;
      browser.pending--;
      this.#becameIdle(browser);
    }
  }

  async #dispose(browser, browserContextId) {
    if (!this.#browsers.has(browser)) return;
    try {
      await bounded(() => browser.client.send('Target.disposeBrowserContext', { browserContextId }),
        5_000, browser.controller.signal);
    } catch {
      await this.#retire(browser, true);
    }
  }

  async release(leaseId) {
    const record = this.#leases.get(leaseId);
    if (!record) return false;
    await this.#release(record);
    return true;
  }

  #release(record) {
    if (!this.#leases.has(record.leaseId)) return Promise.resolve();
    return record.releasing ??= (async () => {
      const { browser, browserContextId, leaseId } = record;
      await this.#dispose(browser, browserContextId);
      if (this.#leases.delete(leaseId)) this.#stats.released++;
      browser.leases.delete(record);
      this.#becameIdle(browser);
    })();
  }

  #becameIdle(browser) {
    if (this.#browsers.has(browser) && !browser.pending && !browser.leases.size) {
      browser.idleSince = performance.now();
      if (browser.uses >= this.#options.maxContextUses) void this.#retire(browser);
    }
    this.#pump();
  }

  #retire(browser, crashed = false) {
    if (!this.#browsers.delete(browser)) return browser.retirement;
    browser.client.off('disconnect', browser.disconnect);
    browser.controller.abort(new Error(crashed ? 'Pooled browser disconnected' : 'Pooled browser closed'));
    for (const { leaseId } of browser.leases) this.#leases.delete(leaseId);
    browser.leases.clear();
    if (crashed) this.#stats.crashesRecovered++;
    const retirement = browser.retirement = Promise.resolve()
      .then(() => browser.client.close())
      .catch(() => {})
      .finally(() => {
        this.#retiring.delete(retirement);
        this.#pump();
      });
    this.#retiring.add(retirement);
    this.#pump();
    return retirement;
  }

  #scheduleIdle() {
    clearTimeout(this.#idleTimer);
    const { browserIdleMs } = this.#options;
    if (!browserIdleMs || this.#warmCount() <= this.#warmTarget()) return;
    const idle = [...this.#browsers].filter(browser => !browser.pending && !browser.leases.size)
      .sort((a, b) => a.idleSince - b.idleSince)[0];
    if (!idle) return;
    this.#idleTimer = setTimeout(() => { void this.#retire(idle); },
      Math.max(1, Math.ceil(idle.idleSince + browserIdleMs - performance.now()))).unref();
  }

  #checkHealth() {
    if (this.#health) return;
    this.#health = Promise.all([...this.#browsers].map(async browser => {
      try {
        await bounded(() => browser.client.send('Browser.getVersion'), 2_000, browser.controller.signal);
      } catch {
        if (!this.#controller.signal.aborted) await this.#retire(browser, true);
      }
    })).finally(() => { this.#health = undefined; });
  }

  reapZombies() {
    if (this.#reaping) return this.#reaping;
    if (this.#controller.signal.aborted) return Promise.reject(this.#controller.signal.reason);
    return this.#reaping = (async () => {
      const tracked = await Promise.all([...this.#browsers].map(async browser => {
        const { pid } = browser.client;
        if (!pid || processAlive(pid)) return 0;
        const group = process.platform === 'linux' && await linuxGroupHasLiveProcesses(pid);
        if (!this.#browsers.has(browser)) return 0;
        await this.#retire(browser, true);
        return group && !await linuxGroupHasLiveProcesses(pid) ? 1 : 0;
      }));
      await Promise.all(this.#retiring);
      const zombiesReaped = tracked.reduce((total, value) => total + value, 0);
      this.#stats.zombiesReaped += zombiesReaped;
      const { profileDir, reaper } = this.#options;
      const result = profileDir ? await reaper(profileDir) : { zombiesReaped: 0, profilesCleaned: 0 };
      this.#stats.zombiesReaped += result.zombiesReaped;
      this.#stats.profilesCleaned += result.profilesCleaned;
      return { ...result, zombiesReaped: result.zombiesReaped + zombiesReaped };
    })().finally(() => { this.#reaping = undefined; });
  }

  status() {
    const browsers = [...this.#browsers].map(browser => ({
      browserId: browser.id, pid: browser.client.pid, activeLeases: browser.leases.size, contextUses: browser.uses,
    }));
    return {
      browsers, totalBrowsers: browsers.length, healthyBrowsers: browsers.length,
      activeLeases: this.#leases.size, queuedWaiters: this.#queue.size, stats: { ...this.#stats },
    };
  }

  close() {
    return this.#closing ??= Promise.resolve().then(async () => {
      const error = new Error('Browser pool is closed');
      this.#controller.abort(error);
      for (const timer of this.#timers) clearInterval(timer);
      clearTimeout(this.#idleTimer);
      clearTimeout(this.#retryTimer);
      for (const request of this.#requests) request.finish(error);
      await Promise.all([...this.#leases.values()].map(record => this.#release(record)));
      for (const browser of this.#browsers) void this.#retire(browser);
      await Promise.allSettled([...this.#launching, ...this.#retiring, ...this.#allocating, this.#reaping, this.#health]);
    });
  }
}
