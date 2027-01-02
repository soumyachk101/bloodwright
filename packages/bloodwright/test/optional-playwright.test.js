import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import lockfile from '../package-lock.json' with { type: 'json' };

const exec = promisify(execFile);
const packageDir = fileURLToPath(new URL('../', import.meta.url));
const executablePath = process.env.BLOODWRIGHT_TEST_CHROME;
const live = { skip: !executablePath && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 30_000 };
const npmPath = process.env.npm_execpath;
const npm = (cwd, ...args) => npmPath
  ? exec(process.execPath, [npmPath, ...args], { cwd, timeout: 30_000 })
  : exec('npm', args, { cwd, timeout: 30_000 });
const isDependency = entry => entry.resolved && !entry.dev && !entry.peer && !entry.optional;
let root;
let tarball;
let without;

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'bloodwright-install-'));
  const { stdout } = await npm(packageDir, 'pack', '--json', '--ignore-scripts', '--pack-destination', root);
  tarball = join(root, JSON.parse(stdout)[0].filename);
  without = join(root, 'without-playwright');
  await install(without);
});
after(async () => { if (root) await rm(root, { recursive: true, force: true }); });

// The npm cache holds tarballs but no registry metadata, so an offline install needs the locked tree.
async function install(cwd, peers = []) {
  const peerPaths = peers.map(name => 'node_modules/' + name);
  const locked = Object.entries(lockfile.packages)
    .filter(([path, entry]) => isDependency(entry) || peerPaths.includes(path))
    .map(([path, { dev, peer, optional, ...entry }]) => [path, entry]);
  const { version, dependencies, bin } = lockfile.packages[''];
  const manifest = {
    name: 'consumer',
    dependencies: {
      'bloodwright-core': 'file:' + tarball,
      ...Object.fromEntries(peers.map(name => [name, lockfile.packages['node_modules/' + name].version])),
    },
  };
  await mkdir(cwd);
  await writeFile(join(cwd, 'package.json'), JSON.stringify(manifest));
  await writeFile(join(cwd, 'package-lock.json'), JSON.stringify({
    name: manifest.name,
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': manifest,
      'node_modules/bloodwright-core': { version, resolved: 'file:' + tarball, dependencies, bin },
      ...Object.fromEntries(locked),
    },
  }));
  await npm(cwd, 'ci', '--offline', '--ignore-scripts', '--no-audit');
}

function evaluate(cwd, code, env = process.env) {
  return exec(process.execPath, ['--input-type=module', '--eval', code], { cwd, env, timeout: 20_000 });
}

function cliCommand(cwd) {
  return process.platform === 'win32'
    ? [process.execPath, join(cwd, 'node_modules', 'bloodwright-core', 'cli.js')]
    : [join(cwd, 'node_modules', '.bin', 'bloodwright')];
}

function cli(cwd, env, ...args) {
  const [bin, ...prefix] = cliCommand(cwd);
  return exec(bin, [...prefix, ...args], { cwd, env, timeout: 15_000 });
}

async function fixture(t, onImage = () => {}) {
  const server = createServer((request, response) => {
    if (request.url === '/script?icon=logo.svg') {
      return response.writeHead(200, { 'Content-Type': 'text/javascript' }).end('document.title = "Optional peer";');
    }
    if (request.url === '/image') {
      onImage();
      return response.writeHead(200, { 'Content-Type': 'image/svg+xml' })
        .end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
    }
    return response
    .writeHead(200, { 'Content-Type': 'text/html' })
    .end(request.url === '/next' ? '<title>Next</title>' : `<!doctype html><title>Loading</title>
      <script src="/script?icon=logo.svg"></script><img src="/image" alt="">
      <button onclick="document.querySelector('output').textContent = 'Updated'">Update</button>
      <label>Name <input></label><output>Waiting</output>
      <select aria-label="Color">
        <option disabled value="blue">Disabled</option>
        <optgroup disabled label="Unavailable"><option value="blue">Unavailable</option></optgroup>
        <option value="blue">Available</option>
        <option disabled value="red">Disabled red</option>
      </select>
      <a href="/next">Next</a>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return 'http://127.0.0.1:' + server.address().port;
}

test('installs with no Playwright packages and gives adapter install instructions', async () => {
  await evaluate(without, `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    import { CDPClient, connectDirect, launchDirect } from 'bloodwright-core';
    import * as directAlias from 'bloodwright-core/direct';
    import { createMcpServer } from 'bloodwright-core/mcp';
    const require = createRequire(import.meta.url);
    for (const name of ['playwright', 'playwright-core', '@playwright/test']) {
      assert.throws(() => require.resolve(name), { code: 'MODULE_NOT_FOUND' });
    }
    assert.equal(typeof connectDirect, 'function');
    assert.equal(typeof launchDirect, 'function');
    assert.equal(typeof CDPClient, 'function');
    assert.deepEqual({ ...directAlias }, { CDPClient, connectDirect, launchDirect });
    assert.equal(typeof createMcpServer, 'function');
    for (const [entry, command] of [
      ['bloodwright-core/compat', 'npm install playwright'],
      ['bloodwright-core/test', 'npm install -D @playwright/test'],
    ]) {
      await assert.rejects(import(entry), error => error.message.includes(command));
    }
  `);
  assert.match((await cli(without, process.env, '--help')).stdout, /Usage: bloodwright/);
});

test('packed adapters retain all named exports with their Playwright peers installed', async () => {
  const withPeers = join(root, 'with-playwright');
  await install(withPeers, ['playwright', 'playwright-core', '@playwright/test']);
  await evaluate(withPeers, `
    import assert from 'node:assert/strict';
    for (const [entry, peer] of [['bloodwright-core/compat', 'playwright'], ['bloodwright-core/test', '@playwright/test']]) {
      const stock = await import(peer);
      const adapter = await import(entry);
      for (const name of Object.keys(stock)) {
        if (['chromium', 'test', 'default'].includes(name)) continue;
        assert.ok(Object.hasOwn(adapter, name), name);
        assert.equal(adapter[name], stock[name], name);
      }
      assert.equal(adapter.chromium.name(), 'chromium');
      assert.notEqual(adapter.chromium, stock.chromium);
      if (peer === '@playwright/test') {
        assert.equal(adapter.default, adapter.test);
        assert.notEqual(adapter.test, stock.test);
      }
    }
  `);
});

test('packed direct entry runs CDP commands without Playwright', live, async () => {
  await evaluate(without, `
    import assert from 'node:assert/strict';
    import { launchDirect } from 'bloodwright-core';
    const browser = await launchDirect({
      executablePath: process.env.BLOODWRIGHT_TEST_CHROME, engine: 'chromium',
    });
    try {
      assert.match((await browser.send('Browser.getVersion')).product, /Chrome/);
    } finally {
      await browser.close();
    }
  `);
});

test('packed CLI opens, acts on refs and CSS, navigates, and closes without Playwright', live, async (t) => {
  let requestedImages = 0;
  const url = await fixture(t, () => { requestedImages++; });
  const env = { ...process.env, BLOODWRIGHT_DAEMON_DIR: join(root, 'daemon'), BLOODWRIGHT_BROWSER_PATH: executablePath };
  const run = (...args) => cli(without, env, ...args).then(({ stdout }) => stdout.trim());
  t.after(() => run('daemon', 'stop'));
  assert.equal(JSON.parse(await run('open', url, '--engine', 'chromium', '--block-media', '--json')).title, 'Optional peer');
  assert.equal(requestedImages, 0);
  const snapshot = await run('snapshot');
  const [, ref] = snapshot.match(/button "Update" \[ref=(e\d+)\]/);
  await run('eval', `(${() => {
    const overlay = document.createElement('div');
    overlay.id = 'overlay';
    overlay.style.cssText = 'position:fixed;inset:0';
    overlay.onclick = () => { document.querySelector('output').textContent = 'Wrong target'; };
    document.body.append(overlay);
  }})()`);
  await assert.rejects(run('click', '@' + ref), /Cannot click target: obscured by div#overlay/);
  assert.equal(await run('text', 'output'), 'Waiting');
  await run('eval', 'document.querySelector("#overlay").remove()');
  await run('click', '@' + ref);
  await run('fill', 'input', 'Ada');
  await run('type', 'input', '!');
  await run('press', 'input', 'Backspace');
  assert.match(await run('snapshot', '--diff'), /\+ .*value="Ada"/);
  const fused = JSON.parse(await run('batch', JSON.stringify([
    { action: 'fill', target: 'input', value: 'direct' },
    { action: 'press', target: 'input', key: 'End' },
  ]), '--snap-diff', '--json'));
  assert.equal(fused.stepsCompleted, 2);
  assert.equal(fused.snapshot.isDiff, true);
  assert.match(fused.snapshot.text, /\+ .*value="direct"/);
  const scoped = await run('snapshot', '--selector', 'label', '--viewport-only');
  assert.match(scoped, /textbox/);
  assert.doesNotMatch(scoped, /Update/);
  assert.equal(await run('text', 'output'), 'Updated');
  assert.equal(await run('eval', 'confirm("Continue?")', '--timeout', '2000'), 'false');
  const complex = `(${() => {
    const shared = { count: 12345678901234567890n };
    const value = { a: shared, b: shared };
    value.self = value;
    return value;
  }})()`;
  assert.deepEqual(JSON.parse(await run('eval', complex, '--json')), {
    value: { a: { count: '12345678901234567890' }, b: { count: '12345678901234567890' }, self: '[Circular]' },
  });
  await run('select', 'select', 'blue');
  assert.equal(await run('eval', 'document.querySelector("select").selectedOptions[0].textContent'), 'Available');
  await assert.rejects(run('select', 'select', 'red'), /No enabled option with value: red/);
  await assert.rejects(run('text', '['), /not a valid selector/);
  await assert.rejects(run('click', '@e999'), /Unknown ref/);
  assert.equal(JSON.parse(await run('tab', 'new', url + '/next', '--json')).title, 'Next');
  assert.equal(JSON.parse(await run('tab', 'switch', '0', '--json')).title, 'Optional peer');
  await run('open', url + '/next');
  assert.equal(JSON.parse(await run('back', '--json')).title, 'Optional peer');
  assert.equal(JSON.parse(await run('forward', '--json')).title, 'Next');
  assert.equal(JSON.parse(await run('reload', '--json')).title, 'Next');
  assert.equal(JSON.parse(await run('close', '--json')).closed, true);
  assert.equal(JSON.parse(await run('status', '--json')).open, false);
});

test('packed CLI serves MCP tools without Playwright', live, async (t) => {
  const url = await fixture(t);
  const [bin, ...prefix] = cliCommand(without);
  const child = spawn(bin, [...prefix, 'mcp', '--engine', 'chromium', '--timeout', '5000'], {
    cwd: without,
    env: { ...process.env, BLOODWRIGHT_BROWSER_PATH: executablePath },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await exited;
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function rpc(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    const { value, done } = await lines.next();
    assert.equal(done, false, stderr);
    const message = JSON.parse(value);
    assert.equal(message.id, id);
    assert.equal(message.error, undefined);
    return message.result;
  }
  async function call(name, args) {
    const result = await rpc('tools/call', { name: 'browser_' + name, arguments: args });
    assert.equal(result.isError, undefined, JSON.stringify(result));
    return result.content[0].text;
  }

  assert.equal((await rpc('initialize', { protocolVersion: '2024-11-05' })).serverInfo.name, 'bloodwright');
  assert.equal(JSON.parse(await call('open', { url })).title, 'Optional peer');
  const [, ref] = (await call('snapshot')).match(/button "Update" \[ref=(e\d+)\]/);
  await call('click', { target: '@' + ref });
  await call('fill', { target: 'input', value: 'Jo' });
  const diff = await call('snapshot', { diff: true });
  assert.match(diff, /\+ .*Updated/);
  assert.match(diff, /\+ .*value="Jo"/);
  const missing = await rpc('tools/call', {
    name: 'browser_wait', arguments: { target: '.unknown', timeout: 100 },
  });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /Timed out waiting for target/);
  assert.equal(JSON.parse(await call('close')).closed, true);
  child.stdin.end();
  assert.deepEqual(await exited, [0, null], stderr);
});
