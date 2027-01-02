import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

// Only a synchronous, explicitly repeatable local read can request another attempt.
// A negative read proves the browser action has not yet been dispatched.
async function checkReadiness({ read, maxAttempts, timeoutMs }, identity, signal, queue, checkpoint) {
  if (typeof read !== 'function' || !Number.isSafeInteger(maxAttempts) || maxAttempts < 1
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) return 'invalid-step';
  const deadline = performance.now() + timeoutMs;
  for (let attempt = 1; ; attempt++) {
    signal?.throwIfAborted();
    if (queue.closed) return 'session-closed';
    if (performance.now() >= deadline) return 'deadline';
    if (checkpoint) checkpoint.reads++;
    const ready = read(identity);
    // A promise violates the synchronous contract. Contain any rejection without awaiting it.
    if (ready instanceof Promise) ready.catch(() => {});
    if (performance.now() >= deadline) return 'deadline';
    if (ready === true) return;
    if (ready !== false) return 'invalid-step';
    if (checkpoint) return checkpoint.reads < maxAttempts ? 'readiness-incomplete' : 'attempt-limit';
    if (attempt === maxAttempts) return 'attempt-limit';
    // A fractional timer can fire early. Never squeeze another poll into the remaining budget.
    if (deadline - performance.now() <= 25) return 'deadline';
    await delay(25, undefined, { signal });
  }
}

function sanitizeObservation(result) {
  return result?.snapshotError !== undefined ? { ...result, snapshotError: 'observation-failed' } : result;
}

export async function runRecoveryBatch({ steps, stopOnError = true, validate, available, dispatch, observe, signal, queue = {}, checkpoint }) {
  const workflowId = checkpoint?.workflowId ?? randomUUID();
  const outcomes = [];
  const results = [];
  for (const [stepIndex, step] of steps.entries()) {
    if (checkpoint && stepIndex < checkpoint.next) continue;
    signal?.throwIfAborted();
    let params, reason;
    try {
      params = { ...step };
      if (typeof params.action !== 'string') throw new TypeError();
      validate(params.action, params);
      if (params.readiness !== undefined) {
        reason = await checkReadiness(params.readiness, Object.freeze({ workflowId, stepIndex }), signal, queue, checkpoint);
      }
    } catch {
      reason = 'invalid-step';
    }
    signal?.throwIfAborted();
    if (!reason && checkpoint) reason = await checkpoint.preflight(stepIndex);
    if (!reason && !queue.closed && available && !available(params)) reason = 'unavailable';
    if (queue.closed) reason = 'session-closed';
    if (reason) {
      outcomes.push({ stepIndex, outcome: 'pre-dispatch', reason });
      if (stopOnError || queue.closed || reason === 'unavailable') break;
      continue;
    }

    signal?.throwIfAborted();
    // Once inside the driver even a timeout may follow an external commit.
    try {
      if (checkpoint) checkpoint.entering = true;
      const value = await dispatch(params);
      if (checkpoint) {
        checkpoint.entering = false;
        checkpoint.next = stepIndex + 1;
        checkpoint.reads = 0;
      }
      results.push(sanitizeObservation(value) ?? null);
      outcomes.push({ stepIndex, outcome: 'completed' });
    } catch {
      signal?.throwIfAborted();
      outcomes.push({ stepIndex, outcome: 'unknown', reason: 'reconciliation-required' });
      break;
    }
  }
  signal?.throwIfAborted();
  const result = { stepsCompleted: results.length, results, outcomes };
  const last = outcomes.at(-1);
  if (observe && !queue.closed && (!last || last.outcome === 'completed')) {
    Object.assign(result, sanitizeObservation(await observe()));
  }
  return result;
}
