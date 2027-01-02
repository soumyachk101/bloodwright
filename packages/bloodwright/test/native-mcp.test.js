import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { pauseStorage } from './fixtures/pause-storage.js';

const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const native = process.env.BLOODWRIGHT_TEST_NATIVE_CLI;
const browser = process.env.BLOODWRIGHT_TEST_CHROME;
const skip = !(native && browser) && 'set BLOODWRIGHT_TEST_NATIVE_CLI and BLOODWRIGHT_TEST_CHROME';

const page = `<!doctype html><title>Form</title><h1>Sign "up" é</h1>
<form><label>Name <input id=name></label><input type=date id=day><textarea aria-label=Notes></textarea>
<label><input type=checkbox checked> Terms</label><select aria-label=Plan><option>Free<option selected>Pro</select>
<button type=button onclick="out.textContent += '[' + document.getElementById('name').value + ']'">Save</button><button disabled>Off</button></form>
<p id=out></p><ul><li><a href="/next">Next</a></li><li>Two <b>bold</b> words</li></ul>
<div style="position:relative"><button id=under>Under</button><div id=cookie-banner class=modal-overlay style="position:absolute;inset:0"></div></div>`;

function connect(t, command, args, env = {}) {
  const child = spawn(command, args, {
    env: { ...process.env, BLOODWRIGHT_BROWSER_PATH: browser, ...env }, stdio: ['pipe', 'pipe', 'inherit'],
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  t.after(async () => {
    if (child.exitCode === null) {
      child.stdin.end();
      await once(child, 'exit');
    }
  });
  let id = 0;
  const send = async line => {
    child.stdin.write(line + '\n');
    const { value, done } = await lines.next();
    assert.equal(done, false, 'MCP stream ended before a response');
    return JSON.parse(value);
  };
  const request = (method, params) => send(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }));
  const call = async (name, args = {}) => (await request('tools/call', { name, arguments: args })).result;
  return { child, send, request, call };
}

async function serve(t) {
  const server = createServer((request, response) => {
    // Never answered, so a navigation or a load event waiting on it times out.
    if (request.url === '/hang') return;
    if (request.url === '/slow') return response.end('<title>Slow</title><img src="/hang">');
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end(request.url === '/' ? page : '<title>Next</title><button onclick="alert(1); this.textContent=\'seen\'">Ask</button>');
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return `http://127.0.0.1:${server.address().port}/`;
}

test('native MCP server answers like mcp.js', { skip }, async t => {
  const url = await serve(t);
  const node = connect(t, process.execPath, [cli, 'mcp', '--no-native', '--engine', 'chromium']);
  const server = connect(t, resolve(native), ['mcp', '--native']);
  for (const client of [node, server]) await client.request('initialize', { protocolVersion: '2025-11-25' });
  // Script stack positions depend on the sender's source layout.
  const answer = async (client, name, args) => {
    const result = await client.call(name, args);
    result.content[0].text = result.content[0].text.replace(/\n\s+at [^\n]+/g, '');
    return result;
  };
  const same = async (name, args) => {
    const expected = await answer(node, name, args);
    const actual = await answer(server, name, args);
    const json = result => {
      const text = result.content[0].text;
      if (!text.startsWith('{')) return result;
      const parsed = JSON.parse(text, (_, value) => typeof value === 'string' ? value.replace(/\n\s+at [^\n]+/g, '') : value);
      return { ...result, content: [{ ...result.content[0], text: parsed }] };
    };
    assert.deepEqual(json(actual), json(expected), `${name} ${JSON.stringify(args)}`);
    return expected.content[0].text;
  };

  await same('browser_snapshot');
  await same('browser_open', { url, engine: 'chromium', timeout: 10_000 });
  const snapshot = await same('browser_snapshot');
  const ref = label => `@${snapshot.match(new RegExp(`"${label}" \\[ref=(e\\d+)\\]`))[1]}`;
  await same('browser_snapshot', { interactive: true });
  await same('browser_snapshot');
  await same('browser_fill', { target: ref('Name'), value: 'Zoë "q" \\ $x' });
  await same('browser_eval', {
    expression: 'window.keys = [], ["keydown", "keypress", "keyup"].forEach(type => addEventListener(type, '
      + 'event => keys.push([type, event.key, event.code, event.keyCode]), true)), 1',
  });
  await same('browser_type', { target: '#name', text: 'aZ 09!)$;:=+,<-_.>/?`~[{\\|]}\'"é\n\t' });
  await same('browser_eval', { expression: 'keys' });
  await same('browser_fill', { target: '#day', value: '2026-01-02' });
  await same('browser_fill', { target: '#day', value: 'soon' });
  await same('browser_fill', { target: 'textarea', value: 'a\nb' });
  await same('browser_press', { target: '#name', key: 'End' });
  await same('browser_press', { key: 'Bogus+X' });
  await same('browser_hover', { target: '#name' });
  await same('browser_select', { target: 'select', value: 'Pro' });
  await same('browser_select', { target: 'select', value: 'missing' });
  await same('browser_wait', { target: 0 });
  const waited = await server.call('browser_wait', { target: 0 });
  assert.deepEqual(waited.content, [{ type: 'text', text: 'OK' }]);
  assert.equal(waited.structuredContent.outcome.status, 'succeeded');
  await same('browser_click', { target: ref('Save'), snapshot: 'diff' });
  await same('browser_snapshot', { diff: true });
  await same('browser_text', { target: '#out' });
  assert.equal(JSON.parse(await same('browser_click', { target: '#under' })).error,
    'Cannot click target: obscured by div#cookie-banner.modal-overlay');
  await same('browser_click', { target: '#under', force: true });
  await same('browser_batch', { steps: [{ action: 'click', target: 'button:disabled', force: true }] });
  await same('browser_click', { target: '@e999' });
  await same('browser_click', { target: 'button' });
  for (const expression of [
    '() => 10n', '() => -0', '() => NaN', '() => -Infinity', 'async () => 11n', '() => ({ big: 12n, not: NaN })',
    '() => [1, "two", null]', '() => "text"', '() => null', '() => {}', '() => () => 1',
    'document.title', '({ b: 1.5, a: [null, "é\\n", 1e21] })', 'undefined', 'null', '() => 7', '10n', '-0',
    'function () { return 1; }', ' function named() { return 2; };\n', 'async function () { return 3; }',
    'function f() { return 4; } f() + 1', 'function g() {} 6', 'functional => 8', 'var functions = 9; functions',
  ]) await same('browser_eval', { expression });
  await same('browser_batch', {
    steps: [{ action: 'fill', target: '#name', value: 'Ada' }, { action: 'click', target: ref('Save') }],
    snapshot: 'diff',
  });
  await same('browser_snapshot');
  await same('browser_batch', {
    steps: [{ action: 'click', target: '#name', snapshot: 'full', interactive: true }], snapshot: 'diff',
  });
  await same('browser_snapshot', { interactive: true });
  await same('browser_batch', {
    steps: [{ action: 'click', target: '#name', snapshot: 'full' }], snapshot: 'diff', interactive: true,
  });
  await same('browser_batch', { steps: [{ action: 'click', target: '@e999' }] });
  await same('browser_batch', { steps: [{ action: 'click', target: '@e999' }, { action: 'fill', target: '#name' }] });
  await same('browser_batch', { steps: [{ action: 'open', url: 'file:///etc/passwd' }] });
  await same('browser_click', { target: ref('Next'), snapshot: 'full' });
  await same('browser_open', { url: `${url}next` });
  await same('browser_back');
  await same('browser_forward');
  await same('browser_reload');
  await same('browser_click', { target: 'button', snapshot: 'full' });
  for (const engine of ['auto', 'chromium']) {
    await same('browser_eval', { expression: 'localStorage.setItem("kept", "yes")' });
    await same('browser_open', { url, engine });
    await same('browser_eval', { expression: 'localStorage.getItem("kept")' });
    await same('browser_eval', { expression: 'localStorage.setItem("kept", "yes")' });
    await same('browser_open', { url, engine });
    await same('browser_eval', { expression: 'localStorage.getItem("kept")' });
  }
  await same('browser_eval', { expression: 'localStorage.setItem("kept", "yes")' });
  await same('browser_batch', {
    steps: [{ action: 'open', url, engine: 'auto' }, { action: 'click', target: '#name' }], snapshot: 'diff',
  });
  await same('browser_eval', { expression: 'localStorage.getItem("kept")' });
  await same('browser_open', { url: 'file:///etc/passwd' });
  await same('browser_open', {});
  await same('browser_open', { url, extra: true });
  await same('browser_close');
  await same('browser_close');
  await same('browser_batch', { steps: [{ action: 'open', url, engine: 'chromium', snapshot: 'full' }], snapshot: 'diff' });
});

test('native MCP server speaks JSON-RPC and exits with its input', { skip }, async t => {
  const server = connect(t, resolve(native), ['mcp', '--native']);
  assert.equal((await server.send('{')).error.code, -32700);
  assert.equal((await server.send('{"jsonrpc":"2.0","id":1}')).error.code, -32600);
  assert.equal((await server.request('nope')).error.code, -32601);
  server.child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  assert.deepEqual((await server.request('ping')).result, {});
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual((await server.request('initialize', { protocolVersion: '2025-11-25' })).result.serverInfo,
    { name: 'bloodwright-native', version: manifest.version });
  const batch = await server.send('[{"jsonrpc":"2.0","id":7,"method":"ping"},{"jsonrpc":"2.0","method":"x"}]');
  assert.deepEqual(batch, [{ jsonrpc: '2.0', id: 7, result: {} }]);
  assert.equal((await server.send('x'.repeat(1_100_000))).error.message, 'JSON-RPC line exceeds 1 MiB');
  assert.deepEqual((await server.request('ping')).result, {});
  const { tools } = (await server.request('tools/list')).result;
  assert.deepEqual(tools.map(tool => tool.name),
    ['open', 'snapshot', 'click', 'fill', 'type', 'press', 'hover', 'select', 'back', 'forward', 'reload', 'wait',
      'text', 'eval', 'console', 'network', 'batch', 'close', 'run_trace_start', 'run_trace_stop'].map(name => `browser_${name}`));
  const properties = name => tools.find(tool => tool.name === `browser_${name}`).inputSchema.properties;
  assert.equal(properties('open').profile.type, 'string');
  assert.equal(properties('open').capture.type, 'boolean');
  assert.equal(properties('click').force.type, 'boolean');
  assert.equal(properties('batch').steps.items.properties.force.type, 'boolean');
  assert.equal(properties('console').clear.type, 'boolean');
  assert.equal(properties('network').clear.type, 'boolean');
  assert.deepEqual(properties('run_trace_start').path, { type: 'string', minLength: 1 });
  assert.deepEqual(properties('run_trace_start').redact, { type: 'boolean', default: true });
  assert.deepEqual(properties('run_trace_start').includeInputValues, { type: 'boolean', default: false });
  assert.deepEqual(properties('run_trace_stop').session, { type: 'string' });
  assert.equal((await server.call('browser_open', { url: 'about:blank' })).isError, undefined);
  server.child.stdin.end();
  assert.equal((await once(server.child, 'exit'))[0], 0);
});

test('native MCP traces batched typing and stops the trace on close', { skip, timeout: 30_000 }, async t => {
  const url = await serve(t);
  const root = await mkdtemp(join(await realpath(tmpdir()), 'bloodwright-native-trace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const server = connect(t, resolve(native), ['mcp', '--native'], { BLOODWRIGHT_MCP_OUTPUT_DIR: root });
  const call = async (action, args) => {
    const result = await server.call('browser_' + action, args);
    assert.equal(result.isError, undefined, result.content[0].text);
    return result.content[0].text;
  };
  for (const path of ['../escape.json', join(root, '..', 'escape.json')]) {
    const invalid = await server.call('browser_run_trace_start', { path });
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0].text, /inside the MCP output directory/);
  }
  const path = join(root, 'nested', 'typed.json');
  assert.deepEqual(JSON.parse(await call('run_trace_start', { path: 'nested/typed.json' })), { session: 'default', path });
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  await call('open', { url, capture: true });
  const privateText = 'private typed text é';
  await call('type', { target: '#name', text: privateText, snapshot: 'full' });
  await call('type', { target: '#name', text: '' });
  assert.deepEqual(JSON.parse(await call('eval', { expression: 'document.querySelector("#name").value' })), { value: privateText });
  await call('snapshot');
  await call('batch', { steps: [
    { action: 'fill', target: '#name', value: 'private batch value' },
    { action: 'type', target: '#name', text: 'private batch keys' },
  ] });
  await call('console');
  await call('network');
  const stopped = JSON.parse(await call('run_trace_stop'));
  const raw = await readFile(path, 'utf8');
  assert.doesNotMatch(raw, /private typed text|private batch value|private batch keys|document.querySelector/);
  const trace = JSON.parse(raw);
  assert.deepEqual(stopped, { session: 'default', path, events: 8, summary: trace.summary });
  assert.deepEqual(trace.summary, { totalEvents: 8, actions: 4, succeeded: 8, failed: 0, uncertain: 0 });
  assert.deepEqual(trace.events.map(event => event.action), ['open', 'type', 'type', 'eval', 'snapshot', 'batch', 'console', 'network']);
  assert.equal(trace.events[0].changes.titleAfter, 'Form');
  assert.equal(trace.events[1].input.text, '[REDACTED]');
  assert.match(trace.events[1].saw.text, /\[REDACTED\]/);
  assert.equal(trace.events[3].saw.value, '[REDACTED]');
  assert.equal(trace.events[4].saw.title, 'Form');
  assert.match(trace.events[4].saw.text, /\[REDACTED\]/);
  assert.equal(trace.events[4].changes.snapshotChanged, false);
  assert.deepEqual(trace.events[5].changes.steps.map(step => [step.stepIndex, step.action]), [[0, 'fill'], [1, 'type']]);
  assert.ok(Date.parse(trace.stoppedAt) >= Date.parse(trace.startedAt));
  const closed = JSON.parse(await call('run_trace_start', { path: 'closed.json', redact: false, includeInputValues: true }));
  await call('close');
  const final = JSON.parse(await readFile(closed.path, 'utf8'));
  assert.equal(final.events[0].action, 'close');
  assert.ok(final.stoppedAt);
  const missing = await server.call('browser_run_trace_stop');
  assert.equal(missing.isError, true);
  assert.equal(missing.content[0].text, 'No active run trace: default');
});

test('native MCP stitches cross-site iframes and routes their refs to the right sessions', { skip, timeout: 30_000 }, async t => {
  async function serveHtml(html) {
    const http = createServer((_, response) => response.writeHead(200, { 'content-type': 'text/html' }).end(html));
    await once(http.listen(0, '127.0.0.1'), 'listening');
    t.after(() => {
      http.close();
      http.closeAllConnections();
    });
    return `http://127.0.0.1:${http.address().port}/`;
  }

  const nested = await serveHtml('<button onclick="this.textContent = &quot;Nested clicked&quot;">Nested action</button>');
  const child = await serveHtml(`<label>SSO code <input></label>
    <button onclick="this.textContent = document.querySelector('input').value">Confirm code</button><br>
    <iframe title="Nested frame" src="${nested}"></iframe>`);
  const url = await serveHtml(`<h1>Outer page</h1>
    <iframe title="Sign-in frame" style="margin:45px 0 0 140px;width:550px;height:290px"
      src="${child.replace('127.0.0.1', 'localhost')}"></iframe>`);
  const server = connect(t, resolve(native), ['mcp', '--native']);
  const call = async (name, args) => {
    const result = await server.call(`browser_${name}`, args);
    assert.equal(result.isError, undefined, result.content[0].text);
    return result.content[0].text;
  };
  await call('open', { url });
  const snapshot = await call('snapshot');
  const lines = snapshot.split('\n');
  const line = label => {
    const found = lines.find(text => text.includes(label));
    assert.ok(found, snapshot);
    return found;
  };
  const indent = text => text.length - text.trimStart().length;
  const ref = (label, parent) => {
    const found = line(label);
    assert.ok(indent(found) > indent(parent), snapshot);
    return '@' + found.match(/\[ref=(e\d+)\]/)[1];
  };
  const frame = line('Iframe "Sign-in frame"');
  const nestedFrame = line('Iframe "Nested frame"');
  assert.ok(indent(nestedFrame) > indent(frame), snapshot);
  const input = ref('textbox "SSO code"', frame);
  const confirm = ref('button "Confirm code"', frame);
  const nestedAction = ref('button "Nested action"', nestedFrame);
  await call('fill', { target: input, value: 'accepted' });
  assert.equal(JSON.parse(await call('batch', { steps: [
    { action: 'type', target: input, text: '!' },
    { action: 'click', target: nestedAction },
  ] })).stepsCompleted, 2);
  await call('click', { target: confirm });
  assert.equal(await call('text', { target: confirm }), 'accepted!');
  assert.equal(await call('text', { target: nestedAction }), 'Nested clicked');
  await call('eval', { expression: 'document.querySelector("iframe").remove()' });
  assert.doesNotMatch(await call('snapshot'), /SSO code|Nested clicked/);
  const stale = await server.call('browser_click', { target: confirm });
  assert.equal(stale.isError, true);
  assert.match(stale.content[0].text, /Unknown ref/);
});

test('native MCP keeps cookies and local storage in its persistent profile', { skip }, async t => {
  const url = await serve(t);
  const root = await mkdtemp(join(tmpdir(), 'bloodwright-native-profile-'));
  const profile = join(root, 'nested', 'profile');
  const server = connect(t, resolve(native), ['mcp', '--native', '--profile', profile]);
  t.after(() => rm(root, { recursive: true, force: true }));
  const call = async (name, args) => {
    const result = await server.call(`browser_${name}`, args);
    assert.equal(result.isError, undefined, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  await call('open', { url });
  assert.equal((await stat(profile)).mode & 0o777, 0o700);
  await call('eval', { expression: 'localStorage.setItem("kept", "yes"); document.cookie = "kept=yes; Max-Age=3600"' });
  const changed = await server.call('browser_open', { url, profile: join(root, 'another') });
  assert.equal(changed.isError, true);
  assert.equal(JSON.parse(changed.content[0].text).error, 'Cannot change profile on an open session; close it first');
  await pauseStorage(await realpath(profile));
  await call('close');
  assert.equal((await stat(profile)).isDirectory(), true);
  await call('open', { url, profile });
  assert.deepEqual(await call('eval', { expression: '[localStorage.getItem("kept"), document.cookie]' }), { value: ['yes', 'kept=yes'] });
  await call('close');
});

test('native MCP enables capture before navigation and reports and clears bounded diagnostics', { skip }, async t => {
  const url = await serve(t);
  const server = connect(t, resolve(native), ['mcp', '--native']);
  const call = async (name, args) => {
    const result = await server.call(`browser_${name}`, args);
    assert.equal(result.isError, undefined, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  const noSession = await server.call('browser_console');
  assert.equal(noSession.isError, true);
  assert.equal(noSession.content[0].text, 'No open session: default');
  await call('open', { url, capture: true });
  const invalid = await server.call('browser_network', { clear: 'yes' });
  assert.equal(invalid.isError, true);
  assert.equal(invalid.content[0].text, 'Invalid tool argument: clear');
  await call('eval', {
    expression: 'async () => { await fetch("/next"); await fetch("http://127.0.0.1:1/").catch(() => {}); }',
  });
  const traffic = await call('network', { clear: true });
  assert.equal(traffic.session, 'default');
  assert.deepEqual(traffic.unsupported, []);
  assert.ok(traffic.requests.some(record => record.url === url && record.method === 'GET' && record.status === 200));
  assert.ok(traffic.requests.some(record => record.url === url + 'next' && record.type === 'Fetch' && record.status === 200));
  assert.ok(traffic.requests.some(record => record.url === 'http://127.0.0.1:1/' && record.failure));
  assert.deepEqual(await call('network'), { session: 'default', requests: [], unsupported: [] });
  await call('eval', { expression: 'setTimeout(() => { throw new Error("capture-marker"); }, 0); 1' });
  await call('eval', { expression: 'async () => { await new Promise(resolve => setTimeout(resolve, 50)); return 1; }' });
  assert.ok((await call('console', { clear: true })).messages.some(message =>
    message.source === 'exception' && message.text.includes('capture-marker')));
  await call('eval', { expression: 'for (let i = 0; i < 1005; i++) console.warn("entry", i)' });
  const console = await call('console', { clear: true });
  assert.equal(console.session, 'default');
  assert.deepEqual(console.unsupported, []);
  assert.equal(console.messages.length, 1000);
  assert.deepEqual(console.messages[0], { level: 'warning', source: 'console', text: 'entry 5', line: 1 });
  assert.equal(console.messages.at(-1).text, 'entry 1004');
  assert.deepEqual(await call('console'), { session: 'default', messages: [], unsupported: [] });
  await call('close');
  await call('open', { url: 'about:blank' });
  assert.deepEqual(await call('network'), { session: 'default', requests: [], unsupported: [] });
  await call('eval', { expression: 'console.log("lazy capture"); 1' });
  assert.equal((await call('console')).messages.at(-1).text, 'lazy capture');
});

test('native navigation gives up at the caller\'s timeout', { skip }, async t => {
  const url = await serve(t);
  const server = connect(t, resolve(native), ['mcp', '--native']);
  await server.call('browser_open', { url });
  for (const path of ['hang', 'slow']) {
    const started = Date.now();
    const result = await server.call('browser_open', { url: url + path, timeout: 500 });
    assert.match(result.content[0].text, /Timeout 500ms exceeded/);
    const { outcome } = JSON.parse(result.content[0].text);
    assert.equal(outcome.status, 'uncertain');
    assert.equal(outcome.retrySafe, false);
    assert.ok(Date.now() - started < 5_000);
  }
  assert.equal((await server.call('browser_open', { url })).isError, undefined);
});

test('native MCP --warm pre-warms standby browser and cleans up on exit', { skip }, async t => {
  const url = await serve(t);
  const warm = connect(t, resolve(native), ['mcp', '--native', '--warm', '--engine', 'chromium']);
  await warm.request('initialize', { protocolVersion: '2025-11-25' });
  warm.child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  // Let the standby browser finish attaching before the first open.
  await new Promise(resolve => setTimeout(resolve, 600));
  const result = await warm.call('browser_open', { url, engine: 'chromium', timeout: 10_000 });
  assert.equal(result.isError, undefined);
  assert.equal(JSON.parse(result.content[0].text).title, 'Form');
  // Closing and exiting without a second open leaves no error.
  assert.equal((await warm.call('browser_close')).isError, undefined);
  warm.child.stdin.end();
  assert.equal((await once(warm.child, 'exit'))[0], 0);

  // Starting with --warm and closing stdin immediately (never calling browser_open) exits cleanly.
  const unused = connect(t, resolve(native), ['mcp', '--native', '--warm', '--engine', 'chromium']);
  await unused.request('initialize', { protocolVersion: '2025-11-25' });
  unused.child.stdin.end();
  assert.equal((await once(unused.child, 'exit'))[0], 0);
});

test('native MCP DOMSnapshot fast path matches mcp.js on plain HTML and falls back cleanly', { skip }, async t => {
  const fixtures = [
    '<!doctype html><title>Plain Table</title><h1>Services</h1><table><thead><tr><th>Name</th><th>Action</th></tr></thead>'
      + '<tbody><tr><th>svc-1</th><td><button id="b1" onclick="document.getElementById(\'st\').textContent=\'ok\'">Edit svc-1</button></td></tr></tbody></table>'
      + '<form><label for="f1">Owner</label><input id="f1" value="ada"><button aria-pressed="false">Pin</button></form><p id="st">idle</p>',
    '<!doctype html><title>Fallback</title><select aria-label="Env"><option>dev</option><option selected>prod</option></select>'
      + '<div id="h"></div><script>h.attachShadow({mode:"open"}).innerHTML="<p>shadow</p>"</script>',
  ];
  let idx = 0;
  const httpServer = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(fixtures[idx]);
  });
  await once(httpServer.listen(0, '127.0.0.1'), 'listening');
  t.after(() => { httpServer.close(); httpServer.closeAllConnections(); });
  const url = `http://127.0.0.1:${httpServer.address().port}/`;

  const node = connect(t, process.execPath, [cli, 'mcp', '--no-native', '--engine', 'chromium']);
  const server = connect(t, resolve(native), ['mcp', '--native', '--warm', '--engine', 'chromium']);
  for (const client of [node, server]) await client.request('initialize', { protocolVersion: '2025-11-25' });

  for (idx = 0; idx < fixtures.length; idx++) {
    await node.call('browser_open', { url });
    await server.call('browser_open', { url });
    const full = await server.call('browser_snapshot');
    assert.deepEqual(full, await node.call('browser_snapshot'));
    assert.deepEqual(
      await server.call('browser_snapshot', { interactive: true }),
      await node.call('browser_snapshot', { interactive: true }),
    );
    if (idx === 0) {
      assert.deepEqual(await server.call('browser_snapshot'), await node.call('browser_snapshot'));
      const btnRef = `@${full.content[0].text.match(/"Edit svc-1" \[ref=(e\d+)\]/)[1]}`;
      assert.deepEqual(
        await server.call('browser_click', { target: btnRef, snapshot: 'diff' }),
        await node.call('browser_click', { target: btnRef, snapshot: 'diff' }),
      );
      assert.deepEqual(
        await server.call('browser_fill', { target: '#f1', value: 'grace', snapshot: 'diff' }),
        await node.call('browser_fill', { target: '#f1', value: 'grace', snapshot: 'diff' }),
      );
    }
  }
});
