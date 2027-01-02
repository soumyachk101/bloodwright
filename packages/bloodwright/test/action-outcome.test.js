import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { stopDaemon } from 'bloodwright-core/daemon';
import { ActionError, SessionManager } from 'bloodwright-core/session';

const chrome = process.env.BLOODWRIGHT_TEST_CHROME;
const native = process.env.BLOODWRIGHT_TEST_NATIVE_CLI;
const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const exec = promisify(execFile);
const env = { ...process.env, BLOODWRIGHT_BROWSER_PATH: chrome, BLOODWRIGHT_DRIVER: 'direct' };
const live = { skip: !chrome && 'Set BLOODWRIGHT_TEST_CHROME for stock Chrome coverage', timeout: 30_000 };

async function fixture(t) {
  let submissions = 0;
  let noContentRequests = 0;
  const server = createServer((req, res) => {
    if (req.url === '/submit') {
      submissions++;
      res.writeHead(200, { 'Content-Type': 'text/html' }).write('<title>Receipt</title>');
      return;
    }
    if (req.url === '/no-content') {
      noContentRequests++;
      res.writeHead(204).end();
      return;
    }
    if (req.url === '/download') {
      res.writeHead(200, { 'Content-Disposition': 'attachment; filename="receipt.txt"' }).end('Receipt');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(
      '<title>Form</title><button onclick="this.textContent = \'Saved\'">Save</button>');
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { url: `http://127.0.0.1:${server.address().port}`, count: () => submissions, noContent: () => noContentRequests };
}

async function refusedUrl() {
  const server = createServer();
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const { port } = server.address();
  await once(server.close(), 'close');
  return `http://127.0.0.1:${port}`;
}

function verify(outcome, status, action, target, dispatched = status !== 'failed') {
  assert.equal(outcome.status, status);
  assert.equal(outcome.retrySafe, status === 'failed');
  assert.equal(outcome.evidence.dispatched, dispatched);
  assert.equal(outcome.evidence.action, action);
  assert.equal(outcome.evidence.target, target);
  if (status !== 'succeeded') assert.ok(outcome.evidence.reason);
}

test('direct CDP distinguishes preflight rejection from a lost result', live, async t => {
  const { url, count, noContent } = await fixture(t);
  const manager = new SessionManager({ driver: 'direct' });
  t.after(() => manager.closeAll());
  const opened = await manager.open({ url, engine: 'chromium', executablePath: chrome });
  verify(opened.outcome, 'succeeded', 'open', url);
  assert.equal(opened.outcome.evidence.url, url + '/');
  verify((await manager.wait({ target: 0 })).outcome, 'succeeded', 'wait', '0', false);
  verify((await manager.forward()).outcome, 'succeeded', 'forward', undefined, false);
  const clicked = await manager.click({ target: 'button' });
  verify(clicked.outcome, 'succeeded', 'click', 'button');
  assert.equal(clicked.outcome.evidence.navigated, false);
  assert.equal((await manager.text({ target: 'button' })).text, 'Saved');
  await assert.rejects(manager.click({ target: '@e999' }), error => {
    assert.ok(error instanceof ActionError);
    verify(error.outcome, 'failed', 'click', '@e999');
    assert.equal(error.outcome.evidence.urlBefore, url + '/');
    return true;
  });
  const refused = await refusedUrl();
  await assert.rejects(manager.open({ url: refused }), error => {
    verify(error.outcome, 'failed', 'open', refused);
    assert.match(error.message, /net::ERR_CONNECTION_REFUSED/);
    return true;
  });
  await assert.rejects(manager.open({ url: url + '/no-content' }), error => {
    verify(error.outcome, 'uncertain', 'open', url + '/no-content');
    assert.match(error.message, /net::ERR_ABORTED/);
    return true;
  });
  assert.equal(noContent(), 1);
  await assert.rejects(manager.open({ url: url + '/download' }), error => {
    verify(error.outcome, 'uncertain', 'open', url + '/download');
    assert.match(error.message, /Navigation started a download|net::ERR_ABORTED/);
    return true;
  });
  await manager.open({ url });
  const batch = await manager.batch(undefined, { steps: [
    { action: 'click', target: 'button' },
    { action: 'open', url: url + '/submit', timeout: 500 },
    { action: 'open', url: url + '/submit' },
  ] });
  verify(batch.outcome, 'uncertain', 'batch', undefined);
  assert.equal(batch.stepsCompleted, 1);
  assert.equal(batch.results.length, 2);
  verify(batch.results[1].outcome, 'uncertain', 'open', url + '/submit');
  assert.equal(count(), 1, 'the request reached the fixture despite the lost outcome');
});

test('CLI exposes action evidence in JSON and retry guidance in human output', live, async t => {
  const { url, count } = await fixture(t);
  const daemonDir = await mkdtemp(join(tmpdir(), 'bw-outcomes-'));
  t.after(async () => {
    await stopDaemon({ daemonDir });
    await rm(daemonDir, { recursive: true, force: true });
  });
  const run = (...args) => exec(process.execPath, [cli, '--daemon-dir', daemonDir, ...args], { env });
  const opened = JSON.parse((await run('open', url, '--engine', 'chromium', '--json')).stdout);
  verify(opened.outcome, 'succeeded', 'open', url);
  assert.equal((await run('click', 'button')).stdout, 'ok\n');
  await assert.rejects(run('click', '@e999'), { code: 1, stderr: /\[failed, retry-safe\]/ });
  await assert.rejects(run('click', '@e999', '--json'), error => {
    verify(JSON.parse(error.stdout).outcome, 'failed', 'click', '@e999');
    return error.code === 1 && error.stderr === '';
  });
  await assert.rejects(run('open', url + '/submit', '--timeout', '500', '--json'), error => {
    verify(JSON.parse(error.stdout).outcome, 'uncertain', 'open', url + '/submit');
    return error.code === 1 && error.stderr === '';
  });
  assert.equal(count(), 1);
  await assert.rejects(run('open', url + '/submit', '--timeout', '500'),
    { code: 1, stderr: /\[uncertain, do-not-retry\]/ });
  assert.equal(count(), 2);
});

for (const [label, command, args] of [
  ['Node', process.execPath, [cli, 'mcp', '--no-native', '--engine', 'chromium']],
  ['native Blood', native, ['mcp', '--native', '--engine', 'chromium']],
]) {
  test(`${label} MCP reports completed, rejected and indeterminate actions`, {
    ...live, skip: live.skip || (!command && 'Set BLOODWRIGHT_TEST_NATIVE_CLI for native Blood coverage'),
  }, async t => {
    const { url, count, noContent } = await fixture(t);
    const server = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'inherit'] });
    const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
    const exited = once(server, 'exit');
    t.after(async () => {
      server.stdin.end();
      await exited;
    });
    let id = 0;
    const action = async (name, params, isError) => {
      server.stdin.write(JSON.stringify({
        jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name: 'browser_' + name, arguments: params },
      }) + '\n');
      const { value } = await lines.next();
      const reply = JSON.parse(value);
      assert.equal(reply.id, id);
      assert.equal(reply.result.isError, isError);
      return reply.result.structuredContent?.outcome ?? JSON.parse(reply.result.content[0].text).outcome;
    };
    verify(await action('open', { url }), 'succeeded', 'open', url);
    verify(await action('wait', { target: 0 }), 'succeeded', 'wait', '0', false);
    verify(await action('forward', {}), 'succeeded', 'forward', undefined, false);
    verify(await action('batch', { steps: [] }), 'succeeded', 'batch', undefined, false);
    verify(await action('click', { target: 'button' }), 'succeeded', 'click', 'button');
    verify(await action('click', {}, true), 'failed', 'click', undefined);
    verify(await action('click', { target: '@e999' }, true), 'failed', 'click', '@e999');
    const refused = await refusedUrl();
    verify(await action('open', { url: refused }, true), 'failed', 'open', refused);
    verify(await action('open', { url: url + '/no-content' }, true), 'uncertain', 'open', url + '/no-content');
    assert.equal(noContent(), 1);
    verify(await action('open', { url: url + '/download' }, true), 'uncertain', 'open', url + '/download');
    verify(await action('open', { url: url + '/submit', timeout: 500 }, true), 'uncertain', 'open', url + '/submit');
    assert.equal(count(), 1);
  });
}
