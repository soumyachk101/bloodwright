import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createConnection, createServer as createSocketServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { connectDirect } from 'bloodwright-core';
import { ensureDaemon, getDaemonStatus, sendDaemonRequest, startDaemonServer, stopDaemon } from 'bloodwright-core/daemon';
import { batchRequestTimeout } from '../cli-timeout.js';
import { launchBrowser, linuxGroupHasLiveProcesses, trackedProfileEnv } from '../launcher.js';
import { pauseStorage } from './fixtures/pause-storage.js';

const exec = promisify(execFile);
const cliPath = fileURLToPath(new URL('../cli.js', import.meta.url));
const executablePath = process.env.BLOODWRIGHT_TEST_CHROME;
const live = {
  skip: !executablePath && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests',
  timeout: 60_000,
};

test('preserves the CLI batch deadline for empty and numeric-wait batches', () => {
  const waits = [{ action: 'wait', target: 200 }, { action: 'wait', target: '500' }];
  assert.equal(batchRequestTimeout([], 0), 0);
  assert.equal(batchRequestTimeout(waits, 0), 0);
  assert.equal(batchRequestTimeout([{ action: 'click', timeout: 100 }], 0), 0);
  assert.equal(batchRequestTimeout([], 5_000), 6_000);
  assert.equal(batchRequestTimeout(waits, 5_000), 6_000);
  assert.equal(batchRequestTimeout(waits, 100), 3_700);
  assert.equal(batchRequestTimeout([{ action: 'click', timeout: 0 }], 100), 0);
  assert.equal(batchRequestTimeout(null, 100), 1_100);
  assert.equal(batchRequestTimeout([], 2_147_483_647), 2_147_483_647);
});

test('preserves the CLI deadline for a standalone numeric wait', {
  skip: process.platform === 'win32' && 'Requires a Unix socket',
}, async () => {
  const daemonDir = await mkdtemp(join(tmpdir(), 'bw-wait-'));
  let request;
  const server = createSocketServer(socket => {
    socket.setEncoding('utf8');
    socket.once('data', chunk => {
      request = JSON.parse(chunk);
      setTimeout(() => socket.end(JSON.stringify({ id: request.id, result: {} }) + '\n'), 300);
    });
  });
  try {
    server.listen(join(daemonDir, 'daemon.sock'));
    await once(server, 'listening');
    const { stdout } = await exec(process.execPath,
      [cliPath, '--daemon-dir', daemonDir, '--timeout', '100', 'wait', '2000']);
    assert.equal(stdout.trim(), 'ok');
    assert.equal(request.method, 'wait');
    assert.equal(request.params.target, '2000');
    assert.equal(request.timeout, 4_000);
  } finally {
    server.close();
    await rm(daemonDir, { recursive: true, force: true });
  }
});

async function waitFor(predicate, message) {
  const deadline = performance.now() + 5_000;
  while (performance.now() < deadline) {
    const result = await predicate();
    if (result) return result;
    await delay(25);
  }
  assert.fail(message);
}

test('serves local RPC errors and cleans up an idle daemon', async () => {
  const daemonDir = await mkdtemp(join(tmpdir(), 'bw-rpc-'));
  let server;
  try {
    assert.deepEqual(await getDaemonStatus({ daemonDir }), { running: false });
    assert.deepEqual(await stopDaemon({ daemonDir }), { stopped: false });
    server = await startDaemonServer({ daemonDir, idleTimeoutMs: 200 });
    if (process.platform !== 'win32') {
      assert.equal((await stat(join(daemonDir, 'daemon.sock'))).mode & 0o777, 0o600);
      assert.equal((await stat(join(daemonDir, 'daemon.pid'))).mode & 0o777, 0o600);
    }
    const options = { daemonDir, autoStart: false };
    assert.deepEqual(await sendDaemonRequest('listSessions', {}, options), []);
    await assert.rejects(sendDaemonRequest('constructor', {}, options), /Unknown daemon method/);
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      await delay(20);
      try {
        await stat(join(daemonDir, 'daemon.pid'));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        break;
      }
    }
    assert.deepEqual(await getDaemonStatus({ daemonDir }), { running: false });
  } finally {
    await server?.stop();
    await rm(daemonDir, { recursive: true, force: true });
  }
});

test('restricts Windows daemon ACLs and requires the current token', {
  skip: process.platform !== 'win32' && 'Requires Windows ACLs',
  timeout: 30_000,
}, async () => {
  const daemonDir = await mkdtemp(join(tmpdir(), 'bw ACL [test]-'));
  const profileDir = join(daemonDir, 'profiles');
  const metadataPath = join(daemonDir, 'daemon.json');
  const system = join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const powershell = join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  let server;
  try {
    await mkdir(profileDir);
    await writeFile(metadataPath, '{}');
    for (const path of [daemonDir, profileDir, metadataPath]) {
      await exec(join(system, 'icacls.exe'), [path, '/grant', '*S-1-1-0:R']);
    }
    server = await startDaemonServer({ daemonDir });
    await exec(powershell, ['-NoProfile', '-NonInteractive', '-Command', `
      $ErrorActionPreference = 'Stop'
      $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
      $dir = $env:BLOODWRIGHT_TEST_ACL_PATH
      foreach ($path in @($dir, [IO.Path]::Combine($dir, 'profiles'), [IO.Path]::Combine($dir, 'daemon.json'))) {
        if ([IO.Directory]::Exists($path)) {
          $acl = [IO.Directory]::GetAccessControl($path, 'Access, Owner')
          $inherit = 'ContainerInherit, ObjectInherit'
        } else {
          $acl = [IO.File]::GetAccessControl($path, 'Access, Owner')
          $inherit = 'None'
        }
        $rules = @($acl.GetAccessRules($true, $true, $sid.GetType()))
        if (-not $acl.AreAccessRulesProtected -or $acl.GetOwner($sid.GetType()) -ne $sid -or
            $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $sid -or
            $rules[0].FileSystemRights -ne 'FullControl' -or $rules[0].AccessControlType -ne 'Allow' -or
            $rules[0].IsInherited -or
            $rules[0].InheritanceFlags -ne [System.Security.AccessControl.InheritanceFlags]$inherit) {
          throw "Unexpected daemon ACL on $path"
        }
      }
    `], { env: { ...process.env, BLOODWRIGHT_TEST_ACL_PATH: daemonDir } });
    const { port } = JSON.parse(await readFile(metadataPath, 'utf8'));
    const socket = createConnection({ host: '127.0.0.1', port });
    try {
      await once(socket, 'connect');
      socket.write(JSON.stringify({ id: 1, method: 'daemonStatus', token: 'invalid' }) + '\n');
      let reply = '';
      for await (const chunk of socket) {
        reply += chunk;
        if (reply.includes('\n')) break;
      }
      assert.equal(JSON.parse(reply).error.message, 'Unauthorized daemon request');
    } finally {
      socket.destroy();
    }
    assert.equal((await getDaemonStatus({ daemonDir })).running, true);
    await server.stop();
    await assert.rejects(stat(metadataPath), { code: 'ENOENT' });
  } finally {
    await server?.stop();
    await rm(daemonDir, { recursive: true, force: true });
  }
});

test('only one daemon can claim a directory with a stale PID file', async () => {
  const daemonDir = await mkdtemp(join(tmpdir(), 'bw-claim-'));
  const pidFile = join(daemonDir, 'daemon.pid');
  let servers = [];
  try {
    await writeFile(pidFile, '0', { mode: 0o600 });
    const results = await Promise.allSettled(Array.from({ length: 4 },
      () => startDaemonServer({ daemonDir, idleTimeoutMs: 0 })));
    servers = results.filter(result => result.status === 'fulfilled').map(result => result.value);
    assert.equal(servers.length, 1);
    for (const { reason } of results.filter(result => result.status === 'rejected')) {
      assert.match(reason.message, /Daemon already running/);
    }
    assert.equal(await readFile(pidFile, 'utf8'), String(process.pid));
    assert.deepEqual(await getDaemonStatus({ daemonDir }), { running: true, pid: process.pid });
  } finally {
    try {
      await Promise.all(servers.map(server => server.stop()));
    } finally {
      await rm(daemonDir, { recursive: true, force: true });
    }
  }
});

test('recovers stale claims, but preserves profiles with live owners', async () => {
  const daemonDir = await mkdtemp(join(tmpdir(), 'bw-stale-'));
  const claim = join(daemonDir, 'daemon.claim');
  const profiles = join(daemonDir, 'profiles');
  const stale = 'chromium-0-ABC123';
  const live = 'chromium-' + process.pid + '-ABC123';
  let server;
  try {
    await mkdir(join(claim, '0-' + randomUUID()), { recursive: true, mode: 0o700 });
    for (const profile of [stale, live, 'unmanaged']) {
      await mkdir(join(profiles, profile), { recursive: true, mode: 0o700 });
    }
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => startDaemonServer({ daemonDir })));
    const servers = results.filter(result => result.status === 'fulfilled');
    server = servers[0]?.value;
    assert.equal(servers.length, 1);
    assert.deepEqual((await readdir(profiles)).sort(), [live, 'unmanaged']);
    await server.stop();
    await mkdir(claim);
    await utimes(claim, 1, 1);
    server = await startDaemonServer({ daemonDir });
    assert.equal(server.running, true);
  } finally {
    await server?.stop();
    await rm(daemonDir, { recursive: true, force: true });
  }
});

test('starts the daemon while preserving an old profile still in use', {
  skip: !['linux', 'darwin'].includes(process.platform) && 'Requires Linux or macOS process listing',
  timeout: 15_000,
}, async () => {
  const daemonDir = await mkdtemp(join(tmpdir(), 'bw retained-'));
  const profiles = join(daemonDir, 'profiles');
  const held = 'chromium-0-ABC123';
  const unused = 'chromium-0-DEF456';
  const profile = join(profiles, held, 'profile');
  let server;
  let processExited;
  let holder;
  try {
    await mkdir(profile, { recursive: true, mode: 0o700 });
    await mkdir(join(profiles, unused));
    holder = spawn(process.execPath, [
      '-e', 'console.log("ready"); setInterval(() => {}, 60_000)', '--', '--user-data-dir=' + profile,
    ], { stdio: ['ignore', 'pipe', 'inherit'] });
    processExited = once(holder, 'exit');
    await once(holder.stdout, 'data');
    server = await startDaemonServer({ daemonDir });
    assert.equal((await getDaemonStatus({ daemonDir })).running, true);
    assert.deepEqual(await readdir(profiles), [held]);

    holder.kill();
    await processExited;
    await server.stop();
    server = await startDaemonServer({ daemonDir });
    assert.deepEqual(await readdir(profiles), []);
  } finally {
    holder?.kill();
    await processExited;
    await server?.stop();
    await rm(daemonDir, { recursive: true, force: true });
  }
});

test('reaps a tracked browser group that survives its daemon and ignores SIGTERM', {
  skip: process.platform !== 'linux' && 'Requires Linux /proc',
  timeout: 10_000,
}, async () => {
  const daemonDir = await mkdtemp(join(tmpdir(), 'bw-owned-profile-'));
  const profiles = join(daemonDir, 'profiles');
  const profile = join(profiles, 'chromium-0-ABC123', 'profile');
  let daemon;
  let holder;
  let exited;
  try {
    await mkdir(profile, { recursive: true, mode: 0o700 });
    holder = spawn(process.execPath, [
      '-e', 'process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 60_000)',
      '--', '--user-data-dir=' + profile,
    ], { detached: true, env: { ...process.env, [trackedProfileEnv]: profile }, stdio: ['ignore', 'pipe', 'inherit'] });
    exited = once(holder, 'exit');
    await once(holder.stdout, 'data');
    daemon = await startDaemonServer({ daemonDir });
    assert.deepEqual(await exited, [null, 'SIGKILL']);
    assert.deepEqual(await readdir(profiles), []);
  } finally {
    holder?.kill('SIGKILL');
    await exited;
    await daemon?.stop();
    await rm(daemonDir, { recursive: true, force: true });
  }
});

test('reaps a tracked browser helper after the browser exits on SIGTERM', {
  skip: process.platform !== 'linux' && 'Requires Linux /proc',
  timeout: 10_000,
}, async () => {
  const daemonDir = await mkdtemp(join(tmpdir(), 'bw-owned-helper-'));
  const profiles = join(daemonDir, 'profiles');
  const profile = join(profiles, 'chromium-0-ABC123', 'profile');
  let daemon;
  let holder;
  let exited;
  try {
    await mkdir(profile, { recursive: true, mode: 0o700 });
    holder = spawn(process.execPath, ['-e', `
      const helper = require('node:child_process').spawn(process.execPath, ['-e',
        'process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 60_000)',
      ]);
      helper.stdout.once('data', () => console.log('ready'));
      process.on('SIGTERM', () => process.exit(0));
    `, '--', '--user-data-dir=' + profile], {
      detached: true, env: { ...process.env, [trackedProfileEnv]: profile }, stdio: ['ignore', 'pipe', 'inherit'],
    });
    exited = once(holder, 'exit');
    await once(holder.stdout, 'data');
    daemon = await startDaemonServer({ daemonDir });
    assert.deepEqual(await exited, [0, null]);
    assert.equal(await linuxGroupHasLiveProcesses(holder.pid), false, 'browser helper is still running');
    assert.deepEqual(await readdir(profiles), []);
  } finally {
    if (holder?.pid) {
      try { process.kill(-holder.pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    await exited;
    await daemon?.stop();
    await rm(daemonDir, { recursive: true, force: true });
  }
});

test('cancels timed-out queued and running work and handles client disconnects', {
  ...live, skip: live.skip || (process.platform === 'win32' && 'Requires a Unix socket'),
  timeout: 90_000,
}, async () => {
  const daemonDir = await mkdtemp(join(tmpdir(), 'bw-abort-'));
  const { promise: evaluating, resolve: markEvaluating } = Promise.withResolvers();
  const fixture = createServer((request, response) => {
    if (request.url === '/evaluating') markEvaluating();
    response.end('<title>Cancellation fixture</title>');
  });
  let daemon;
  let socket;
  try {
    fixture.listen(0, '127.0.0.1');
    await once(fixture, 'listening');
    const url = 'http://127.0.0.1:' + fixture.address().port;
    daemon = await startDaemonServer({ daemonDir });
    const request = (method, params, timeout = 5_000) =>
      sendDaemonRequest(method, params, { daemonDir, autoStart: false, timeout });
    const open = () => request('open', { url, executablePath, engine: 'chromium' }, 30_000);
    await open();

    // Put eval behind a wait on the same connection, with a shorter server-side deadline.
    socket = createConnection(join(daemonDir, 'daemon.sock'));
    await once(socket, 'connect');
    const wait = { id: 'wait', method: 'wait', params: { target: 15_000 }, timeout: 1_000 };
    const queued = { id: 'queued', method: 'eval', params: { expression: 'window.ran = true' }, timeout: 50 };
    let replies = '';
    socket.setEncoding('utf8').on('data', data => { replies += data; });
    socket.write(JSON.stringify(wait) + '\n' + JSON.stringify(queued) + '\n');
    await waitFor(() => replies.includes('"id":"queued"'), 'queued request should time out');
    assert.equal(replies.includes('"id":"wait"'), false, 'queued cancellation must respond before the running wait');
    assert.deepEqual(await request('eval', { expression: 'window.ran === true' }, 2_000), { value: false });
    assert.match(replies, /"id":"wait".*"error"/);

    await assert.rejects(request('wait', { target: 15_000 }, 50), /timed out/i);
    assert.equal((await request('status', {}, 1_000)).open, true, 'a cancellable timer keeps the session warm');

    socket.write(JSON.stringify({
      id: 'stuck', method: 'eval',
      params: { expression: 'fetch("/evaluating").then(() => new Promise(() => {}))' },
    }) + '\n');
    await evaluating;
    socket.destroy();
    await waitFor(async () => (await request('listSessions')).length === 0, 'disconnect should retire the stuck session');
    assert.equal((await open()).title, 'Cancellation fixture');
  } finally {
    socket?.destroy();
    await daemon?.stop();
    fixture.close();
    await rm(daemonDir, { recursive: true, force: true });
  }
});

test('recovers a crashed Chromium and removes orphaned profiles after daemon SIGKILL', {
  ...live, skip: live.skip || (process.platform !== 'linux' && 'Requires Linux /proc'),
}, async () => {
  const daemonDir = await mkdtemp(join(tmpdir(), 'bw-profile-'));
  const profiles = join(daemonDir, 'profiles');
  const daemonFile = fileURLToPath(new URL('../daemon.js', import.meta.url));
  const child = spawn(process.execPath, [daemonFile, '--serve', daemonDir], { stdio: 'ignore' });
  const exited = once(child, 'exit');
  const request = (method, params) => sendDaemonRequest(method, params, { daemonDir, autoStart: false, timeout: 10_000 });
  const open = session => request('open', { url: 'about:blank', session, executablePath, engine: 'chromium' });
  const processes = async () => {
    const pids = (await readdir('/proc')).filter(name => /^\d+$/.test(name));
    const args = await Promise.all(pids.map(pid => readFile('/proc/' + pid + '/cmdline', 'utf8').catch(() => '')));
    return args.flatMap((line, index) => line.includes('--user-data-dir=' + profiles + '/')
      ? [{ pid: Number(pids[index]), line }] : []);
  };
  try {
    await waitFor(async () => (await getDaemonStatus({ daemonDir })).running, 'daemon did not start');
    await open('crash');
    const browser = (await processes()).find(({ line }) => !line.includes('--type='));
    assert.ok(browser, 'Chrome uses a profile under the daemon runtime directory');
    assert.match(browser.line, /--remote-debugging-pipe/);
    process.kill(browser.pid, 'SIGKILL');
    await waitFor(async () => (await request('listSessions', {})).length === 0, 'crashed Chromium session should disappear');
    await open('crash');
    const active = (await processes()).find(({ line }) => !line.includes('--type='));
    assert.ok(active);
    const profile = active.line.split('\0').find(arg => arg.startsWith('--user-data-dir='));
    const orphaned = basename(dirname(profile.slice('--user-data-dir='.length)));
    assert.match(orphaned, new RegExp('^chromium-' + child.pid + '-'));
    assert.equal((await stat(join(profiles, orphaned))).mode & 0o777, 0o700);
    process.kill(active.pid, 'SIGSTOP');
    let starting;
    let restarted;
    try {
      assert.ok(child.kill('SIGKILL'));
      await exited;
      assert.ok((await readdir(profiles)).includes(orphaned), 'SIGKILL prevented graceful profile cleanup');
      starting = ensureDaemon({ daemonDir });
      void starting.catch(() => {});
      await waitFor(async () => {
        const owner = Number(await readFile(join(daemonDir, 'daemon.pid'), 'utf8').catch(() => ''));
        return owner && owner !== child.pid;
      }, 'new daemon did not claim the directory');
      await delay(100);
      assert.equal((await getDaemonStatus({ daemonDir })).running, false, 'startup waits for the old browser to exit');
      assert.ok((await readdir(profiles)).includes(orphaned), 'do not remove an active Chromium profile');
    } finally {
      process.kill(active.pid, 'SIGCONT');
      restarted = await starting;
    }
    assert.notEqual(restarted.pid, child.pid);
    assert.deepEqual(await readdir(profiles), []);
    await waitFor(async () => !(await processes()).length, 'daemon-owned Chromium processes should exit');
    await open('restarted');
    await request('close', { session: 'restarted' });
    assert.deepEqual(await readdir(profiles), []);
  } finally {
    child.kill('SIGKILL');
    await exited;
    await stopDaemon({ daemonDir });
    await rm(daemonDir, { recursive: true, force: true });
  }
});

test('persists a CLI profile and names click blockers unless forced', live, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bw-profile-'));
  const daemonDir = join(directory, 'daemon');
  const profile = join(directory, 'sign-in');
  const server = createServer((_, response) => response.writeHead(200, { 'Content-Type': 'text/html' })
    .end(`<!doctype html><button>Continue</button>
      <div id="cookie-banner" class="modal-overlay" style="position:fixed;inset:0"
        onclick="this.dataset.clicked = 'yes'"></div>`));
  const run = async (cwd, ...args) => (await exec(process.execPath, [cliPath, ...args], {
    cwd,
    env: { ...process.env, BLOODWRIGHT_DAEMON_DIR: daemonDir, BLOODWRIGHT_BROWSER_PATH: executablePath },
    timeout: 30_000,
  })).stdout.trim();
  const cli = (...args) => run(directory, ...args);
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + server.address().port;
    await run(tmpdir(), 'daemon', 'start');
    await cli('open', url, '--engine', 'chromium', '--profile', 'sign-in');
    await assert.rejects(cli('open', url, '--profile', 'other'),
      /Cannot change profile on an open session; close it first/);
    await cli('eval', `localStorage.setItem('bw', 'stored'); document.cookie = 'bw=signed-in; Max-Age=3600; Path=/'`);
    await assert.rejects(cli('click', 'button'), /Cannot click target: obscured by div#cookie-banner\.modal-overlay/);
    assert.equal(await cli('click', 'button', '--force'), 'ok');
    assert.equal(await cli('eval', 'document.querySelector("#cookie-banner").dataset.clicked'), 'yes');
    await pauseStorage(profile);
    await cli('close');
    assert.equal((await stat(profile)).isDirectory(), true);

    const reopened = JSON.parse(await cli('batch', JSON.stringify([
      { action: 'open', url, engine: 'chromium', profile: 'sign-in' },
    ])));
    assert.equal(reopened.stepsCompleted, 1);
    assert.equal(await cli('eval', 'localStorage.getItem("bw")'), 'stored');
    assert.match(await cli('eval', 'document.cookie'), /\bbw=signed-in\b/);
    await cli('close');
    assert.equal((await stat(profile)).isDirectory(), true);
  } finally {
    server.close();
    await stopDaemon({ daemonDir });
    await rm(directory, { recursive: true, force: true });
  }
});

test('keeps CLI sessions alive across subprocesses and stops the daemon', {
  skip: !executablePath && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests',
  timeout: 60_000,
}, async () => {
  const daemonDir = await mkdtemp(join(tmpdir(), 'bw-cli-'));
  const server = createServer((_, response) => response
    .writeHead(200, { 'Content-Type': 'text/html' })
    .end(`<!doctype html><title>Daemon fixture</title>
      <button onclick="document.querySelector('output').textContent = 'Updated'">Update</button>
      <output>Waiting</output>
      <label>Name <input></label>`));
  const cli = async (...args) => (await exec(process.execPath, [cliPath, ...args], {
    env: { ...process.env, BLOODWRIGHT_DAEMON_DIR: daemonDir, BLOODWRIGHT_BROWSER_PATH: executablePath },
    timeout: args[0] === 'open' ? 40_000 : 15_000,
  })).stdout.trim();
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + server.address().port;
    assert.deepEqual(JSON.parse(await cli('daemon', 'status', '--json')), { running: false });
    const opened = JSON.parse(await cli('open', url, '--engine', 'chromium', '--session', 'fixture', '--json'));
    assert.equal(opened.title, 'Daemon fixture');
    assert.equal(opened.session, 'fixture');
    const evaluation = JSON.parse(await cli('eval',
      '(() => { const shared = { count: 12345678901234567890n }; const result = { a: shared, b: shared }; result.self = result; return result; })()',
      '-s', 'fixture', '--json'));
    assert.deepEqual(evaluation, {
      value: { a: { count: '12345678901234567890' }, b: { count: '12345678901234567890' }, self: '[Circular]' },
    });
    const first = await cli('snapshot', '-i', '-s', 'fixture');
    const button = first.match(/button "Update" \[ref=(e\d+)\]/)[1];
    const input = first.match(/textbox "Name" \[ref=(e\d+)\]/)[1];
    assert.equal(await cli('click', '@' + button, '-s', 'fixture'), 'ok');
    assert.equal(await cli('fill', input, 'Jo', '-s', 'fixture'), 'ok');
    const diff = JSON.parse(await cli('snapshot', '--interactive', '--diff', '--json', '-s', 'fixture'));
    assert.equal(diff.isDiff, true);
    assert.match(diff.text, /\+ .*value="Jo"/);
    assert.equal(await cli('text', 'output', '-s', 'fixture'), 'Updated');
    assert.equal(await cli('snapshot', '-i', '-d', '-s', 'fixture'), '(no changes)');
    const fused = JSON.parse(await cli('fill', input, 'Jules', '--snap-diff', '-i', '-s', 'fixture', '--json'));
    assert.equal(fused.snapshot.isDiff, true);
    assert.match(fused.snapshot.text, /\+ .*value="Jules"/);
    const scoped = await cli('click', 'button', '--snap', '--selector', 'label', '--viewport-only', '-s', 'fixture');
    assert.match(scoped, /textbox "Name"/);
    assert.doesNotMatch(scoped, /Update/);
    const batched = JSON.parse(await cli('batch', JSON.stringify([
      { action: 'fill', target: 'input', value: 'Batch' }, { action: 'wait', target: 1 },
    ]), '--snap', '--max-nodes', '1', '--max-chars', '100', '-s', 'fixture', '--json'));
    assert.equal(batched.stepsCompleted, 2);
    assert.equal(batched.snapshot.truncated, true);
    assert.match(batched.snapshot.text, /truncated/);
    await assert.rejects(cli('batch', '[{"action":"click","target":"@e999"}]', '-s', 'fixture', '--json'),
      error => error.code === 1 && JSON.parse(error.stdout).stepIndex === 0);
    await assert.rejects(cli('batch', '[{"action":"wait","target":200},{"action":"click","target":"#missing"}]',
      '--timeout', '100', '-s', 'fixture', '--json'), error => {
      assert.equal(error.code, 1);
      const { stepIndex, stepsCompleted, error: message, outcome, results } = JSON.parse(error.stdout);
      assert.equal(stepIndex, 1);
      assert.equal(stepsCompleted, 1);
      assert.match(message, /Timeout 100ms exceeded/);
      assert.equal(outcome.status, 'failed');
      assert.equal(results[1].outcome.evidence.dispatched, false);
      return true;
    });
    assert.equal(JSON.parse(await cli('status', '-s', 'fixture', '--json')).open, true);
    await assert.rejects(cli('click', 'button', '--snap', '--snap-diff', '-s', 'fixture'), /not both/);
    await cli('tab', 'new', url, '-s', 'fixture');
    await assert.rejects(cli('wait', '.never-present', '--timeout', '150', '-s', 'fixture'), {
      code: 1, stderr: /Timeout 150ms exceeded/,
    });
    assert.equal(JSON.parse(await cli('tabs', '-s', 'fixture', '--json')).tabs.length, 2);
    assert.equal(await cli('sessions'), 'fixture');
    await assert.rejects(cli('click', '@e999', '-s', 'fixture'), { code: 1, stderr: /Unknown ref/ });
    assert.equal(JSON.parse(await cli('daemon', 'status', '--json')).running, true);
    assert.deepEqual(JSON.parse(await cli('daemon', 'stop', '--json')), { stopped: true });
    assert.deepEqual(JSON.parse(await cli('daemon', 'status', '--json')), { running: false });
  } finally {
    try {
      await stopDaemon({ daemonDir });
    } finally {
      server.close();
      await rm(daemonDir, { recursive: true, force: true });
    }
  }
});

test('CLI attaches over WebSocket CDP without closing the external browser', live, async (t) => {
  const external = await launchBrowser({ executablePath, timeout: 10_000 });
  t.after(() => external.close());
  const daemonDir = await mkdtemp(join(tmpdir(), 'bw-cli-remote-'));
  t.after(async () => {
    try {
      await stopDaemon({ daemonDir });
    } finally {
      await rm(daemonDir, { recursive: true, force: true });
    }
  });
  const cli = async (...args) => (await exec(process.execPath, [cliPath, ...args], {
    env: { ...process.env, BLOODWRIGHT_DAEMON_DIR: daemonDir, BLOODWRIGHT_DRIVER: 'direct',
      BLOODWRIGHT_BROWSER_PATH: join(daemonDir, 'no-local-browser') },
    timeout: 15_000,
  })).stdout.trim();

  const url = 'data:text/html,<title>Remote CLI</title><h1>External browser</h1>';
  assert.equal(JSON.parse(await cli('open', url, '--cdp-url', external.endpoint, '--json')).title, 'Remote CLI');
  assert.match(await cli('snapshot'), /heading "External browser"/);
  assert.equal(await cli('eval', 'document.querySelector("h1").textContent'), 'External browser');
  assert.equal(JSON.parse(await cli('close', '--json')).closed, true);
  assert.equal(JSON.parse(await cli('status', '--json')).open, false);

  const browser = await connectDirect(external.endpoint, { timeout: 5_000 });
  try {
    assert.ok((await browser.send('Browser.getVersion')).product);
  } finally {
    await browser.close();
  }
});
