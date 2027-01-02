import assert from 'node:assert/strict';
import { closeSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { SessionManager } from 'bloodwright-core/session';
import { runRecoveryBatch } from '../batch-recovery.js';

const invalid = { action: 'fill', target: 'input' };
const step = { action: 'click', target: 'button' };
const secret = 'synthetic-private-value';

test('legacy batch keeps its exact failure shape and continuation policy', async () => {
  const manager = new SessionManager();
  const error = 'Batch fill requires a string value';
  const outcome = { status: 'failed', retrySafe: true, evidence: { action: 'batch', dispatched: false, reason: error } };
  const failure = { action: 'fill', stepIndex: 0, error, outcome: {
    ...outcome, evidence: { ...outcome.evidence, action: 'fill', target: 'input' },
  } };
  const steps = [invalid, invalid];
  assert.deepEqual(await manager.batch(undefined, { steps }), {
    stepsCompleted: 0, results: [failure], ...failure, outcome,
  });
  assert.deepEqual(await manager.batch(undefined, { steps, stopOnError: false }), {
    stepsCompleted: 0, results: [failure, { ...failure, stepIndex: 1 }], outcome,
  });
});

test('recovery distinguishes invalid steps from dispatch without leaking input', async () => {
  const manager = new SessionManager();
  const result = await manager.batch(undefined, { recovery: true, steps: [{ action: secret }, invalid] });
  assert.deepEqual(result.outcomes, [{ stepIndex: 0, outcome: 'pre-dispatch', reason: 'invalid-step' }]);
  assert.equal(result.stepsCompleted, 0);
  assert.ok(!JSON.stringify(result).includes(secret));
});

test('validation and invalid readiness checks dispatch nothing and expose no raw errors', async () => {
  let calls = 0;
  const readiness = { maxAttempts: 2, timeoutMs: 100, read: async () => { throw new Error(secret); } };
  const result = await runRecoveryBatch({
    steps: [invalid, { ...step, readiness }], stopOnError: false,
    validate(action) { if (action === 'fill') throw new Error(secret); },
    dispatch() { calls++; },
  });
  assert.equal(calls, 0);
  assert.deepEqual(result.outcomes.map(entry => entry.reason), ['invalid-step', 'invalid-step']);
  assert.ok(!JSON.stringify(result).includes(secret));
});

test('an unavailable page stops subsequent actions before dispatch', async () => {
  const manager = new SessionManager();
  const result = await manager.batch(undefined, { recovery: true, steps: [step, step], stopOnError: false });
  assert.deepEqual(result.outcomes, [{ stepIndex: 0, outcome: 'pre-dispatch', reason: 'unavailable' }]);
});

test('an invalid inherited timeout is rejected before readiness', async () => {
  const manager = new SessionManager();
  let reads = 0;
  const readiness = { maxAttempts: 1, timeoutMs: 100, read() { reads++; return true; } };
  const result = await manager.batch(undefined, { recovery: true, timeout: -1,
    steps: [{ action: 'open', url: 'about:blank', readiness }] });
  assert.equal(reads, 0);
  assert.deepEqual(result.outcomes, [{ stepIndex: 0, outcome: 'pre-dispatch', reason: 'invalid-step' }]);
  assert.equal(result.outcome.status, 'failed');
  assert.equal(result.outcome.evidence.dispatched, false);
});

test('a lost response after a local commit halts the batch even with stopOnError false', async t => {
  const commits = [];
  const server = createServer((request, response) => {
    commits.push([request.url, request.headers['idempotency-key']]);
    response.destroy();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  for (const path of ['/form', '/transaction']) {
    const calls = [];
    const result = await runRecoveryBatch({
      steps: [step, { action: 'fill', value: secret }, step], stopOnError: false,
      validate() {},
      async dispatch(params) {
        calls.push(params.action);
        if (params.action === 'fill') {
          await fetch('http://127.0.0.1:' + server.address().port + path, {
            method: 'POST', body: params.value,
          }).catch(() => { throw new Error('Timeout ' + secret); });
        }
      },
    });
    assert.deepEqual(calls, ['click', 'fill']);
    assert.equal(result.stepsCompleted, 1);
    assert.deepEqual(result.outcomes, [
      { stepIndex: 0, outcome: 'completed' },
      { stepIndex: 1, outcome: 'unknown', reason: 'reconciliation-required' },
    ]);
    assert.ok(!JSON.stringify(result).includes(secret));
  }
  assert.deepEqual(commits, [['/form', undefined], ['/transaction', undefined]]);
});

test('only explicit incomplete readiness reads retry, with stable local identity', async () => {
  const reads = [], calls = [];
  const readiness = { read: id => { reads.push(id); return reads.length === 2; }, maxAttempts: 3, timeoutMs: 1000 };
  const result = await runRecoveryBatch({
    steps: [step, { action: 'press', readiness }], validate() {},
    dispatch: params => { calls.push(params.action); },
  });
  assert.equal(result.stepsCompleted, 2);
  assert.deepEqual(calls, ['click', 'press']);
  assert.equal(reads.length, 2);
  assert.equal(reads[0].stepIndex, 1);
  assert.ok(reads[0].workflowId);
  assert.deepEqual(reads[0], reads[1]);
});

test('validation, attempts and elapsed time bound pre-dispatch work', async () => {
  for (const [maxAttempts, timeoutMs, count, reason] of [
    [0, 1000, 0, 'invalid-step'], [2, 1000, 2, 'attempt-limit'], [5, 1, 1, 'deadline'],
  ]) {
    let reads = 0, calls = 0;
    const readiness = { read: () => { reads++; return false; }, maxAttempts, timeoutMs };
    const result = await runRecoveryBatch({
      steps: [{ ...step, readiness }], validate() {}, dispatch() { calls++; },
    });
    assert.equal(calls, 0);
    assert.equal(reads, count);
    assert.deepEqual(result.outcomes, [{ stepIndex: 0, outcome: 'pre-dispatch', reason }]);
  }
});

test('abort and session close interrupt readiness without dispatching', async () => {
  for (const mode of ['before', 'during', 'close']) {
    const manager = new SessionManager();
    const controller = new AbortController();
    if (mode === 'before') controller.abort();
    let reads = 0;
    const readiness = { maxAttempts: 3, timeoutMs: 1000, read() {
      reads++;
      setImmediate(() => mode === 'close' ? manager.close() : controller.abort());
      return false;
    } };
    const work = manager.batch(undefined, { recovery: true, steps: [{ ...step, readiness }] }, controller.signal);
    if (mode === 'close') assert.equal((await work).outcomes[0].reason, 'session-closed');
    else await assert.rejects(work, { name: 'AbortError' });
    assert.equal(reads, mode === 'before' ? 0 : 1);
    await manager.closeAll();
  }
});

const executablePath = process.env.BLOODWRIGHT_TEST_CHROME;
test('a completed click and a pre-dispatch failure do not make a batch uncertain',
  { skip: !executablePath, timeout: 30_000 }, async t => {
    const manager = new SessionManager();
    t.after(() => manager.closeAll());
    await manager.open({ engine: 'chromium', executablePath,
      url: 'data:text/html,<button onclick="this.textContent++">0</button>' });
    const result = await manager.batch(undefined, { recovery: true, timeout: -1,
      steps: [{ ...step, timeout: 1000 }, step] });
    assert.deepEqual(result.outcomes, [
      { stepIndex: 0, outcome: 'completed' },
      { stepIndex: 1, outcome: 'pre-dispatch', reason: 'invalid-step' },
    ]);
    assert.equal(result.outcome.status, 'failed');
    assert.equal(result.outcome.evidence.dispatched, true);
    assert.equal(result.outcome.retrySafe, false);
    assert.equal((await manager.text({ target: 'button' })).text, '1');
  });

test('session preserves completed actions across observation failure and stops after ambiguous dispatch',
  { skip: !executablePath, timeout: 30_000 }, async t => {
    const manager = new SessionManager();
    t.after(() => manager.closeAll());
    await manager.open({ engine: 'chromium', executablePath,
      url: 'data:text/html,<button onclick="this.textContent++">0</button>' });
    const result = await manager.batch(undefined, { recovery: true, stopOnError: false, steps: [
      invalid, { ...step, snapshot: 'full', selector: '.missing' },
      { ...step, target: '.missing-' + secret, timeout: 100 }, step,
    ] });
    assert.equal(result.stepsCompleted, 1);
    assert.deepEqual(result.outcomes.map(entry => entry.outcome), ['pre-dispatch', 'completed', 'unknown']);
    assert.equal(result.results[0].snapshotError, 'observation-failed');
    assert.equal((await manager.text({ target: 'button' })).text, '1');
    assert.ok(!JSON.stringify(result).includes(secret));
  });

test('a form commits once when the click acknowledgment is lost', { skip: !executablePath, timeout: 30_000 }, async t => {
  const { DirectPage } = await import('../direct-session.js');
  const manager = new SessionManager({ driver: 'direct' });
  let commits = 0;
  const committed = Promise.withResolvers();
  const server = createServer((request, response) => {
    if (request.method === 'POST') {
      commits++;
      committed.resolve();
      // Lose only the browser acknowledgment. A broken HTTP connection can trigger browser retries.
      response.writeHead(204).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/html' }).end(
      '<form method="post" target="sink"><button>Submit</button></form><iframe name="sink"></iframe>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  t.after(() => manager.closeAll());
  await manager.open({ engine: 'chromium', executablePath, url: 'http://127.0.0.1:' + server.address().port });
  const send = DirectPage.prototype.send;
  let releases = 0;
  t.mock.method(DirectPage.prototype, 'send', async function (method, params, onDispatch) {
    const reply = await send.call(this, method, params, onDispatch);
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
      releases++;
      await committed.promise;
      throw new Error('Disconnected ' + secret);
    }
    return reply;
  });
  const result = await manager.batch(undefined, { recovery: true, stopOnError: false,
    steps: [{ action: 'wait', target: 1 }, step, step] });
  assert.deepEqual(result.outcomes, [
    { stepIndex: 0, outcome: 'completed' },
    { stepIndex: 1, outcome: 'unknown', reason: 'reconciliation-required' },
  ]);
  assert.equal(result.outcome.status, 'uncertain');
  assert.equal(result.outcome.retrySafe, false);
  assert.equal(result.outcome.evidence.dispatched, true);
  assert.equal(commits, 1);
  assert.equal(releases, 1);
  assert.ok(!JSON.stringify(result).includes(secret));
});

test('an incomplete positional read retries without repeating the previous action', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bloodwright-read-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'fixture');
  writeFileSync(path, 'AB');
  const sizes = [], actions = [];
  const buffer = Buffer.alloc(4);
  const readiness = { maxAttempts: 3, timeoutMs: 1000, read() {
    const fd = openSync(path, 'r');
    try {
      sizes.push(readSync(fd, buffer, 0, buffer.length, 0));
      return sizes.at(-1) === buffer.length;
    } finally {
      closeSync(fd);
    }
  } };
  const work = runRecoveryBatch({
    steps: [step, { action: 'press', readiness }], validate() {},
    dispatch({ action }) { actions.push(action); },
  });
  // The producer completes the local fixture after the first short read.
  await Promise.resolve();
  writeFileSync(path, 'ABCD');
  const result = await work;
  assert.deepEqual(sizes, [2, 4]);
  assert.equal(buffer.toString(), 'ABCD');
  assert.deepEqual(actions, ['click', 'press']);
  assert.equal(result.stepsCompleted, 2);
});

test('cancellation during the last preflight check prevents dispatch', async () => {
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(runRecoveryBatch({
    steps: [step], signal: controller.signal, validate() {},
    available() { controller.abort(); return true; },
    dispatch() { calls++; },
  }), { name: 'AbortError' });
  assert.equal(calls, 0);
});

test('closing while a reference resolves prevents a late click', { skip: !executablePath, timeout: 30_000 }, async t => {
  const { DirectPage } = await import('../direct-session.js');
  const manager = new SessionManager({ driver: 'direct' });
  t.after(() => manager.closeAll());
  const { snapshot } = await manager.open({ engine: 'chromium', executablePath,
    url: 'data:text/html,<button>Submit</button>', snapshot: 'full' });
  const [, ref] = snapshot.text.match(/button "Submit" \[ref=(e\d+)\]/);
  let calls = 0, closing;
  t.mock.method(DirectPage.prototype, 'withRef', async (_, operation) => {
    closing = manager.close();
    return operation({ click() { calls++; } }, true);
  });
  const result = await manager.batch(undefined, { recovery: true, steps: [{ ...step, target: '@' + ref }] });
  await closing;
  assert.equal(calls, 0);
  assert.equal(result.outcomes[0].outcome, 'unknown');
  assert.equal((await manager.status()).open, false);
});

test('invalid recovery snapshot options do not echo private input', async () => {
  const manager = new SessionManager();
  await assert.rejects(manager.batch(undefined, { recovery: true, steps: [], snapshot: secret }),
    error => !error.message.includes(secret));
});

test('invalid recovery snapshot options do not expose the current URL',
  { skip: !executablePath, timeout: 30_000 }, async t => {
    const manager = new SessionManager();
    t.after(() => manager.closeAll());
    await manager.open({ engine: 'chromium', executablePath, url: 'data:text/html,' + secret });
    await assert.rejects(manager.batch(undefined, { recovery: true, steps: [], snapshot: 'invalid' }), error => {
      assert.equal(error.message, 'Invalid batch observation options');
      assert.deepEqual(error.outcome.evidence, {
        action: 'batch', dispatched: false, reason: 'Invalid batch observation options',
      });
      return true;
    });
  });

test('recovery traces redact filled values echoed in the page title',
  { skip: !executablePath, timeout: 30_000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'bloodwright-recovery-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'trace.json');
    const manager = new SessionManager();
    t.after(() => manager.closeAll());
    await manager.open({ engine: 'chromium', executablePath,
      url: 'data:text/html,<input oninput="document.title=this.value">' });
    await manager.runTraceStart({ path });
    const result = await manager.batch(undefined, { recovery: true,
      steps: [{ action: 'fill', target: 'input', value: secret }] });
    await manager.runTraceStop();
    const trace = readFileSync(path, 'utf8');
    const [event] = JSON.parse(trace).events;
    assert.equal(result.stepsCompleted, 1);
    assert.deepEqual(event.input, { recovery: true });
    assert.equal(event.changes.titleAfter, '[REDACTED]');
    assert.ok(!trace.includes(secret));
  });

test('recovery traces omit raw inputs and report failure without replay guidance', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bloodwright-recovery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'trace.json');
  const manager = new SessionManager();
  await manager.runTraceStart({ path });
  const result = await manager.batch(undefined, { recovery: true, steps: [{ action: secret }] });
  await manager.runTraceStop();
  const trace = readFileSync(path, 'utf8');
  assert.ok(!trace.includes(secret));
  assert.equal(result.outcome.status, 'failed');
  assert.equal(JSON.parse(trace).events[0].outcome.status, 'failed');
});

test('aborting recovery preserves the caller reason without storing it in traces', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bloodwright-abort-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'trace.json');
  const manager = new SessionManager();
  await manager.runTraceStart({ path });
  const controller = new AbortController();
  const reason = new Error(secret);
  controller.abort(reason);
  await assert.rejects(manager.batch(undefined, { recovery: true, steps: [step] }, controller.signal),
    error => error === reason);
  await manager.runTraceStop();
  assert.ok(!readFileSync(path, 'utf8').includes(secret));
});
