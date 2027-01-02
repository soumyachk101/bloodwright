function parseTime(value = Date.now()) {
  const time = new Date(value).getTime();
  if (!Number.isFinite(time)) throw new Error('Invalid clock date: ' + value);
  return time;
}

function parseTicks(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) throw new Error('Invalid clock ticks: ' + value);
    return value;
  }
  if (value === '') return 0;
  if (typeof value !== 'string' || !/^(\d\d:){0,2}\d\d?$/.test(value)) {
    throw new Error("Clock only understands numbers, 'mm:ss' and 'hh:mm:ss'");
  }
  const parts = value.split(':').map(Number);
  if (parts.some(part => part >= 60)) throw new Error('Invalid clock ticks: ' + value);
  return parts.reduce((total, part) => total * 60 + part, 0) * 1_000;
}

function installClock(state) {
  if (window !== window.top) return;
  const key = Symbol.for('bloodwright.clock');
  if (globalThis[key]) return globalThis[key].restore(state);

  const NativeDate = Date;
  const nativeNow = performance.now.bind(performance);
  const nativeSetTimeout = setTimeout.bind(globalThis);
  const nativeClearTimeout = clearTimeout.bind(globalThis);
  const nativeRequestFrame = requestAnimationFrame.bind(globalThis);
  const nativeCancelFrame = cancelAnimationFrame.bind(globalThis);
  const channel = new MessageChannel();
  const timerIdStart = 1_000_000_000_000;
  const timers = new Map();
  const maxDelay = 2_147_483_647;
  let nextId = timerIdStart;
  let ticks, paused, fixed, offset, anchorTicks, anchorTime, wake;
  let advancing = false;
  let pending = Promise.resolve();

  function enqueue(task) {
    const result = pending.then(task);
    pending = result.catch(() => {});
    return result;
  }

  function now() {
    return paused || advancing ? ticks : Math.max(ticks, anchorTicks + Math.floor(nativeNow() - anchorTime));
  }

  function wallTime() {
    return fixed ? offset : offset + now();
  }

  function reanchor() {
    anchorTicks = ticks;
    anchorTime = nativeNow();
  }

  function firstTimer() {
    let next;
    for (const timer of timers.values()) {
      if (!next || timer.at < next.at) next = timer;
    }
    return next;
  }

  function disarm() {
    nativeClearTimeout(wake);
    wake = undefined;
  }

  // Native time drives the same timer queue as manual advances.
  function arm() {
    disarm();
    if (advancing || paused) return;
    const next = firstTimer();
    if (!next) return;
    wake = nativeSetTimeout(() => {
      wake = undefined;
      void enqueue(async () => {
        try {
          if (!paused) await advance(now());
        } finally {
          arm();
        }
      }).catch(error => globalThis.reportError(error));
    }, Math.min(maxDelay, next.at - now()));
  }

  function schedule(frame, repeat, callback, delay, args) {
    const start = now();
    let duration = frame ? 16 - start % 16 : Math.max(0, Math.trunc(Number(delay) || 0));
    if (duration > maxDelay) duration = 1;
    const id = nextId++;
    const at = start + (duration || (advancing ? 1 : 0));
    timers.set(id, { id, frame, callback, args, at, period: repeat ? Math.max(1, duration) : 0 });
    arm();
    return id;
  }

  function cancel(id, frame) {
    id = Number(id);
    if (id < timerIdStart) return (frame ? nativeCancelFrame : nativeClearTimeout)(id);
    if (timers.get(id)?.frame === frame) {
      timers.delete(id);
      arm();
    }
  }

  async function advance(target, skip) {
    if (skip) {
      for (const timer of timers.values()) timer.at = Math.max(timer.at, target);
    }
    advancing = true;
    let failed = false, firstError;
    try {
      for (let timer; (timer = firstTimer()) && timer.at <= target;) {
        ticks = Math.max(ticks, timer.at);
        if (timer.period) timer.at = ticks + timer.period;
        else timers.delete(timer.id);
        try {
          if (typeof timer.callback === 'function') {
            Reflect.apply(timer.callback, globalThis, timer.frame ? [ticks] : timer.args);
          } else {
            (0, eval)(String(timer.callback));
          }
        } catch (error) {
          if (!failed) firstError = error;
          failed = true;
        }
        await new Promise(resolve => {
          channel.port1.onmessage = resolve;
          channel.port2.postMessage(null);
        });
        channel.port1.onmessage = null;
      }
      ticks = target;
      if (failed) throw firstError;
    } finally {
      advancing = false;
    }
  }

  function restore(state) {
    const elapsed = state.paused ? 0 : Math.max(0, NativeDate.now() - state.realTime);
    ticks = state.ticks + elapsed;
    paused = state.paused;
    fixed = state.fixed;
    offset = fixed ? state.time : state.time - state.ticks;
    reanchor();
    arm();
  }

  function snapshot() {
    const current = now();
    return { ticks: current, time: fixed ? offset : offset + current, realTime: NativeDate.now(), paused, fixed };
  }

  async function apply(operation, value) {
    const current = now();
    if (operation === 'install' || operation === 'setSystemTime' || operation === 'setFixedTime') {
      fixed = operation === 'setFixedTime';
      offset = fixed ? value : value - current;
    } else if (operation === 'resume') {
      if (paused) {
        paused = false;
        reanchor();
      }
    } else {
      const amount = operation === 'pauseAt' ? value - (fixed ? offset : offset + current)
        : operation === 'fastForward' ? Math.trunc(value) : Math.ceil(value);
      if (amount < 0) throw new Error('Cannot fast-forward the clock to the past');
      if (operation === 'pauseAt') paused = true;
      disarm();
      try {
        await advance(current + amount, operation !== 'runFor');
        if (operation === 'pauseAt') offset = fixed ? value : value - ticks;
      } finally {
        reanchor();
      }
    }
  }

  globalThis[key] = {
    native: {
      setTimeout: nativeSetTimeout,
      clearTimeout: nativeClearTimeout,
      requestAnimationFrame: nativeRequestFrame,
      cancelAnimationFrame: nativeCancelFrame,
    },
    restore,
    run: (operation, value) => enqueue(async () => {
      try {
        await apply(operation, value);
        return { state: snapshot() };
      } catch (error) {
        return { state: snapshot(), error: error?.message ?? String(error) };
      } finally {
        arm();
      }
    }),
  };
  restore(state);
  globalThis.Date = new Proxy(NativeDate, {
    apply: () => new NativeDate(wallTime()).toString(),
    construct: (target, args, newTarget) => Reflect.construct(target, args.length ? args : [wallTime()], newTarget),
    get: (target, property, receiver) => property === 'now' ? wallTime : Reflect.get(target, property, receiver),
  });
  Object.defineProperty(performance, 'now', { configurable: true, writable: true, value: now });
  globalThis.setTimeout = (callback, delay, ...args) => schedule(false, false, callback, delay, args);
  globalThis.setInterval = (callback, delay, ...args) => schedule(false, true, callback, delay, args);
  globalThis.clearTimeout = globalThis.clearInterval = id => cancel(id, false);
  globalThis.requestAnimationFrame = callback => {
    if (typeof callback !== 'function') throw new TypeError('requestAnimationFrame requires a callback');
    return schedule(true, false, callback);
  };
  globalThis.cancelAnimationFrame = id => cancel(id, true);
}

export class Clock {
  #script;
  #pending = Promise.resolve();

  constructor(page, addInitScript) {
    this.page = page;
    this.addInitScript = addInitScript;
  }

  async #update(operation, value) {
    if (!this.#script) {
      const realTime = Date.now();
      const state = {
        time: value !== undefined && !['fastForward', 'runFor'].includes(operation) ? value : realTime,
        ticks: 0, realTime, paused: operation === 'pauseAt', fixed: operation === 'setFixedTime',
      };
      this.#script = await this.addInitScript(installClock, state);
      await this.page.evaluate(installClock, state);
      if (operation !== 'fastForward' && operation !== 'runFor') return;
    }
    const result = await this.page.evaluate(({ operation, value }) =>
      globalThis[Symbol.for('bloodwright.clock')].run(operation, value), { operation, value });
    const previous = this.#script;
    this.#script = await this.addInitScript(installClock, result.state);
    await this.page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: previous });
    if (result.error !== undefined) throw new Error(result.error);
  }

  #run(operation, value) {
    const result = this.#pending.then(() => this.#update(operation, value));
    this.#pending = result.catch(() => {});
    return result;
  }

  async install({ time } = {}) { await this.#run('install', parseTime(time)); }
  async fastForward(ticks) { await this.#run('fastForward', parseTicks(ticks)); }
  async runFor(ticks) { await this.#run('runFor', parseTicks(ticks)); }
  async pauseAt(time) { await this.#run('pauseAt', parseTime(time)); }
  resume() { return this.#run('resume'); }
  async setFixedTime(time) { await this.#run('setFixedTime', parseTime(time)); }
  async setSystemTime(time) { await this.#run('setSystemTime', parseTime(time)); }
}
