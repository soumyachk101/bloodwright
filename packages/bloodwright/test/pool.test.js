import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { sendDaemonRequest, startDaemonServer } from 'bloodwright-core/daemon';
import { BrowserPool, reapZombieProfiles } from 'bloodwright-core/pool';
import { linuxGroupHasLiveProcesses } from '../launcher.js';

const exec = promisify(execFile);
const executablePath = process.env.BLOODWRIGHT_TEST_CHROME;
const live = { skip: !executablePath && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 45_000 };

class MockClient extends EventEmitter {
  calls = [];
  contexts = new Set();
  closed = 0;
  nextId = 0;
  async send(method, params) {
    this.calls.push([method, params]);
    const id = ++this.nextId;
    switch (method) {
      case 'Browser.getVersion':
        if (this.unhealthy) throw new Error('Health check failed');
        return {};
      case 'Target.createBrowserContext': {
        const browserContextId = 'context-' + id;
        this.contexts.add(browserContextId);
        return { browserContextId };
      }
      case 'Target.createTarget':
        assert.equal(params.url, 'about:blank');
        assert.ok(this.contexts.has(params.browserContextId));
        return { targetId: 'target-' + id };
      case 'Target.attachToTarget':
        assert.equal(params.flatten, true);
        if (this.attachFailure) throw new Error('Unable to attach');
        return { sessionId: 'session-' + id };
      case 'Target.disposeBrowserContext':
        assert.ok(this.contexts.delete(params.browserContextId));
        return {};
      default: assert.fail('Unexpected method: ' + method);
    }
  }
  async close() {
    this.closed++;
    this.contexts.clear();
    this.emit('disconnect');
  }
}

async function eventually(predicate) {
  const end = Date.now() + 8_000;
  do {
    if (await predicate()) return;
    await delay(15);
  } while (Date.now() < end);
  assert.fail('Condition did not become true');
}

function mockPool(t, options) {
  const clients = [];
  const pool = new BrowserPool({ healthCheckIntervalMs: 0, reapIntervalMs: 0, launcher: async () => {
    const client = new MockClient();
    clients.push(client);
    return client;
  }, ...options });
  t.after(() => pool.close());
  return { pool, clients };
}

async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'bw-pool-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('prewarms and reuses a browser across isolated parallel contexts', async t => {
  const { pool, clients } = mockPool(t);
  assert.equal(pool.status().totalBrowsers, 0);
  await pool.prewarm(1);
  await pool.prewarm();
  const contextOptions = { disposeOnDetach: true };
  const [a, b] = await Promise.all([pool.acquire({ contextOptions }), pool.acquire()]);
  assert.equal(a.browserId, b.browserId);
  assert.equal(a.client, b.client);
  assert.notEqual(a.browserContextId, b.browserContextId);
  assert.notEqual(a.sessionId, b.sessionId);
  assert.deepEqual(clients[0].calls[0], ['Target.createBrowserContext', contextOptions]);
  assert.equal(pool.status().activeLeases, 2);
  await Promise.all([a.release(), a.release(), b.release()]);
  assert.equal(clients[0].contexts.size, 0);
  assert.equal(pool.status().stats.released, 2);
  assert.equal(pool.status().totalBrowsers, 1);
});

test('scales, queues in order, times out and aborts without leaking capacity', async t => {
  const { pool } = mockPool(t, { maxBrowsers: 2, maxContextsPerBrowser: 1, acquireTimeoutMs: 150 });
  const [a, b] = await Promise.all([pool.acquire(), pool.acquire()]);
  assert.notEqual(a.browserId, b.browserId);
  const queued = pool.acquire({ timeout: 1_000 });
  const next = pool.acquire({ timeout: 1_000 });
  const abort = new AbortController();
  const aborted = assert.rejects(pool.acquire({ signal: abort.signal }), /stop waiting/);
  const timed = assert.rejects(pool.acquire(), /acquire timed out/);
  assert.equal(pool.status().queuedWaiters, 4);
  abort.abort(new Error('stop waiting'));
  await Promise.all([aborted, timed]);
  await a.release();
  const c = await queued;
  assert.equal(c.browserId, a.browserId);
  assert.equal(pool.status().queuedWaiters, 1);
  await c.release();
  await (await next).release();
  await b.release();
  assert.equal(pool.status().stats.launches, 2);
});

test('disposes partially allocated contexts and closes active and queued work', async t => {
  const { pool, clients } = mockPool(t, { maxBrowsers: 1, maxContextsPerBrowser: 1 });
  await pool.prewarm(1);
  clients[0].attachFailure = true;
  await assert.rejects(pool.acquire(), /Unable to attach/);
  clients[0].attachFailure = false;
  const lease = await pool.acquire();
  assert.deepEqual([...clients[0].contexts], [lease.browserContextId]);
  const queued = assert.rejects(pool.acquire(), /pool is closed/);
  await pool.close();
  await queued;
  await lease.release();
  assert.equal(clients[0].closed, 1);
  assert.equal(pool.status().activeLeases, 0);
  await assert.rejects(pool.acquire(), /pool is closed/);
});

test('cancels during context creation and disposes the late result', async t => {
  const { pool, clients } = mockPool(t, { maxBrowsers: 1, maxContextsPerBrowser: 1 });
  await pool.prewarm(1);
  const client = clients[0];
  const send = client.send.bind(client);
  const { promise, resolve } = Promise.withResolvers();
  client.send = async (method, params) => {
    if (method === 'Target.createBrowserContext') await promise;
    return send(method, params);
  };
  const cancel = new AbortController();
  const pending = assert.rejects(pool.acquire({ signal: cancel.signal }), { name: 'AbortError' });
  cancel.abort();
  await pending;
  resolve();
  await eventually(() => client.calls.some(([method]) => method === 'Target.disposeBrowserContext'));
  assert.equal(client.contexts.size, 0);
  await (await pool.acquire()).release();
});

test('recycles only after the last lease and shrinks idle capacity to its floor', async t => {
  const { pool, clients } = mockPool(t, { maxBrowsers: 2, maxContextUses: 2, browserIdleMs: 40 });
  await pool.prewarm(1);
  const [a, b] = await Promise.all([pool.acquire(), pool.acquire()]);
  await a.release();
  assert.equal(clients[0].closed, 0);
  await b.release();
  const c = await pool.acquire();
  assert.notEqual(c.browserId, a.browserId);
  assert.equal(clients[0].closed, 1);
  await c.release();
  await pool.prewarm(2);
  await pool.prewarm(1);
  await eventually(() => pool.status().totalBrowsers === 1);
});

test('recovers disconnects and failed health checks; destroy also replaces a browser', async t => {
  const { pool, clients } = mockPool(t, {
    minBrowsers: 1, maxBrowsers: 1, maxContextsPerBrowser: 1, healthCheckIntervalMs: 10,
  });
  const first = await pool.acquire();
  const queued = pool.acquire();
  clients[0].emit('disconnect');
  const second = await queued;
  assert.notEqual(second.browserId, first.browserId);
  assert.equal(pool.status().stats.crashesRecovered, 1);
  await first.release();
  assert.equal(pool.status().activeLeases, 1);
  clients[1].unhealthy = true;
  await eventually(() => pool.status().stats.crashesRecovered === 2 && pool.status().healthyBrowsers === 1);
  assert.equal(pool.status().activeLeases, 0);
  const third = await pool.acquire();
  await third.destroy();
  await eventually(() => pool.status().stats.crashesRecovered === 3 && pool.status().healthyBrowsers === 1);
  assert.deepEqual(clients.map(client => client.closed), [1, 1, 1, 0]);
});

test('retries failed launches with backoff while serving queued demand', async t => {
  const attempts = [];
  const { pool } = mockPool(t, { maxBrowsers: 1, launcher: async () => {
    attempts.push(performance.now());
    if (attempts.length < 3) throw new Error('Failed launch');
    return new MockClient();
  } });
  const lease = await pool.acquire();
  assert.equal(pool.status().stats.launchFailures, 2);
  assert.ok(attempts[1] - attempts[0] >= 80);
  assert.ok(attempts[2] - attempts[1] >= 170);
  await lease.release();
});

test('coalesces simultaneous manual reaps and counts periodic reaping', async t => {
  const profileDir = await directory(t);
  let calls = 0;
  const { pool } = mockPool(t, { profileDir, reapIntervalMs: 15, reaper: async path => {
    assert.equal(path, profileDir);
    calls++;
    return { zombiesReaped: 1, profilesCleaned: 2 };
  } });
  const first = pool.reapZombies();
  assert.equal(pool.reapZombies(), first);
  assert.deepEqual(await first, { zombiesReaped: 1, profilesCleaned: 2 });
  await eventually(() => calls >= 2);
  assert.equal(pool.status().stats.zombiesReaped, calls);
  assert.equal(pool.status().stats.profilesCleaned, calls * 2);
});

test('reaps only stale managed profile directories and tolerates missing paths', async t => {
  const dir = await directory(t);
  const active = 'chromium-' + process.pid + '-abcdef';
  for (const name of [active, 'chromium-0-abcdef', 'unmanaged']) await mkdir(join(dir, name));
  assert.deepEqual(await reapZombieProfiles(dir), { zombiesReaped: 0, profilesCleaned: 1 });
  assert.deepEqual((await readdir(dir)).sort(), [active, 'unmanaged']);
  assert.deepEqual(await reapZombieProfiles(join(dir, 'missing')), { zombiesReaped: 0, profilesCleaned: 0 });
});

test('exposes daemon pool lifecycle through RPC and CLI', async t => {
  const daemonDir = await directory(t);
  const clients = [];
  const server = await startDaemonServer({ daemonDir, pool: {
    reapIntervalMs: 0, launcher: async () => {
      const client = new MockClient();
      clients.push(client);
      return client;
    },
    reaper: async path => {
      assert.equal(path, join(daemonDir, 'profiles'));
      return { zombiesReaped: 2, profilesCleaned: 3 };
    },
  } });
  t.after(() => server.stop());
  const request = (method, params) => sendDaemonRequest(method, params, { daemonDir, autoStart: false });
  const cli = async (...args) => JSON.parse((await exec(process.execPath, [
    fileURLToPath(new URL('../cli.js', import.meta.url)), '--daemon-dir', daemonDir, '--json', 'pool', ...args,
  ])).stdout);
  assert.equal((await cli('status')).totalBrowsers, 0);
  assert.equal((await cli('warm')).healthyBrowsers, 1);
  await assert.rejects(request('poolWarm', { count: -1 }), /count must be an integer/);
  const { leaseId, sessionId, client } = await request('poolAcquire');
  assert.ok(sessionId);
  assert.equal(client, undefined);
  assert.equal((await request('poolStatus')).activeLeases, 1);
  assert.deepEqual(await request('poolRelease', { leaseId }), { released: true });
  assert.deepEqual(await request('poolRelease', { leaseId }), { released: false });
  assert.deepEqual(await cli('reap'), { zombiesReaped: 2, profilesCleaned: 3 });
  assert.equal((await cli('drain')).healthyBrowsers, 0);
  assert.equal(clients[0].closed, 1);
  await request('poolWarm');
  assert.equal(clients.length, 2);
  await server.stop();
  assert.equal(clients[1].closed, 1);
});

async function livePool(t) {
  const profileDir = await mkdtemp(join(tmpdir(), 'bw-pool-'));
  const pool = new BrowserPool({ minBrowsers: 1, maxBrowsers: 1, profileDir,
    launchOptions: { engine: 'chromium', executablePath } });
  // Hooks run in registration order and stop at the first failure, so Chrome has to exit before its profile is removed.
  t.after(async () => {
    await pool.close();
    await rm(profileDir, { recursive: true, force: true });
  });
  await pool.prewarm();
  return { pool, profileDir };
}

test('uses isolated live Chrome contexts and leaves no browser group or profiles', live, async t => {
  const { pool, profileDir } = await livePool(t);
  const [a, b] = await Promise.all([pool.acquire(), pool.acquire()]);
  const evaluate = (lease, expression) => lease.client.send('Runtime.evaluate', { expression }, lease.sessionId);
  assert.equal(a.client.pid, b.client.pid);
  assert.notEqual(a.browserContextId, b.browserContextId);
  await evaluate(a, 'globalThis.poolMarker = 123');
  assert.equal((await evaluate(a, 'globalThis.poolMarker')).result.value, 123);
  assert.equal((await evaluate(b, 'typeof globalThis.poolMarker')).result.value, 'undefined');
  await Promise.all([a.release(), b.release()]);
  assert.deepEqual((await a.client.send('Target.getBrowserContexts')).browserContextIds, []);
  await pool.close();
  assert.deepEqual(await readdir(profileDir), []);
  if (process.platform === 'linux') assert.equal(await linuxGroupHasLiveProcesses(a.client.pid), false);
});

test('replaces a live Chrome killed mid-flight and serves a new lease', {
  ...live, skip: live.skip || (process.platform === 'win32' && 'Requires POSIX SIGKILL'),
}, async t => {
  const { pool } = await livePool(t);
  const old = await pool.acquire();
  const pending = old.client.send('Runtime.evaluate', {
    expression: 'new Promise(() => {})', awaitPromise: true,
  }, old.sessionId);
  const rejected = assert.rejects(pending);
  process.kill(old.client.pid, 'SIGKILL');
  await rejected;
  await eventually(() => pool.status().stats.crashesRecovered === 1 && pool.status().healthyBrowsers === 1);
  const fresh = await pool.acquire();
  assert.notEqual(fresh.client.pid, old.client.pid);
  assert.notEqual(fresh.browserId, old.browserId);
  if (process.platform === 'linux') assert.equal(await linuxGroupHasLiveProcesses(old.client.pid), false);
  assert.equal((await fresh.client.send('Runtime.evaluate', { expression: '40 + 2' }, fresh.sessionId)).result.value, 42);
  await fresh.release();
});
