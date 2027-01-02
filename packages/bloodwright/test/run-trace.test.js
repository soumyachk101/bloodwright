import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { stopDaemon } from 'bloodwright-core/daemon';
import { createMcpServer } from 'bloodwright-core/mcp';
import { SessionManager } from 'bloodwright-core/session';
import { RunTraceRecorder } from '../run-trace.js';

const chrome = process.env.BLOODWRIGHT_TEST_CHROME;
const live = { skip: !chrome && 'Set BLOODWRIGHT_TEST_CHROME for stock Chrome coverage', timeout: 30_000 };
const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const exec = promisify(execFile);

async function output(t) {
  const dir = await mkdtemp(join(tmpdir(), 'bw-run-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function readTrace(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

test('trace redacts secret patterns recursively and drops cookie and input values by default', async t => {
  const path = join(await output(t), 'nested', 'redaction.json');
  const recorder = new RunTraceRecorder({ session: 'unit', path, redact: true, includeInputValues: false });
  const text = [
    'https://' + ['alice', 'basic-secret'].join(':') + '@example.com/?%61ccess_token=query-secret&code=oauth-secret&q=keep',
    'Authorization: Bearer header-secret',
    'Bearer bearer-secret',
    'eyJaaa.eyJbbb.sig sk-example pk_live_example sk_live_example ghp_example gho_example ghu_example ghs_example',
    'github_pat_example xoxb-example xoxa-example AKIA1234567890123456 AIza' + 'a'.repeat(35),
    'Cookie: foo=cookie-secret',
    'Set-Cookie: bar=set-cookie-secret',
    '{"cookie":"json-cookie-secret"}',
    'password="some password" token=bare-token secret=bare-secret api_key=bare-key',
    '-----BEGIN PRIVATE KEY-----\nprivate-material\n-----END PRIVATE KEY-----',
  ].join('\n');
  const input = recorder.input('batch', { steps: [
    { action: 'fill', target: 'input', value: 'private-fill' },
    { action: 'type', target: 'input', text: 'private-type' },
  ] });
  recorder.record({ action: 'batch', input, saw: { text: text + '\nprivate-fill private-type' },
    error: 'Failed: token=error-token', outcome: { status: 'failed', evidence: { reason: text } } });
  const raw = await readFile(path, 'utf8');
  assert.doesNotMatch(raw, /alice|basic-secret|query-secret|oauth-secret|header-secret|bearer-secret|eyJaaa|sk-example|[ps]k_live_example|gh[pous]_example|github_pat_example|xox[ab]-example|AKIA123|AIza|cookie-secret|some password|bare-(token|secret|key)|private-(material|fill|type)|error-token/);
  assert.match(raw, /q=keep/);
  assert.deepEqual(JSON.parse(raw).events[0].input.steps, [
    { action: 'fill', target: 'input', value: '[REDACTED]' },
    { action: 'type', target: 'input', text: '[REDACTED]' },
  ]);
});

test('trace input opt-in still scrubs recognized secrets and cookie eval', async t => {
  const path = join(await output(t), 'opt-in.json');
  const recorder = new RunTraceRecorder({ session: 'unit', path, redact: true, includeInputValues: true });
  recorder.record({ action: 'fill', input: recorder.input('fill', { value: 'keep sk-example' }) });
  for (const [expression, value] of [
    ['document.cookie', 'session=opaque-cookie'],
    ['getMetadata()', { cookies: ['opaque-cookie'], access_token: 'opaque-token', result: 'keep' }],
  ]) {
    const input = recorder.input('eval', { expression });
    recorder.record({ action: 'eval', input, saw: recorder.observation('eval', input, { value }) });
  }
  const trace = await readTrace(path);
  assert.deepEqual(trace.events.map(event => [event.input, event.saw]), [
    [{ value: 'keep [REDACTED]' }, undefined],
    [{ expression: '[REDACTED]' }, { value: '[REDACTED]' }],
    [{ expression: 'getMetadata()' }, { value: { cookies: '[REDACTED]', access_token: '[REDACTED]', result: 'keep' } }],
  ]);
});

test('an unredacted cyclic eval result does not prevent later events or finalization', async t => {
  const path = join(await output(t), 'cycle.json');
  const recorder = new RunTraceRecorder({ session: 'unit', path, redact: false, includeInputValues: true });
  const shared = { count: 1n };
  const value = { left: shared, right: shared, children: [] };
  value.children.push(value);
  const input = recorder.input('eval', { expression: 'getCircularResult()' });
  recorder.record({ action: 'eval', input, saw: recorder.observation('eval', input, { value }) });
  assert.deepEqual((await readTrace(path)).events[0].saw.value, {
    left: { count: '1' }, right: { count: '1' }, children: ['[Circular]'],
  });
  recorder.record({ action: 'text', saw: { text: 'still recording' } });
  assert.equal(recorder.stop().events, 2);
  const trace = await readTrace(path);
  assert.equal(trace.events[1].saw.text, 'still recording');
  assert.ok(trace.stoppedAt);
});

test('input scrubbing preserves action and outcome names when they overlap with a hidden value', async t => {
  const path = join(await output(t), 'overlap.json');
  const recorder = new RunTraceRecorder({ session: 'unit', path, redact: true, includeInputValues: false });
  const input = recorder.input('fill', { target: 'input', value: 'text' });
  recorder.record({ action: 'fill', input, outcome: { status: 'succeeded', evidence: { action: 'fill' } } });
  recorder.record({ action: 'text', saw: { text: 'text' } });
  const [fill, text] = (await readTrace(path)).events;
  assert.equal(fill.outcome.status, 'succeeded');
  assert.equal(text.action, 'text');
  assert.equal(text.saw.text, '[REDACTED]');
});

test('hidden values scrub payloads without modifying event metadata or matching short substrings', async t => {
  const path = join(await output(t), 'metadata.json');
  const session = 'run-2026';
  const recorder = new RunTraceRecorder({ session, path, redact: true, includeInputValues: false });
  const timestamp = '2026-02-02T02:02:02.000Z';
  const input = recorder.input('batch', { steps: [
    { action: 'fill', target: 'input', value: '2' },
    { action: 'type', target: 'input', text: '2026' },
  ] });
  recorder.record({
    action: 'batch', timestamp, durationMs: 2026, input,
    saw: { text: '2026 has 12 results' },
    changes: { steps: [{ stepIndex: 0, action: 'fill', timestamp, durationMs: 2 }] },
  });
  const { events: [event] } = await readTrace(path);
  assert.deepEqual([event.step, event.session, event.timestamp, event.durationMs, event.action],
    [1, session, timestamp, 2026, 'batch']);
  assert.equal(event.input.steps[0].value, '[REDACTED]');
  assert.equal(event.input.steps[1].text, '[REDACTED]');
  assert.equal(event.saw.text, '[REDACTED] has 12 results');
  assert.deepEqual(event.changes.steps, [{ stepIndex: 0, action: 'fill', timestamp, durationMs: 2 }]);
});

test('empty traces, duplicate start, missing stop, and closeAll finalization', async t => {
  const dir = await output(t);
  const manager = new SessionManager();
  const path = join(dir, 'empty.json');
  await assert.rejects(manager.runTraceStop(), /No active run trace/);
  await assert.rejects(manager.runTraceStart({ path: '' }), /non-empty/);
  assert.deepEqual(await manager.runTraceStart({ path }), { session: 'default', path });
  await assert.rejects(manager.runTraceStart({ path }), /already active/);
  await assert.rejects(manager.runTraceStart({ session: 'other', path }), /already in use/);
  assert.deepEqual((await manager.runTraceStop()).summary, {
    totalEvents: 0, actions: 0, succeeded: 0, failed: 0, uncertain: 0,
  });
  assert.ok((await readTrace(path)).stoppedAt);
  await manager.runTraceStart({ session: 'unused', path });
  await manager.closeAll();
  const closed = await readTrace(path);
  assert.ok(closed.stoppedAt);
  assert.deepEqual(closed.events.map(event => event.action), ['close']);
});

test('records an action rejected before it starts', async t => {
  const path = join(await output(t), 'aborted.json');
  const manager = new SessionManager();
  await manager.runTraceStart({ path });
  const signal = AbortSignal.abort(new Error('Canceled'));
  await assert.rejects(manager.click({ target: '@e999', signal }), /Canceled/);
  const result = await manager.runTraceStop();
  assert.equal(result.summary.failed, 1);
  assert.equal((await readTrace(path)).events[0].outcome.retrySafe, true);
});

test('stock Chrome saves a successful named run and ignores other sessions', live, async t => {
  const path = join(await output(t), 'successful.json');
  const manager = new SessionManager({ driver: 'direct' });
  t.after(() => manager.closeAll());
  const session = 'success';
  await manager.runTraceStart({ path, session });
  await assert.rejects(manager.snapshot(), /No open session/);
  await manager.open({ session, url: 'about:blank', engine: 'chromium', executablePath: chrome });
  await manager.eval({ session, expression: 'document.body.textContent = "Hello trace"' });
  await manager.snapshot({ session });
  await manager.snapshot({ session, diff: true });
  const { summary } = await manager.runTraceStop({ session });
  assert.deepEqual(summary, { totalEvents: 4, actions: 1, succeeded: 4, failed: 0, uncertain: 0 });
  const trace = await readTrace(path);
  assert.ok(trace.stoppedAt);
  assert.ok(trace.events.every(event => event.session === session));
  assert.match(trace.events[2].saw.text, /Hello trace/);
  assert.equal(trace.events[3].changes.snapshotChanged, false);
});

test('stock Chrome trace preserves observations, fused changes, and a failed action', live, async t => {
  const path = join(await output(t), 'run.json');
  const manager = new SessionManager({ driver: 'direct' });
  t.after(() => manager.closeAll());
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(
      '<title>Form</title><label>Password <input type="password"></label>'
      + '<button onclick="this.textContent=\'Saved\';document.title=\'Done\'">Save</button>');
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = 'http://127.0.0.1:' + server.address().port + '/?token=trace-fixture-token';
  await manager.runTraceStart({ path });
  await manager.open({ url, engine: 'chromium', executablePath: chrome });
  await manager.fill({ target: 'input', value: 'trace-fixture-password' });
  await manager.snapshot();
  await manager.click({ target: 'button', snapshot: 'diff' });
  await manager.text({ target: 'button' });
  await manager.eval({ expression: '"trace-fixture-eval"' });
  const batch = await manager.batch('default', { steps: [{ action: 'wait', target: 0 }, { action: 'click', target: '@e999' }] });
  assert.equal(batch.stepsCompleted, 1);
  await assert.rejects(manager.click({ target: '@e999' }), /Unknown ref/);
  const raw = await readFile(path, 'utf8');
  assert.doesNotMatch(raw, /trace-fixture-(token|password|eval)/);
  const trace = JSON.parse(raw);
  assert.equal(trace.version, 1);
  assert.equal(trace.stoppedAt, null);
  assert.deepEqual(trace.events.map(({ action }) => action), ['open', 'fill', 'snapshot', 'click', 'text', 'eval', 'batch', 'click']);
  const [open, fill, snapshot, click, text, evaluated, batched, failed] = trace.events;
  assert.equal(open.outcome.status, 'succeeded');
  assert.match(open.input.url, /token=\[REDACTED\]/);
  assert.equal(fill.input.value, '[REDACTED]');
  assert.match(snapshot.saw.text, /button "Save"/);
  assert.match(click.saw.text, /button "Saved"/);
  assert.equal(click.saw.isDiff, true);
  assert.equal(click.outcome.status, 'succeeded');
  assert.deepEqual(click.changes, {
    urlBefore: open.input.url, urlAfter: open.input.url, navigated: false,
    titleBefore: 'Form', titleAfter: 'Done', snapshotChanged: true,
  });
  assert.deepEqual(text.saw, { text: 'Saved' });
  assert.deepEqual(evaluated.saw, { value: '[REDACTED]' });
  assert.deepEqual(batched.changes.steps.map(step => step.outcome.status), ['succeeded', 'failed']);
  assert.equal(failed.step, 8);
  assert.equal(failed.outcome.status, 'failed');
  assert.equal(failed.outcome.retrySafe, true);
  assert.match(failed.error, /Unknown ref: e999/);
  assert.ok(Number.isFinite(failed.durationMs));
  await manager.close();
  const closed = await readTrace(path);
  assert.equal(closed.events.at(-1).action, 'close');
  assert.deepEqual(closed.summary, { totalEvents: 9, actions: 5, succeeded: 7, failed: 2, uncertain: 0 });
  assert.ok(closed.stoppedAt);
});

test('CLI starts and stops a named local run trace', { timeout: 20_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'bw-run-'));
  const path = join(root, 'cli.json');
  const daemonDir = join(root, 'daemon');
  t.after(async () => {
    try { await stopDaemon({ daemonDir }); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  const command = async (...args) => {
    const { stdout } = await exec(process.execPath, [cli, '--daemon-dir', daemonDir, '-s', 'cli', '--json', ...args]);
    return JSON.parse(stdout);
  };
  assert.deepEqual(await command('run-trace', 'start', path, '--no-redact', '--include-input-values'), { session: 'cli', path });
  await assert.rejects(command('click', '@e999'), error => JSON.parse(error.stdout).outcome.status === 'failed');
  const result = await command('run-trace', 'stop');
  assert.equal(result.events, 1);
  assert.equal(result.summary.failed, 1);
  const trace = await readTrace(path);
  assert.deepEqual(trace.redaction, { enabled: false, includeInputValues: true });
  assert.equal(trace.events[0].session, 'cli');
});

test('Node MCP starts and stops a trace and confines output to its output directory', async t => {
  const root = await realpath(await output(t));
  const key = 'BLOODWRIGHT_MCP_OUTPUT_DIR';
  const original = process.env[key];
  process.env[key] = root;
  const input = new PassThrough();
  const outputStream = new PassThrough();
  const server = createMcpServer({ input, output: outputStream });
  if (original === undefined) delete process.env[key];
  else process.env[key] = original;
  t.after(async () => { await server.close(); input.destroy(); outputStream.destroy(); });
  const lines = createInterface({ input: outputStream })[Symbol.asyncIterator]();
  let id = 0;
  async function call(name, args) {
    input.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
    return JSON.parse((await lines.next()).value).result;
  }
  const outside = await call('browser_run_trace_start', { path: '../outside.json' });
  assert.equal(outside.isError, true);
  assert.match(outside.content[0].text, /inside the MCP output directory/);
  const started = await call('browser_run_trace_start', { path: 'nested/mcp.json' });
  const path = join(root, 'nested', 'mcp.json');
  assert.deepEqual(JSON.parse(started.content[0].text), { session: 'default', path });
  assert.equal((await call('browser_snapshot')).isError, true);
  const result = JSON.parse((await call('browser_run_trace_stop')).content[0].text);
  assert.equal(result.summary.failed, 1);
  assert.match((await readTrace(path)).events[0].error, /No open session/);
});
