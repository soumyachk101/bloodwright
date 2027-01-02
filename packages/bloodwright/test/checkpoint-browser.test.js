import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SessionManager } from '../session.js';

const executablePath = process.env.BLOODWRIGHT_TEST_CHROME;
const setup = encodeURIComponent(`<input id="first"><input id="second"><button>Submit</button>
<script>
window.fills = 0;
window.submits = 0;
document.addEventListener('input', () => ++fills);
document.querySelector('button').onclick = () => ++submits;
</script>`);
const url = 'data:text/html,' + setup;
const freeze = steps => Object.freeze(steps.map(Object.freeze));
const known = read => Object.freeze({ read, maxAttempts: 3, timeoutMs: 1000 });

for (const driver of ['direct', 'playwright']) {
  test(`${driver} resumes only the paused index and one concurrent caller consumes the handle`, {
    skip: !executablePath && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 30_000,
  }, async t => {
    const manager = new SessionManager({ driver });
    t.after(() => manager.closeAll());
    await manager.open({ url, executablePath, engine: 'chromium' });
    let ready = false;
    const steps = freeze([
      { action: 'fill', target: '#first', value: 'synthetic-private-canary' },
      { action: 'fill', target: '#second', value: 'second' },
      { action: 'click', target: 'button', readiness: known(() => ready) },
    ]);
    const checkpoint = Object.freeze({ verify: 'fills === 2 && submits === 0', budgetMs: 10000 });
    const options = { steps, recovery: true, checkpoint };
    const paused = await manager.batch(undefined, options);
    assert.deepEqual(paused.outcomes.map(step => step.outcome), ['completed', 'completed', 'pre-dispatch']);
    assert.equal(paused.checkpoint?.status, 'paused');
    assert.doesNotMatch(JSON.stringify(paused), /synthetic-private-canary/);
    const resume = paused.checkpoint.handle;
    await assert.rejects(manager.batch('another-session', { ...options, resume }), /invalid-checkpoint/);
    ready = true;
    const results = await Promise.allSettled([
      manager.batch(undefined, { ...options, resume }),
      manager.batch(undefined, { ...options, resume }),
    ]);
    assert.equal(results[0].status, 'fulfilled');
    assert.equal(results[1].status, 'rejected');
    assert.deepEqual(results[0].value.outcomes, [0, 1, 2].map(stepIndex => ({ stepIndex, outcome: 'completed' })));
    assert.deepEqual((await manager.eval({ expression: '[fills, submits]' })).value, [2, 1]);
  });

  test(`${driver} checks the resumed index without reapplying its verifier to later steps`, {
    skip: !executablePath && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 30_000,
  }, async t => {
    const manager = new SessionManager({ driver });
    t.after(() => manager.closeAll());
    await manager.open({ url, executablePath, engine: 'chromium' });
    let ready = false;
    const steps = freeze([
      { action: 'fill', target: '#first', value: 'first' },
      { action: 'fill', target: '#second', value: 'second', readiness: known(() => ready) },
      { action: 'click', target: 'button' },
    ]);
    const checkpoint = Object.freeze({ verify: 'stepIndex === 1' });
    const options = { recovery: true, checkpoint, steps };
    const paused = await manager.batch(undefined, { ...options, resume: undefined });
    assert.equal(paused.stepsCompleted, 1);
    assert.equal(paused.checkpoint?.status, 'paused');
    ready = true;
    const resumed = await manager.batch(undefined, { ...options, resume: paused.checkpoint.handle });
    assert.deepEqual(resumed.outcomes, [0, 1, 2].map(stepIndex => ({ stepIndex, outcome: 'completed' })));
    assert.deepEqual((await manager.eval({ expression: '[fills, submits]' })).value, [2, 1]);
  });
}

test('rejects invalid checkpoint configuration before a readiness read', async () => {
  const manager = new SessionManager();
  let reads = 0;
  const steps = freeze([{ action: 'click', target: 'button', readiness: known(() => { reads++; return false; }) }]);
  for (const ttlMs of [0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
    const checkpoint = Object.freeze({ ttlMs, verify: 'true' });
    await assert.rejects(manager.batch(undefined, { recovery: true, steps, checkpoint }), /invalid-checkpoint-options/);
  }
  const settings = Object.freeze({ verify: 'true' });
  await assert.rejects(manager.batch(undefined, {
    recovery: true, checkpoint: settings, steps: Object.freeze(Array(257).fill(steps[0])),
  }), /invalid-checkpoint-options/);
  await assert.rejects(manager.batch(undefined, {
    recovery: true, checkpoint: settings, steps: [...steps],
  }), /invalid-checkpoint-options/);
  assert.equal(reads, 0);
});

test('rejects non-enumerable checkpoint plan fields and settings', async () => {
  const manager = new SessionManager();
  const hidden = (object, key, value) => Object.freeze(Object.defineProperty(object, key, { value, enumerable: false }));
  const checkpoint = Object.freeze({ verify: 'true' });
  const readiness = known(() => false);
  const click = Object.freeze({ action: 'click', target: 'button' });
  const valid = { recovery: true, checkpoint, steps: Object.freeze([click]) };
  for (const options of [
    { steps: Object.freeze([hidden({ ...click }, 'readiness', readiness)]) },
    { steps: freeze([{ ...click, readiness: hidden({ ...readiness }, 'read', readiness.read) }]) },
    { steps: hidden([click], '0', click) },
    { checkpoint: hidden({ ...checkpoint }, 'ttlMs', 10) },
  ]) {
    await assert.rejects(manager.batch(undefined, { ...valid, ...options }), { message: 'invalid-checkpoint-options' });
  }
});

test('validates the batch timeout without relying on step timeouts', async () => {
  const manager = new SessionManager();
  const checkpoint = Object.freeze({ verify: 'true' });
  const timeout = { value: 'synthetic-private-timeout' };
  for (const steps of [freeze([]), freeze([{ action: 'wait', target: 0, timeout: 100 }])]) {
    await assert.rejects(manager.batch(undefined, { recovery: true, checkpoint, steps, timeout }), {
      message: 'invalid-checkpoint-options',
    });
  }
});

test('an undefined resume without checkpoint settings leaves ordinary batch mode unchanged', async () => {
  const manager = new SessionManager();
  const result = await manager.batch(undefined, { steps: [], resume: undefined });
  assert.equal(result.stepsCompleted, 0);
  assert.equal(result.outcome.status, 'succeeded');
});

test('handles repeated pauses, drift, abort, disposal and forged plans', {
  skip: !executablePath && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 30_000,
}, async t => {
  const manager = new SessionManager();
  const other = new SessionManager();
  t.after(() => manager.closeAll());
  await manager.open({ url, executablePath, engine: 'chromium' });
  const rejectHandle = { message: 'invalid-checkpoint' };
  let ready = false;
  const checkpoint = Object.freeze({ verify: 'window.expected !== false', maxAttempts: 3 });
  const steps = freeze([{ action: 'click', target: 'button', readiness: known(() => ready) }]);
  const options = { recovery: true, steps, checkpoint };
  const controller = new AbortController();
  const make = () => manager.batch(undefined, options);
  const { checkpoint: first } = await manager.batch(undefined, options, controller.signal);
  await assert.rejects(other.batch(undefined, { ...options, resume: first.handle }), rejectHandle);
  await assert.rejects(manager.batch(undefined, { ...options, resume: {}, steps }), rejectHandle);
  await assert.rejects(manager.batch(undefined, { ...options, resume: first.handle, steps: freeze([...steps]) }), rejectHandle);
  const { checkpoint: second } = await manager.batch(undefined, { ...options, resume: first.handle });
  assert.equal(second.workflowId, first.workflowId);
  assert.notEqual(second.handle, first.handle);
  await assert.rejects(manager.batch(undefined, { ...options, resume: first.handle }), rejectHandle);
  const exhausted = await manager.batch(undefined, { ...options, resume: second.handle });
  assert.equal(exhausted.outcomes[0].reason, 'attempt-limit');
  assert.equal(exhausted.checkpoint, undefined);

  const aborter = new AbortController();
  const aborted = await manager.batch(undefined, options, aborter.signal);
  aborter.abort();
  await assert.rejects(manager.batch(undefined, { ...options, resume: aborted.checkpoint.handle }), rejectHandle);
  const drift = await make();
  // A programmatic page operation can change the expected document state.
  await manager.eval({ expression: 'window.expected = false' });
  ready = true;
  await assert.rejects(manager.batch(undefined, { ...options, resume: drift.checkpoint.handle }), rejectHandle);
  assert.equal((await manager.eval({ expression: 'submits' })).value, 0);
  ready = false;
  const beforeResize = await make();
  await manager.resize({ width: 900, height: 700 });
  ready = true;
  await assert.rejects(manager.batch(undefined, { ...options, resume: beforeResize.checkpoint.handle }), rejectHandle);
  assert.equal((await manager.eval({ expression: 'submits' })).value, 0);
  ready = false;
  const badState = Object.freeze({ verify: 'window.expected === true' });
  const beforeBadState = await manager.batch(undefined, { ...options, checkpoint: badState });
  ready = true;
  await assert.rejects(manager.batch(undefined, {
    ...options, checkpoint: badState, resume: beforeBadState.checkpoint.handle,
  }), rejectHandle);
  assert.equal((await manager.eval({ expression: 'submits' })).value, 0);

  const queued = manager.wait({ target: 150 });
  const tooLate = await manager.batch(undefined, { ...options, checkpoint: Object.freeze({ verify: 'true', budgetMs: 10 }) });
  assert.deepEqual(tooLate.outcomes, [{ stepIndex: 0, outcome: 'pre-dispatch', reason: 'deadline' }]);
  await queued;
  assert.equal((await manager.eval({ expression: 'submits' })).value, 0);

  const traceDir = await mkdtemp(join(tmpdir(), 'bw-checkpoint-trace-'));
  t.after(() => rm(traceDir, { recursive: true, force: true }));
  const trace = join(traceDir, 'trace.json');
  await manager.runTraceStart({ path: trace });
  await assert.rejects(manager.batch(undefined, {
    ...options, steps: freeze([{ action: 'fill', target: '#first', value: 'synthetic-trace-canary' }]),
  }), { message: 'checkpoint-trace-active' });
  await manager.runTraceStop();
  assert.doesNotMatch(await readFile(trace, 'utf8'), /synthetic-trace-canary/);

  ready = false;
  const abandoned = await make();
  await manager.closeAll();
  await assert.rejects(manager.batch(undefined, { ...options, resume: abandoned.checkpoint.handle }), rejectHandle);
});

test('a committed local transaction with lost CDP acknowledgment is terminal', {
  skip: !executablePath && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 30_000,
}, async t => {
  const { DirectPage } = await import('../direct-session.js');
  const manager = new SessionManager({ driver: 'direct' });
  const committed = Promise.withResolvers();
  let posts = 0, releases = 0;
  const server = createServer((req, res) => {
    if (req.method === 'POST') {
      posts++;
      committed.resolve();
      res.writeHead(204).end();
    } else res.setHeader('Content-Type', 'text/html').end(
      '<form method="post" target="sink"><button>Commit mock transaction</button></form><iframe name="sink"></iframe>');
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(async () => {
    try { await manager.closeAll(); }
    finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  });
  await manager.open({ url: 'http://127.0.0.1:' + server.address().port, executablePath, engine: 'chromium' });
  const send = DirectPage.prototype.send;
  t.mock.method(DirectPage.prototype, 'send', async function (method, params, onDispatch) {
    const result = await send.call(this, method, params, onDispatch);
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
      releases++;
      await committed.promise;
      throw new Error('synthetic-private-acknowledgment');
    }
    return result;
  });
  const click = { action: 'click', target: 'button' };
  const result = await manager.batch(undefined, {
    recovery: true, stopOnError: false, steps: freeze([click, click]),
    checkpoint: Object.freeze({ verify: 'true' }),
  });
  assert.deepEqual(result.outcomes, [{ stepIndex: 0, outcome: 'unknown', reason: 'reconciliation-required' }]);
  assert.equal(result.checkpoint, undefined);
  assert.equal(result.outcome.status, 'uncertain');
  assert.deepEqual([posts, releases], [1, 1]);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-private-acknowledgment/);
});
