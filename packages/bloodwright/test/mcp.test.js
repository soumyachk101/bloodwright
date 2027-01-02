import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { link, mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { connectDirect } from 'bloodwright-core';
import { createMcpServer } from 'bloodwright-core/mcp';
import manifest from 'bloodwright-core/package.json' with { type: 'json' };
import { launchBrowser } from '../launcher.js';

const cliPath = fileURLToPath(new URL('../cli.js', import.meta.url));
const executablePath = process.env.BLOODWRIGHT_TEST_CHROME;

function client(input, output) {
  const lines = createInterface({ input: output, terminal: false })[Symbol.asyncIterator]();
  let nextId = 0;
  const send = message => input.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const notify = method => send({ method });
  const read = async () => {
    const { value, done } = await lines.next();
    assert.equal(done, false, 'MCP stream ended before a response');
    const response = JSON.parse(value);
    for (const message of Array.isArray(response) ? response : [response]) assert.equal(message.jsonrpc, '2.0');
    return response;
  };
  const request = async (method, params) => {
    const id = ++nextId;
    send({ id, method, params });
    const response = await read();
    assert.equal(response.id, id);
    return response;
  };
  const call = async (name, args) => (await request('tools/call', { name, arguments: args })).result;
  return { send, notify, read, request, call };
}

test('negotiates MCP, lists tools, and handles notifications and JSON-RPC errors', { timeout: 5_000 }, async (t) => {
  const input = new PassThrough();
  const output = new PassThrough();
  const server = createMcpServer({ input, output });
  t.after(() => { input.destroy(); output.destroy(); });
  const rpc = client(input, output);
  const initialized = await rpc.request('initialize', { protocolVersion: '2025-03-26' });
  assert.deepEqual(initialized.result, {
    protocolVersion: '2025-03-26',
    capabilities: { tools: {} },
    serverInfo: { name: 'bloodwright', version: manifest.version },
  });
  rpc.notify('notifications/initialized');
  assert.deepEqual((await rpc.request('ping')).result, {});
  assert.equal((await rpc.request('initialize', { protocolVersion: 'future' })).result.protocolVersion, '2024-11-05');

  const { result } = await rpc.request('tools/list');
  assert.deepEqual(result.tools.map(tool => tool.name), [
    'browser_open', 'browser_snapshot', 'browser_click', 'browser_fill', 'browser_type', 'browser_press',
    'browser_hover', 'browser_select', 'browser_text', 'browser_eval', 'browser_screenshot', 'browser_resize',
    'browser_emulate_media', 'browser_tabs',
    'browser_new_tab', 'browser_switch_tab', 'browser_close_tab', 'browser_back', 'browser_forward',
    'browser_reload', 'browser_wait', 'browser_close', 'browser_run_trace_start', 'browser_run_trace_stop',
    'browser_batch',
  ]);
  assert.deepEqual(result.tools[0].inputSchema.required, ['url']);
  assert.deepEqual(result.tools[0].inputSchema.properties.engine.enum, ['auto', 'blood', 'chromium']);
  assert.equal(result.tools[0].inputSchema.properties.profile.type, 'string');
  assert.equal(result.tools[0].inputSchema.properties.profile.maxLength, 4096);
  assert.equal(result.tools[2].inputSchema.properties.force.type, 'boolean');
  assert.equal(result.tools.every(tool => tool.inputSchema.type === 'object' && tool.description), true);
  assert.ok(JSON.stringify(result.tools).length < 13_000);
  const { items } = result.tools.at(-1).inputSchema.properties.steps;
  assert.deepEqual(items.required, ['action']);
  assert.equal(items.properties.profile.type, 'string');
  assert.equal(items.properties.force.type, 'boolean');
  assert.deepEqual(items.properties.action.enum, [
    'open', 'click', 'fill', 'type', 'press', 'hover', 'select', 'back', 'forward', 'reload', 'wait',
  ]);

  rpc.notify('unknown-notification');
  assert.deepEqual((await rpc.request('unknown')).error, { code: -32601, message: 'Method not found' });
  input.write('{malformed\n');
  assert.deepEqual(await rpc.read(), { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  input.write('null\n');
  assert.deepEqual((await rpc.read()).error, { code: -32600, message: 'Invalid Request' });
  input.write(JSON.stringify([
    { jsonrpc: '2.0', id: 'batch', method: 'ping' },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
  ]) + '\n');
  assert.deepEqual(await rpc.read(), [{ jsonrpc: '2.0', id: 'batch', result: {} }]);

  assert.deepEqual(await rpc.call('browser_click', {}), {
    isError: true, content: [{ type: 'text', text: JSON.stringify({
      error: 'Missing required tool argument: target',
      outcome: { status: 'failed', retrySafe: true,
        evidence: { action: 'click', dispatched: false, reason: 'Missing required tool argument: target' } },
    }) }],
  });
  assert.deepEqual(await rpc.call('browser_snapshot'), {
    isError: true, content: [{ type: 'text', text: 'No open session: default' }],
  });
  input.end();
  await server.closed;
});

test('applies configurable defaults, preserves overrides, and closes sessions on input close', { timeout: 5_000 }, async (t) => {
  const input = new PassThrough();
  const output = new PassThrough();
  t.after(() => { input.destroy(); output.destroy(); });
  const calls = [];
  let closed = 0;
  const server = createMcpServer({
    input, output,
    defaults: {
      defaultSession: 'fixture', defaultTimeout: 100, defaultEngine: 'chromium',
      defaultHeadless: false, defaultCdpUrl: 'http://localhost:9222', defaultProfile: 'default-profile',
    },
    sessionManager: {
      open(options) { calls.push(options); },
      eval() {
        const value = { count: 12345678901234567890n };
        value.self = value;
        return { value };
      },
      screenshot({ path }) { return { path }; },
      closeAll() { closed++; },
    },
  });
  const rpc = client(input, output);
  await rpc.call('browser_open', { url: 'about:blank' });
  await rpc.call('browser_open', {
    url: 'about:blank', session: 'another', timeout: 0, engine: 'auto', headless: true, cdpUrl: 'http://localhost:9223',
    profile: 'custom-profile',
  });
  assert.deepEqual(calls, [
    { url: 'about:blank', session: 'fixture', timeout: 100, engine: 'chromium', headless: false, cdpUrl: 'http://localhost:9222',
      profile: 'default-profile' },
    { url: 'about:blank', session: 'another', timeout: 0, engine: 'auto', headless: true, cdpUrl: 'http://localhost:9223',
      profile: 'custom-profile' },
  ]);
  const evaluated = await rpc.call('browser_eval', { expression: 'fixture' });
  assert.deepEqual(JSON.parse(evaluated.content[0].text), { value: { count: '12345678901234567890', self: '[Circular]' } });
  assert.deepEqual(await rpc.call('browser_screenshot', { path: 'fixture.png' }),
    { content: [{ type: 'text', text: 'Saved screenshot to ' + join(await realpath(process.cwd()), 'fixture.png') }] });
  input.destroy();
  await server.closed;
  await server.close();
  assert.equal(closed, 1);
});

function mockServer(t, sessionManager) {
  const input = new PassThrough();
  const output = new PassThrough();
  const server = createMcpServer({ input, output, sessionManager: { closeAll() {}, ...sessionManager } });
  t.after(async () => {
    input.destroy();
    await server.close();
    output.destroy();
  });
  return { input, rpc: client(input, output) };
}

async function rejectsTool(rpc, name, args, message) {
  const result = await rpc.call('browser_' + name, args);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, message);
}

test('validates snapshot options and nested batch steps before dispatch', { timeout: 5_000 }, async (t) => {
  const calls = [];
  const { rpc } = mockServer(t, {
    open(options) { calls.push(options); },
    click(options) { calls.push(options); },
    snapshot(options) { calls.push(options); return { text: 'scoped' }; },
    batch(session, options) { calls.push({ session, ...options }); return { stepsCompleted: options.steps.length, results: [] }; },
  });
  for (const [tool, args, error] of [
    ['snapshot', { maxNodes: 0 }, /maxNodes/],
    ['snapshot', { maxChars: 1.5 }, /maxChars/],
    ['snapshot', { viewportOnly: 'true' }, /viewportOnly/],
    ['click', { target: 'button', snapshot: 'partial' }, /snapshot/],
    ['open', { url: 'about:blank', blockMedia: 1 }, /blockMedia/],
    ['resize', { width: 0, height: 844 }, /width/],
    ['resize', { width: 390 }, /height/],
    ['emulate_media', { colorScheme: 'sepia' }, /colorScheme/],
    ['batch', { steps: Array.from({ length: 65 }, () => ({ action: 'wait', target: 0 })) }, /steps/],
    ['batch', { steps: [{ action: 'eval', expression: '1' }] }, /steps/],
    ['batch', { steps: [{ action: 'open', url: 'about:blank', session: 'other' }] }, /steps/],
    ['batch', { steps: [{ action: 'click' }] }, /steps/],
    ['batch', { steps: [{ action: 'open', url: 'file:///not-allowed' }] }, /URL scheme not allowed/],
  ]) await rejectsTool(rpc, tool, args, error);
  assert.deepEqual(calls, []);

  await rpc.call('browser_open', { url: 'about:blank', blockMedia: true, maxTabs: 2 });
  await rpc.call('browser_click', { target: 'button', snapshot: 'diff', interactive: true });
  const snapshot = await rpc.call('browser_snapshot', { selector: 'main', viewportOnly: true, maxNodes: 2, maxChars: 50 });
  assert.equal(snapshot.content[0].text, 'scoped');
  const batch = await rpc.call('browser_batch', { session: 'fixture', steps: [], snapshot: 'full', stopOnError: false });
  assert.deepEqual(JSON.parse(batch.content[0].text), { stepsCompleted: 0, results: [] });
  assert.equal(calls[0].blockMedia, true);
  assert.equal(calls[0].maxTabs, 2);
  assert.equal(calls[1].snapshot, 'diff');
  assert.equal(calls[2].selector, 'main');
  assert.deepEqual(calls[3], { session: 'fixture', timeout: undefined, steps: [], snapshot: 'full', stopOnError: false });
});

test('validates all MCP URLs and string lengths before dispatch', { timeout: 5_000 }, async (t) => {
  const calls = [];
  const record = options => { calls.push(options); };
  const { rpc } = mockServer(t, { open: record, newTab: record });
  for (const url of ['http://example.org', 'https://example.org', 'about:blank']) {
    assert.equal((await rpc.call('browser_open', { url })).isError, undefined);
  }
  assert.equal((await rpc.call('browser_new_tab')).isError, undefined);
  for (const url of ['file:///fixture', 'javascript:void(0)', 'data:,fixture', 'chrome://version', 'about:config']) {
    await rejectsTool(rpc, 'new_tab', { url }, /URL scheme not allowed/);
  }
  await rejectsTool(rpc, 'open', { url: 'about:blank', cdpUrl: 'file:///fixture' }, /URL scheme not allowed for cdpUrl/);
  await rejectsTool(rpc, 'open', { url: 'not a URL' }, /Invalid URL/);
  await rejectsTool(rpc, 'open', { url: 'https://example.org/' + 'a'.repeat(8192) }, /Invalid tool argument: url/);
  await rejectsTool(rpc, 'wait', { target: 'a'.repeat(8193) }, /Invalid tool argument: target/);
  await rejectsTool(rpc, 'eval', { expression: 'a'.repeat(65_537) }, /Invalid tool argument: expression/);
  await rejectsTool(rpc, 'tabs', { session: 'a'.repeat(257) }, /Invalid tool argument: session/);
  assert.equal(calls.length, 4);
});

test('accepts WebSocket CDP endpoints without allowing WebSocket navigation', { timeout: 5_000 }, async (t) => {
  const endpoints = [];
  const { rpc } = mockServer(t, { open: ({ cdpUrl }) => { endpoints.push(cdpUrl); } });
  const urls = ['ws://127.0.0.1:9222/devtools/browser/fixture', 'wss://example.org/devtools/browser/fixture'];
  for (const cdpUrl of urls) {
    assert.equal((await rpc.call('browser_open', { url: 'about:blank', cdpUrl })).isError, undefined);
    await rejectsTool(rpc, 'open', { url: cdpUrl }, /URL scheme not allowed for url/);
  }
  await rejectsTool(rpc, 'open', { url: 'about:blank', cdpUrl: 'about:blank' }, /URL scheme not allowed for cdpUrl/);
  assert.deepEqual(endpoints, urls);
});

test('allows extra MCP URL schemes only with an explicit server environment opt-in', { timeout: 5_000 }, async (t) => {
  const key = 'BLOODWRIGHT_MCP_ALLOW_UNSAFE_URLS';
  const original = process.env[key];
  try {
    process.env[key] = '1';
    const { rpc } = mockServer(t, { newTab: ({ url }) => ({ url }) });
    assert.deepEqual(JSON.parse((await rpc.call('browser_new_tab', { url: 'file:///fixture' })).content[0].text),
      { url: 'file:///fixture' });
  } finally {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  }
});

test('contains MCP screenshot paths inside the configured directory', { timeout: 5_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bw-mcp-paths-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'output');
  await mkdir(root);
  const key = 'BLOODWRIGHT_MCP_OUTPUT_DIR';
  const original = process.env[key];
  let rpc;
  try {
    process.env[key] = root;
    ({ rpc } = mockServer(t, { screenshot: ({ path }) => ({ path }) }));
  } finally {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  }
  const canonical = await realpath(root);
  const save = async (path, expected) => {
    assert.deepEqual(await rpc.call('browser_screenshot', { path: resolve(root, path) }),
      { content: [{ type: 'text', text: 'Saved screenshot to ' + expected }] });
  };
  await save('new/nested/screenshot.png', join(canonical, 'new', 'nested', 'screenshot.png'));
  assert.deepEqual(await rpc.call('browser_screenshot', { path: 'fixture.png' }),
    { content: [{ type: 'text', text: 'Saved screenshot to ' + join(canonical, 'fixture.png') }] });
  for (const path of ['', '../outside.png', join(dir, 'outside.png'), root]) {
    await rejectsTool(rpc, 'screenshot', { path }, /inside the MCP output directory/);
  }
  if (process.platform !== 'win32') {
    const outside = join(dir, 'outside.png');
    await writeFile(outside, '');
    await symlink(dir, join(root, 'outside'));
    await symlink(outside, join(root, 'leaf.png'));
    await link(outside, join(root, 'hard-link.png'));
    await mkdir(join(root, 'inside'));
    await symlink(join(root, 'inside'), join(root, 'alias'));
    for (const path of ['outside/missing/shot.png', 'leaf.png', 'hard-link.png']) {
      await rejectsTool(rpc, 'screenshot', { path }, /inside the MCP output directory/);
    }
    await save('alias/screenshot.png', join(canonical, 'inside', 'screenshot.png'));
  }
});

test('queues a screenshot with an output path before a later tab switch in the batch', { timeout: 5_000 }, async (t) => {
  let activeTab = 0;
  let capturedTab;
  const { input, rpc } = mockServer(t, {
    screenshot({ path }) { capturedTab = activeTab; return { path }; },
    switchTab({ index }) { activeTab = index; },
  });
  const call = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  input.write(JSON.stringify([
    call('shot', 'browser_screenshot', { path: 'fixture.png' }),
    call('switch', 'browser_switch_tab', { index: 1 }),
  ]) + '\n');
  const responses = await rpc.read();
  assert.deepEqual(responses.map(({ id }) => id), ['shot', 'switch']);
  assert.equal(responses.some(({ result }) => result?.isError), false);
  assert.equal(capturedTab, 0);
  assert.equal(activeTab, 1);
});

test('limits JSON-RPC lines by bytes and recovers after discarding oversized input', { timeout: 5_000 }, async (t) => {
  const { input, rpc } = mockServer(t);
  const ping = JSON.stringify({ jsonrpc: '2.0', id: 'limit', method: 'ping' });
  const limit = 1_048_576;
  input.write(ping.padEnd(limit) + '\r');
  assert.equal((await rpc.read()).id, 'limit');
  input.write('\n');
  input.write(Buffer.from('é'.repeat(limit / 2)));
  input.write('é');
  assert.deepEqual(await rpc.read(), { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'JSON-RPC line exceeds 1 MiB' } });
  input.write('ignored until newline\r');
  input.write('\n');
  const unicode = Buffer.from(ping.replace('limit', 'é') + '\n');
  const splitAt = unicode.indexOf(0xc3) + 1;
  input.write(unicode.subarray(0, splitAt));
  input.write(unicode.subarray(splitAt));
  assert.equal((await rpc.read()).id, 'é');
  input.end(ping);
  assert.equal((await rpc.read()).id, 'limit');
});

test('rejects excess JSON-RPC batch items without dispatching them', { timeout: 5_000 }, async (t) => {
  let calls = 0;
  const { input, rpc } = mockServer(t, { tabs() { calls++; } });
  const send = batch => input.write(JSON.stringify(batch) + '\n');
  const request = { jsonrpc: '2.0', id: 0, method: 'tools/call', params: { name: 'browser_tabs' } };
  const ping = { jsonrpc: '2.0', id: 'ping', method: 'ping' };
  send([]);
  assert.equal((await rpc.read()).error.code, -32600);
  send([request, ...Array(32).fill(ping)]);
  assert.match((await rpc.read()).error.message, /Batch exceeds 32/);
  assert.equal(calls, 0);
  send([request, ...Array(31).fill(ping)]);
  assert.equal((await rpc.read()).length, 32);
  assert.equal(calls, 1);
});

test('caps in-flight JSON-RPC requests across standalone lines and batches', { timeout: 5_000 }, async (t) => {
  const { promise: hold, resolve: release } = Promise.withResolvers();
  let calls = 0;
  const { input, rpc } = mockServer(t, { async tabs() { calls++; await hold; } });
  const request = { jsonrpc: '2.0', method: 'tools/call', params: { name: 'browser_tabs' } };
  const batch = Array.from({ length: 17 }, (_, id) => ({ ...request, id }));
  input.write(JSON.stringify(batch) + '\n');
  const overloaded = await rpc.request('tools/call', request.params);
  assert.deepEqual(overloaded.error, { code: -32000, message: 'Too many concurrent requests' });
  assert.equal(calls, 16);
  release();
  const responses = await rpc.read();
  assert.equal(responses.length, 17);
  assert.equal(responses.filter(response => response.result).length, 16);
  assert.deepEqual(responses[16], { ...overloaded, id: 16 });
  assert.equal((await rpc.call('browser_tabs')).isError, undefined);
  assert.equal(calls, 17);
});

test('MCP attaches via HTTP CDP discovery without closing the external browser', {
  skip: !executablePath && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests',
  timeout: 30_000,
}, async (t) => {
  const external = await launchBrowser({ executablePath, timeout: 10_000 });
  t.after(() => external.close());
  const cdpUrl = 'http://' + new URL(external.endpoint).host;
  const dir = await mkdtemp(join(tmpdir(), 'bw-mcp-remote-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixture = createServer((_, response) => response
    .writeHead(200, { 'Content-Type': 'text/html' })
    .end('<!doctype html><title>Remote MCP</title><h1>External browser</h1>'));
  t.after(() => fixture.close());
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));

  const child = spawn(process.execPath, [cliPath, 'mcp', '--timeout', '10000'], {
    env: { ...process.env, BLOODWRIGHT_DAEMON_DIR: join(dir, 'daemon'), BLOODWRIGHT_DRIVER: 'direct',
      BLOODWRIGHT_BROWSER_PATH: join(dir, 'no-local-browser') },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = once(child, 'close');
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  try {
    const rpc = client(child.stdin, child.stdout);
    await rpc.request('initialize', { protocolVersion: '2024-11-05' });
    rpc.notify('notifications/initialized');
    const opened = await rpc.call('browser_open', { url: 'http://127.0.0.1:' + fixture.address().port, cdpUrl });
    assert.equal(opened.isError, undefined, opened.content[0].text);
    assert.equal(JSON.parse(opened.content[0].text).title, 'Remote MCP');
    const snapshot = await rpc.call('browser_snapshot');
    assert.equal(snapshot.isError, undefined, snapshot.content[0].text);
    assert.match(snapshot.content[0].text, /heading "External browser"/);
    const closed = await rpc.call('browser_close');
    assert.equal(JSON.parse(closed.content[0].text).closed, true);
    assert.equal((await rpc.call('browser_snapshot')).isError, true);
    child.stdin.end();
    assert.deepEqual(await exited, [0, null], stderr);

    const browser = await connectDirect(cdpUrl, { timeout: 5_000 });
    try {
      assert.ok((await browser.send('Browser.getVersion')).product);
    } finally {
      await browser.close();
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await exited;
    }
  }
});

test('runs real Chrome MCP tools over CLI stdio and exits cleanly', {
  skip: !executablePath && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests',
  timeout: 30_000,
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bw-mcp-'));
  const daemonDir = join(dir, 'daemon');
  const fixture = createServer((_, response) => response
    .writeHead(200, { 'Content-Type': 'text/html' })
    .end(`<!doctype html><title>MCP fixture</title>
      <button onclick="document.querySelector('output').textContent = 'Updated'">Update</button>
      <output>Waiting</output>
      <label>Name <input></label>`));
  let child;
  let exited;
  try {
    await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
    child = spawn(process.execPath, [cliPath, 'mcp', '--engine', 'chromium', '--session', 'fixture', '--timeout', '10000'], {
      env: { ...process.env, BLOODWRIGHT_DAEMON_DIR: daemonDir, BLOODWRIGHT_BROWSER_PATH: executablePath },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    exited = once(child, 'close');
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    const rpc = client(child.stdin, child.stdout);
    await rpc.request('initialize', { protocolVersion: '2024-11-05' });
    rpc.notify('notifications/initialized');
    const opened = await rpc.call('browser_open', { url: 'http://127.0.0.1:' + fixture.address().port });
    const { title, session } = JSON.parse(opened.content[0].text);
    assert.equal(title, 'MCP fixture');
    assert.equal(session, 'fixture');

    const snapshot = await rpc.call('browser_snapshot');
    const button = snapshot.content[0].text.match(/button "Update" \[ref=(e\d+)\]/)[1];
    const input = snapshot.content[0].text.match(/textbox "Name" \[ref=(e\d+)\]/)[1];
    assert.equal((await rpc.call('browser_click', { target: '@' + button })).isError, undefined);
    assert.equal((await rpc.call('browser_fill', { target: '@' + input, value: 'Jo' })).isError, undefined);
    const diff = await rpc.call('browser_snapshot', { diff: true });
    assert.match(diff.content[0].text, /\+ .*Updated/);
    assert.match(diff.content[0].text, /\+ .*value="Jo"/);
    assert.equal((await rpc.call('browser_snapshot', { diff: true })).content[0].text, '(no changes)');
    const fused = await rpc.call('browser_batch', {
      steps: [{ action: 'fill', target: 'input', value: 'Batch' }], snapshot: 'diff',
    });
    assert.match(JSON.parse(fused.content[0].text).snapshot.text, /\+ .*value="Batch"/);

    for (const colorScheme of ['light', 'dark']) {
      await rpc.call('browser_resize', { width: 390, height: 844 });
      await rpc.call('browser_emulate_media', { colorScheme });
      const emulated = await rpc.call('browser_eval', {
        expression: `innerWidth + "," + matchMedia("(prefers-color-scheme: ${colorScheme})").matches`,
      });
      assert.equal(JSON.parse(emulated.content[0].text).value, '390,true');
    }

    const screenshot = await rpc.call('browser_screenshot');
    assert.equal(screenshot.content[0].type, 'image');
    assert.equal(screenshot.content[0].mimeType, 'image/png');
    assert.deepEqual(Buffer.from(screenshot.content[0].data, 'base64').subarray(0, 8),
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

    rpc.send({ id: 'wait', method: 'tools/call', params: { name: 'browser_wait', arguments: { target: 60_000 } } });
    assert.deepEqual((await rpc.request('ping')).result, {});
    rpc.send({ id: 'close', method: 'tools/call', params: { name: 'browser_close' } });
    const responses = new Map();
    for (let i = 0; i < 2; i++) {
      const { id, result } = await rpc.read();
      responses.set(id, result);
    }
    assert.equal(responses.get('wait').isError, true);
    assert.equal(JSON.parse(responses.get('close').content[0].text).closed, true);
    child.stdin.end();
    assert.deepEqual(await exited, [0, null], stderr);
    assert.equal(stderr, '');
    await assert.rejects(stat(daemonDir), { code: 'ENOENT' });
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
      await exited;
    }
    fixture.close();
    await rm(dir, { recursive: true, force: true });
  }
});
