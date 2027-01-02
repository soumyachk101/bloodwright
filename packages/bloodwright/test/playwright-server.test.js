import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { chromium as stockChromium } from 'playwright';
import { serverWebSocketTransport, webSocketAccept } from '../cdp-transport.js';
import { chromium } from '../runner.js';
import { onPath } from './fixtures/both-tools.js';

const require = createRequire(import.meta.url);
const chrome = process.env.BLOODWRIGHT_TEST_CHROME;
const live = { skip: !chrome && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 30_000 };

/** A Playwright server that announces the given browser. */
async function playwrightServer(t, browser) {
  const requests = [];
  const server = createServer();
  server.on('upgrade', (request, socket, head) => {
    requests.push(request.headers);
    socket.on('error', () => {});
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '
      + webSocketAccept(request.headers['sec-websocket-key']) + '\r\n\r\n');
    const transport = serverWebSocketTransport(socket, head);
    const send = message => transport.send(JSON.stringify(message));
    const create = (guid, initializer) => send({ guid: '', method: '__create__', params: { type: guid, guid, initializer } });
    transport.listen({
      message(data) {
        const { id } = JSON.parse(data);
        if (browser === 'refused') return send({ id, error: { error: { name: 'Error', message: 'Executable is missing' } } });
        if (browser) create('browser', { name: browser });
        create('playwright', { preLaunchedBrowser: browser && { guid: 'browser' } });
        send({ id, result: { playwright: { guid: 'playwright' } } });
      },
      error() {}, close() {},
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return { endpoint: 'ws://127.0.0.1:' + server.address().port, requests };
}

test('connect() names a browser that it cannot drive', async t => {
  const { endpoint, requests } = await playwrightServer(t, 'firefox');
  await assert.rejects(chromium.connect(endpoint, { launchOptions: { args: ['--\u00e9'] }, headers: { 'x-own': '1' } }), /server that runs firefox/);
  assert.equal(requests[0]['x-playwright-browser'], 'chromium');
  assert.equal(requests[0]['x-playwright-launch-options'], '{"args":["--\\u00e9"]}');
  assert.equal(requests[0]['x-own'], '1');
});

test('connect() passes on what a Playwright server reports', async t => {
  await assert.rejects(chromium.connect((await playwrightServer(t)).endpoint), /Malformed endpoint/);
  await assert.rejects(chromium.connect((await playwrightServer(t, 'refused')).endpoint), /Executable is missing/);
});

test('connect() validates exposeNetwork before using it as a WebSocket header', async () => {
  for (const exposeNetwork of [42, 'localhost\r\nInjected: header']) {
    await assert.rejects(chromium.connect('ws://127.0.0.1:1', { exposeNetwork }), /exposeNetwork: expected a network rule string/);
  }
});

for (const [name, browserType] of [['Playwright', stockChromium], ['Bloodwright', chromium]]) {
  test('connect() accepts exposeNetwork on a pre-launched ' + name + ' browser', live, async t => {
    const server = await browserType.launchServer({ executablePath: onPath(chrome) });
    t.after(() => server.close());
    const browser = await chromium.connect(server.wsEndpoint(), { exposeNetwork: '*' });
    t.after(() => browser.close());
    assert.equal(await (await browser.newPage()).evaluate(() => 42), 42);
  });
}

test('connect() forwards traffic allowed by exposeNetwork through a Playwright server', live, async t => {
  const local = createServer((request, response) => response.end('client ' + request.url));
  local.listen(0, '127.0.0.1');
  await once(local, 'listening');
  t.after(() => { local.close(); local.closeAllConnections(); });
  const port = local.address().port;
  const cli = join(dirname(require.resolve('playwright-core/package.json')), 'cli.js');
  const server = spawn(process.execPath, [cli, 'run-server', '--unsafe'],
    { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(async () => {
    if (server.exitCode === null && server.signalCode === null) {
      const exited = once(server, 'exit');
      server.stdin.end();
      await exited;
    }
  });
  const [line] = await once(createInterface({ input: server.stdout }), 'line', { signal: AbortSignal.timeout(5000) });
  assert.match(line, /^Listening on ws:\/\//);
  const wsEndpoint = line.slice('Listening on '.length);
  const launchOptions = { executablePath: onPath(chrome) };
  for (const [exposeNetwork, host] of [['*', 'local.playwright'], ['<loopback>', '127.0.0.1'], ['unused.invalid,local.*:' + port, 'local.playwright']]) {
    const browser = await chromium.connect({ wsEndpoint, exposeNetwork, launchOptions });
    try {
      const page = await browser.newPage();
      const response = await page.goto(`http://${host}:${port}/through-client`);
      assert.equal((await response.body()).toString(), 'client /through-client');
    } finally {
      await browser.close();
    }
  }
  // Ask the server to forward this address anyway. Only the client's rules can grant access.
  for (const exposeNetwork of ['', 'local.playwright:' + (port === 1 ? 2 : 1)]) {
    const browser = await chromium.connect({ wsEndpoint, exposeNetwork, launchOptions, headers: { 'x-playwright-proxy': '*' } });
    try {
      const page = await browser.newPage();
      await assert.rejects(page.goto(`http://local.playwright:${port}/not-allowed`), /ERR_SOCKS_CONNECTION_FAILED/);
    } finally {
      await browser.close();
    }
  }
});
