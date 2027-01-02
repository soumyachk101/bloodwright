import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CheckpointStore } from '../batch-checkpoint.js';
import { DirectPage } from '../direct-session.js';

test('expires exactly at TTL and never renews on access', () => {
  let now = 0;
  const store = new CheckpointStore(2, () => now);
  const handle = store.retain({ owner: {}, expires: 10 });
  now = 9;
  assert.equal(store.size, 1);
  now = 10;
  assert.equal(store.size, 0);
  assert.throws(() => store.take(handle), { message: 'invalid-checkpoint' });
});

test('evicts oldest paused records across sessions and never reuses a consumed handle', () => {
  const store = new CheckpointStore(1, () => 0);
  const first = store.retain({ owner: {}, expires: 10 });
  const record = { owner: {}, expires: 10 };
  for (let index = 0; index < 1000; index++) store.retain({ owner: {}, expires: 10 });
  const last = store.retain(record);
  assert.equal(store.size, 1);
  assert.throws(() => store.take(first), { message: 'invalid-checkpoint' });
  assert.equal(store.take(last), record);
  assert.equal(store.size, 0);
  assert.throws(() => store.take(last), { message: 'invalid-checkpoint' });
});

test('rejects invalid capacity and removes only the invalidated session', () => {
  for (const n of [0, -1, Infinity, NaN, 0.5, 33]) {
    assert.throws(() => new CheckpointStore(n), { message: 'invalid-checkpoint-options' });
  }
  const store = new CheckpointStore(2, () => 0);
  const owner = {};
  const a = store.retain({ owner, expires: 10 });
  const record = { owner: {}, expires: 10 };
  const b = store.retain(record);
  store.invalidate(owner);
  assert.throws(() => store.take(a), { message: 'invalid-checkpoint' });
  assert.equal(store.take(b), record);
});

test('direct target disposal leaves the public runner close event to its owner', () => {
  const page = new DirectPage({}, 'fixture-target');
  let closed = 0;
  let disposed = 0;
  page.on('close', () => { closed++; });
  page.closedSignal.addEventListener('abort', () => { disposed++; });
  page.dispose();
  page.dispose();
  assert.equal(closed, 0);
  assert.equal(disposed, 1);
});
