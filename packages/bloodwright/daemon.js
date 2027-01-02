import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, open, readdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { operationTimeout, timeoutSignal } from './launcher.js';
import { BrowserPool } from './pool.js';
import { deadDirectories, processAlive, reapZombieProfiles, removeDirectories } from './profile-reaper.js';
import { actionError, isAction, SessionManager } from './session.js';

const windows = process.platform === 'win32';
const exec = promisify(execFile);
const daemonFile = fileURLToPath(import.meta.url);
const sessionMethods = new Set([
  'open', 'snapshot', 'click', 'fill', 'type', 'press', 'hover', 'select', 'text', 'eval',
  'screenshot', 'resize', 'emulateMedia', 'back', 'forward', 'reload', 'tabs', 'newTab', 'switchTab', 'closeTab', 'wait',
  'listSessions', 'status', 'close', 'console', 'network', 'cookies', 'perf', 'a11y', 'memory',
  'heapSnapshot', 'traceStart', 'traceStop', 'runTraceStart', 'runTraceStop',
]);

function directory(daemonDir) {
  return resolve(daemonDir ?? process.env.BLOODWRIGHT_DAEMON_DIR
    ?? join(process.env.XDG_RUNTIME_DIR || tmpdir(), 'bloodwright-' + (process.getuid?.() ?? 'user')));
}

async function checkDirectory(path) {
  const info = await lstat(path);
  if (!info.isDirectory() || (!windows && (info.uid !== process.getuid() || (info.mode & 0o077)))) {
    throw new Error('Daemon directory must be a private directory owned by the current user: ' + path);
  }
}

async function restrictWindowsAccess(path, directory) {
  const system = join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const powershell = join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  await exec(powershell, ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $sidType = [System.Security.Principal.SecurityIdentifier]
    $path = $env:BLOODWRIGHT_ACL_PATH
    if ($env:BLOODWRIGHT_ACL_DIRECTORY -eq '1') {
      $fileSystem = [System.IO.Directory]
      $inherit = 'ContainerInherit, ObjectInherit'
    } else {
      $fileSystem = [System.IO.File]
      $inherit = 'None'
    }
    $owner = $fileSystem::GetAccessControl($path, 'Owner').GetOwner($sidType)
    if ($owner -ne $sid) {
      $null = & $env:BLOODWRIGHT_ICACLS $path /setowner ('*' + $sid.Value)
      if ($LASTEXITCODE -ne 0) { throw 'Could not set daemon path owner' }
    }
    $acl = $fileSystem::GetAccessControl($path, 'Access')
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($rule in $acl.GetAccessRules($true, $false, $sidType)) {
      $acl.RemoveAccessRuleSpecific($rule)
    }
    $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new(
      $sid, 'FullControl', $inherit, 'None', 'Allow'))
    $fileSystem::SetAccessControl($path, $acl)
  `], {
    env: {
      ...process.env,
      BLOODWRIGHT_ACL_PATH: path,
      BLOODWRIGHT_ACL_DIRECTORY: directory ? '1' : '0',
      BLOODWRIGHT_ICACLS: join(system, 'icacls.exe'),
    },
    windowsHide: true,
  });
}

function unavailable(error) {
  return error.code === 'ENOENT' || error.code === 'ECONNREFUSED';
}

async function removeEmptyClaim(lock) {
  // Windows reports EBUSY or EPERM while another claimer has the directory open.
  for (let attempt = 0; ; attempt++) {
    try {
      await rmdir(lock);
      return;
    } catch (error) {
      if (['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) return;
      if (!['EBUSY', 'EPERM'].includes(error.code) || attempt >= 50) throw error;
      await delay(20);
    }
  }
}

async function recoverClaim(lock) {
  const owners = await readdir(lock).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!owners) return true;
  if (!owners.length) {
    const info = await lstat(lock).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!info || Date.now() - info.mtimeMs < 1_000) return !info;
  } else {
    const owner = owners.length === 1 && owners[0];
    const pid = owner && /^(\d+)-[\da-f-]{36}$/.exec(owner)?.[1];
    if (!pid || processAlive(Number(pid))) return false;
    await removeEmptyClaim(join(lock, owner));
  }
  await removeEmptyClaim(lock);
  return true;
}

async function claim(dir, pidFile) {
  const lock = join(dir, 'daemon.claim');
  const owner = process.pid + '-' + randomUUID();
  const candidate = join(dir, 'daemon.claim-' + owner);
  const deadline = Date.now() + 3_000;
  await mkdir(candidate, { mode: 0o700 });
  try {
    await mkdir(join(candidate, owner), { mode: 0o700 });
    for (;;) {
      if (await recoverClaim(lock)) {
        try {
          // A claim is first published with its unique owner already inside it.
          await rename(candidate, lock);
          break;
        } catch (error) {
          if (!['EBUSY', 'EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error.code)) throw error;
        }
      }
      if (Date.now() >= deadline) throw new Error('Timed out claiming daemon directory: ' + dir);
      await delay(20);
    }
    try {
      if (processAlive(Number(await readFile(pidFile, 'utf8')))) {
        throw new Error('Daemon already running in ' + dir);
      }
      await rm(pidFile, { force: true });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await writeFile(pidFile, String(process.pid), { mode: 0o600, flag: 'wx' });
  } finally {
    await rm(candidate, { force: true, recursive: true });
    await removeEmptyClaim(join(lock, owner));
    await removeEmptyClaim(lock);
  }
}

function serializeResponse(response) {
  const ancestors = [];
  return JSON.stringify(response, function (_, value) {
    if (typeof value === 'bigint') return value.toString();
    if (typeof value !== 'object' || value === null) return value;
    while (ancestors.length && ancestors.at(-1) !== this) ancestors.pop();
    if (ancestors.includes(value)) return '[Circular]';
    ancestors.push(value);
    return value;
  });
}

function listen(server, options) {
  return new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(options, () => {
      server.off('error', reject);
      done();
    });
  });
}

export async function startDaemonServer({ daemonDir, idleTimeoutMs, pool } = {}) {
  const sessionIdleTimeoutMs = Number(process.env.BLOODWRIGHT_IDLE_TIMEOUT_MS ?? idleTimeoutMs ?? 900_000);
  const shutdownTimeoutMs = operationTimeout(idleTimeoutMs ?? Math.max(900_000, sessionIdleTimeoutMs));
  const dir = directory(daemonDir);
  await mkdir(dir, { mode: 0o700, recursive: true });
  await checkDirectory(dir);
  if (windows) await restrictWindowsAccess(dir, true);
  const pidFile = join(dir, 'daemon.pid');
  const socketPath = join(dir, 'daemon.sock');
  const metadata = join(dir, 'daemon.json');
  const profileDir = join(dir, 'profiles');
  const manager = new SessionManager({ profileDir, idleTimeoutMs: sessionIdleTimeoutMs });
  await claim(dir, pidFile);

  const token = windows ? randomUUID() : undefined;
  const sockets = new Set();
  let finished;
  let shutdown;
  let idle;
  let active = 0;
  let browserPool;
  let draining;
  const status = { running: true, pid: process.pid };

  function createPool(minBrowsers = pool?.minBrowsers) {
    return new BrowserPool({ ...pool, minBrowsers, profileDir });
  }

  async function drainPool() {
    if (!draining) {
      draining = browserPool.close().then(() => {
        if (!shutdown) browserPool = createPool(0);
      }).finally(() => { draining = undefined; });
    }
    await draining;
    return browserPool.status();
  }

  function scheduleIdle() {
    clearTimeout(idle);
    if (!shutdown && !active && shutdownTimeoutMs) {
      idle = setTimeout(() => { stop().catch(() => {}); }, shutdownTimeoutMs);
      idle.unref();
    }
  }

  function closeSessions() {
    if (!shutdown) {
      clearTimeout(idle);
      finished = new Promise(done => server.close(done));
      shutdown = (async () => {
        try {
          await Promise.all([manager.closeAll(), browserPool?.close()]);
        } finally {
          if (windows) await rm(metadata, { force: true });
          await rm(pidFile, { force: true });
        }
      })();
    }
    return shutdown;
  }

  async function stop() {
    try {
      await closeSessions();
    } finally {
      for (const socket of sockets) socket.destroy();
      await finished;
    }
  }

  async function reply(socket, line, disconnected) {
    let id = null;
    let stopRequested = false;
    let acquired;
    active++;
    scheduleIdle();
    try {
      const request = JSON.parse(line);
      id = request?.id ?? null;
      const { method, params = {}, timeout } = request;
      if ((typeof id !== 'string' && typeof id !== 'number') || typeof method !== 'string'
        || !params || typeof params !== 'object' || Array.isArray(params)) {
        throw new Error('Invalid daemon request');
      }
      if (windows && request.token !== token) throw new Error('Unauthorized daemon request');
      if (shutdown) throw new Error('Daemon is stopping');
      const deadline = timeout === undefined ? 0 : operationTimeout(timeout);
      const signal = deadline ? AbortSignal.any([disconnected, timeoutSignal(deadline)]) : disconnected;
      signal.throwIfAborted();
      let result;
      if (method === 'daemonStatus') {
        result = status;
      } else if (method === 'daemonStop') {
        stopRequested = true;
        await closeSessions();
        result = { running: false };
      } else if (method === 'poolDrain') {
        result = await drainPool();
      } else if (method === 'poolStatus') {
        result = browserPool.status();
      } else if (method === 'poolWarm') {
        if (draining) throw new Error('Browser pool is draining');
        await browserPool.prewarm(params.count === undefined ? Math.max(1, pool?.minBrowsers ?? 0) : params.count);
        result = browserPool.status();
      } else if (method === 'poolAcquire') {
        if (draining) throw new Error('Browser pool is draining');
        const { timeout, contextOptions } = params;
        acquired = await browserPool.acquire({ timeout, contextOptions, signal });
        signal.throwIfAborted();
        const { leaseId, browserId, browserContextId, targetId, sessionId } = acquired;
        result = { leaseId, browserId, browserContextId, targetId, sessionId };
      } else if (method === 'poolRelease') {
        if (typeof params.leaseId !== 'string' || !params.leaseId) throw new Error('Expected a lease ID');
        result = { released: await browserPool.release(params.leaseId) };
      } else if (method === 'poolReap') {
        result = await browserPool.reapZombies();
      } else if (method === 'batch') {
        const { session, ...options } = params;
        result = await manager.batch(session, options, signal);
      } else if (sessionMethods.has(method)) {
        result = await manager[method]({ ...params, signal });
      } else {
        throw new Error('Unknown daemon method: ' + method);
      }
      if (!socket.destroyed) {
        socket.write(serializeResponse({ id, result: result ?? null }) + '\n', error => {
          if (error) void acquired?.release();
        });
      } else {
        await acquired?.release();
      }
    } catch (error) {
      await acquired?.release();
      if (!socket.destroyed) socket.write(JSON.stringify({ id, error: { message: error.message }, outcome: error.outcome }) + '\n');
    } finally {
      active--;
      if (stopRequested) {
        for (const client of sockets) {
          if (client === socket) client.end();
          else client.destroy();
        }
      }
      scheduleIdle();
    }
  }

  const server = createServer((socket) => {
    const disconnected = new AbortController();
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => {
      sockets.delete(socket);
      disconnected.abort();
    });
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.length > 1_048_576) return socket.destroy();
        void reply(socket, line, disconnected.signal);
      }
      if (buffer.length > 1_048_576) socket.destroy();
    });
  });

  try {
    await mkdir(profileDir, { mode: 0o700, recursive: true });
    await checkDirectory(profileDir);
    if (windows) await restrictWindowsAccess(profileDir, true);
    await reapZombieProfiles(profileDir);
    await removeDirectories(await deadDirectories(dir, /^daemon\.claim-(\d+)-[\da-f-]{36}$/));
    browserPool = createPool();
    if (!windows) await rm(socketPath, { force: true });
    await listen(server, windows ? { host: '127.0.0.1', port: 0 } : { path: socketPath });
    if (windows) {
      await rm(metadata, { force: true });
      const pending = join(dir, 'daemon-' + randomUUID() + '.json');
      const file = await open(pending, 'wx');
      try {
        try {
          await restrictWindowsAccess(pending, false);
          await file.writeFile(JSON.stringify({ port: server.address().port, token }));
        } finally {
          await file.close();
        }
        await rename(pending, metadata);
      } finally {
        await rm(pending, { force: true });
      }
    } else {
      await chmod(socketPath, 0o600);
    }
  } catch (error) {
    await stop();
    throw error;
  }
  scheduleIdle();
  return { ...status, daemonDir: dir, stop };
}

async function request(dir, method, params, timeout) {
  await checkDirectory(dir);
  let options = { path: join(dir, 'daemon.sock') };
  let token;
  if (windows) {
    const metadata = JSON.parse(await readFile(join(dir, 'daemon.json'), 'utf8'));
    options = { host: '127.0.0.1', port: metadata.port };
    token = metadata.token;
  }
  const id = randomUUID();
  const payload = JSON.stringify({ id, method, params, token, timeout }) + '\n';
  return new Promise((done, reject) => {
    const socket = createConnection(options);
    const timer = timeout && setTimeout(() => finish(new Error('Daemon request timed out: ' + method)), timeout);
    let sent = false;
    function finish(error, result) {
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(sent && isAction(method) && !error.outcome
        ? actionError(method, params, error, { dispatched: true }) : error);
      else done(result);
    }
    let buffer = '';
    socket.setEncoding('utf8');
    socket.once('connect', () => {
      sent = true;
      socket.write(payload);
    });
    socket.on('error', finish);
    socket.on('close', () => finish(new Error('Daemon disconnected before responding')));
    socket.on('data', (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      try {
        const response = JSON.parse(buffer.slice(0, newline));
        if (response.id !== id) throw new Error('Mismatched daemon response');
        if (response.error) throw Object.assign(new Error(response.error.message), { outcome: response.outcome });
        finish(null, response.result);
      } catch (error) {
        finish(error);
      }
    });
  });
}

export async function getDaemonStatus({ daemonDir } = {}) {
  try {
    return await request(directory(daemonDir), 'daemonStatus', {}, 1_000);
  } catch (error) {
    if (unavailable(error)) return { running: false };
    throw error;
  }
}

export async function ensureDaemon({ daemonDir, idleTimeoutMs } = {}) {
  if (idleTimeoutMs !== undefined) operationTimeout(idleTimeoutMs);
  const dir = directory(daemonDir);
  let status = await getDaemonStatus({ daemonDir: dir });
  if (status.running) return status;
  const args = [daemonFile, '--serve', dir];
  if (idleTimeoutMs !== undefined) args.push(String(idleTimeoutMs));
  const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore', windowsHide: true });
  let spawnError;
  child.on('error', error => { spawnError = error; });
  child.unref();
  const deadline = Date.now() + (windows ? 15_000 : 5_000);
  do {
    if (spawnError) throw spawnError;
    await delay(30);
    status = await getDaemonStatus({ daemonDir: dir });
    if (status.running) return status;
  } while (Date.now() < deadline);
  throw new Error('Daemon did not start in ' + dir);
}

export async function sendDaemonRequest(method, params = {}, { daemonDir, autoStart = true, timeout } = {}) {
  const dir = directory(daemonDir);
  timeout = operationTimeout(timeout);
  try {
    return await request(dir, method, params, timeout);
  } catch (error) {
    if (!autoStart || !unavailable(error)) {
      throw error.outcome || !isAction(method) ? error : actionError(method, params, error);
    }
  }
  try {
    await ensureDaemon({ daemonDir: dir });
    return await request(dir, method, params, timeout);
  } catch (error) {
    throw error.outcome || !isAction(method) ? error : actionError(method, params, error);
  }
}

export async function stopDaemon({ daemonDir } = {}) {
  try {
    await request(directory(daemonDir), 'daemonStop', {}, 30_000);
    return { stopped: true };
  } catch (error) {
    if (unavailable(error)) return { stopped: false };
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === daemonFile && process.argv[2] === '--serve') {
  const daemonDir = process.argv[3];
  const idleTimeoutMs = process.argv[4] === undefined ? undefined : Number(process.argv[4]);
  try {
    const daemon = await startDaemonServer({ daemonDir, idleTimeoutMs });
    const stop = () => daemon.stop().catch(error => {
      process.stderr.write(error.message + '\n');
      process.exitCode = 1;
    });
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch (error) {
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  }
}
