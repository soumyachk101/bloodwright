import { randomUUID } from 'node:crypto';
import { types } from 'node:util';

const invalidOptions = () => new Error('invalid-checkpoint-options');
export const invalidCheckpoint = () => new Error('invalid-checkpoint');
const validInt = (n, max) => Number.isSafeInteger(n) && n > 0 && n <= max;
const systemClock = () => performance.now();

export class CheckpointStore {
  #records = new Map();
  #timer;

  constructor(capacity = 32, clock = systemClock) {
    if (!validInt(capacity, 32)) throw invalidOptions();
    this.capacity = capacity;
    this.clock = clock;
  }

  #delete(handle) {
    const record = this.#records.get(handle);
    this.#records.delete(handle);
    record?.dispose?.();
  }

  #prune() {
    const now = this.clock();
    for (const [handle, record] of this.#records) {
      if (now >= record.expires) this.#delete(handle);
    }
  }

  #schedule() {
    if (this.clock !== systemClock) return;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (!this.#records.size) return;
    const expires = Math.min(...Array.from(this.#records.values(), record => record.expires));
    this.#timer = setTimeout(() => {
      this.#prune();
      this.#schedule();
    }, Math.max(1, Math.ceil(expires - this.clock()))).unref();
  }

  get size() {
    this.#prune();
    this.#schedule();
    return this.#records.size;
  }

  retain(record) {
    this.#prune();
    if (this.clock() >= record.expires) throw invalidCheckpoint();
    if (this.#records.size === this.capacity) this.#delete(this.#records.keys().next().value);
    const handle = Object.freeze(Object.create(null));
    this.#records.set(handle, record);
    this.#schedule();
    return handle;
  }

  take(handle, matches = () => true) {
    this.#prune();
    const record = this.#records.get(handle);
    if (!record || !matches(record)) {
      this.#schedule();
      throw invalidCheckpoint();
    }
    this.#delete(handle);
    this.#schedule();
    return record;
  }

  invalidate(owner) {
    this.#prune();
    for (const [handle, record] of this.#records) {
      if (record.owner === owner) this.#delete(handle);
    }
    this.#schedule();
  }
}

function dataRecord(value, keys) {
  if (value === null || typeof value !== 'object' || types.isProxy(value) || !Object.isFrozen(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw invalidOptions();
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!keys.includes(key) || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) throw invalidOptions();
  }
}

export function checkpointOptions(settings, steps) {
  dataRecord(settings, ['verify', 'ttlMs', 'budgetMs', 'maxAttempts']);
  const { verify, ttlMs = 300_000, budgetMs = 60_000, maxAttempts = 8 } = { __proto__: null, ...settings };
  if (typeof verify !== 'string' || !verify.trim() || verify.length > 4096
    || !validInt(ttlMs, 300_000) || !validInt(budgetMs, 60_000) || !validInt(maxAttempts, 100)
    || types.isProxy(steps) || !Array.isArray(steps) || !Object.isFrozen(steps) || steps.length > 256
    || Object.getPrototypeOf(steps) !== Array.prototype
    || Reflect.ownKeys(steps).length !== steps.length + 1) throw invalidOptions();

  for (let index = 0; index < steps.length; index++) {
    const field = Object.getOwnPropertyDescriptor(steps, index);
    if (!field?.enumerable || !Object.hasOwn(field, 'value')) throw invalidOptions();
    const step = field.value;
    dataRecord(step, ['action', 'target', 'value', 'text', 'key', 'force', 'timeout', 'readiness']);
    for (const [key, value] of Object.entries(step)) {
      if (key === 'readiness') {
        dataRecord(value, ['read', 'maxAttempts', 'timeoutMs']);
        if (typeof value.read !== 'function' || !validInt(value.maxAttempts, 100) || !validInt(value.timeoutMs, 60_000)) {
          throw invalidOptions();
        }
      } else if (!['boolean', 'number', 'string'].includes(typeof value)
        || (typeof value === 'string' && value.length > 16_384)
        || (typeof value === 'number' && !Number.isSafeInteger(value))) throw invalidOptions();
    }
  }
  return { verify, ttlMs, budgetMs, maxAttempts };
}

export function newCheckpoint(owner, page, steps, settings, deadline, timeout) {
  return {
    owner, page: new WeakRef(page), plan: new WeakRef(steps), settings: new WeakRef(settings),
    workflowId: randomUUID(), deadline, timeout, next: 0, attempts: 0, reads: 0,
    document: undefined, dispatched: false, entering: false,
  };
}

export function retainCheckpoint(store, state, page, signal) {
  const handle = store.retain(state);
  const owner = state.owner;
  const ref = state.page;
  const abort = signal && new WeakRef(signal);
  const closed = page.closedSignal && new WeakRef(page.closedSignal);
  const invalidate = () => store.invalidate(owner);
  const navigation = frame => { if (frame === ref.deref()?.mainFrame()) invalidate(); };
  state.dispose = () => {
    const current = ref.deref();
    current?.off('framenavigated', navigation);
    if (closed) closed.deref()?.removeEventListener('abort', invalidate);
    else current?.off('close', invalidate);
    abort?.deref()?.removeEventListener('abort', invalidate);
    state.dispose = undefined;
  };
  page.on('framenavigated', navigation);
  if (closed) closed.deref()?.addEventListener('abort', invalidate, { once: true });
  else page.on('close', invalidate);
  signal?.addEventListener('abort', invalidate, { once: true });
  return handle;
}

export function checkpointResult(state, last, checkpoint) {
  const results = Array.from({ length: state.next }, (_, stepIndex) => ({ stepIndex, outcome: 'completed' }));
  const outcomes = last ? [...results, last] : [...results];
  return {
    stepsCompleted: state.next, results, outcomes,
    outcome: {
      status: last?.outcome === 'unknown' ? 'uncertain' : last ? 'failed' : 'succeeded',
      retrySafe: false,
      evidence: { action: 'batch', dispatched: state.dispatched, ...(last && { reason: last.reason }) },
    },
    ...(checkpoint && { checkpoint }),
  };
}
