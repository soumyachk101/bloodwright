import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'bloodwright-core/compat';
import { attachDevTools } from 'bloodwright-core/devtools';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const executablePath = process.env.BLOODWRIGHT_TEST_CHROME;
const live = { skip: !executablePath && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 90_000 };
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
test('clearCookies deletes exactly the cookies it returns', async () => {
  const lists = [[{ name: 'first', domain: 'a.example', path: '/' }], [{ name: 'redirected', domain: 'b.example', path: '/' }]];
  const deleted = [];
  const session = {
    send: async (method, params) => {
      if (method === 'Network.getCookies') return { cookies: lists.shift() };
      deleted.push(params.name);
    },
  };
  const tools = await attachDevTools({ context: () => ({ newCDPSession: async () => session }) });
  assert.deepEqual((await tools.clearCookies()).map(cookie => cookie.name), ['first']);
  assert.deepEqual(deleted, ['first']);
});

const html = `<!doctype html><title>Diagnostics</title><main>
  <img id="hero" src="/hero.png" width="400" height="300" loading="lazy" alt="">
  <img id="unlabelled" src="/hero.png?2">
  <p id="faint" style="color:#ccc;background:#fff">Faint text</p>
  <button id="icon"></button>
  <script>console.log('hello', 42); console.error('broken'); fetch('/api')</script></main>`;

async function serve(t, held = []) {
  const server = createServer((request, response) => {
    if (request.url === '/slow') return held.push(response);
    if (request.url.startsWith('/hero.png')) return response.writeHead(200, { 'content-type': 'image/png' }).end(pixel);
    if (request.url === '/start') {
      return response.writeHead(302, { location: '/', 'set-cookie': 'hop=1; Path=/' }).end();
    }
    if (request.url === '/') {
      response.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'secret=s3; HttpOnly; Path=/; SameSite=Lax' });
      return response.end(html);
    }
    if (request.url === '/second') {
      return response.writeHead(200, { 'content-type': 'text/html' }).end('<script>console.warn("second page")</script>');
    }
    response.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return 'http://127.0.0.1:' + server.address().port;
}

async function eventually(probe) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = await probe();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail('Condition was not met');
}

test('DevTools helpers work on a Playwright page', live, async (t) => {
  const held = [];
  const url = await serve(t, held);
  const directory = await mkdtemp(join(tmpdir(), 'bloodwright-devtools-'));
  const browser = await chromium.launch({ executablePath, engine: 'chromium' });
  t.after(async () => { await browser.close(); await rm(directory, { recursive: true, force: true }); });
  const context = await browser.newContext();
  const page = await context.newPage();
  const tools = await attachDevTools(page);
  await tools.capture();
  await tools.startTrace();
  await page.goto(url + '/start');
  await eventually(async () => (await tools.network()).requests.find(request => request.url === url + '/api' && request.status));

  const { requests } = await tools.network();
  const redirect = requests.find(request => request.url === url + '/start');
  assert.equal(redirect.status, 302);
  assert.match(redirect.responseHeaders['set-cookie'], /hop=1/);
  const document = requests.find(request => request.url === url + '/');
  assert.match(document.requestHeaders.cookie, /hop=1/);
  assert.match(document.responseHeaders['set-cookie'], /secret=s3; HttpOnly/);
  assert.match(requests.find(request => request.url === url + '/api').requestHeaders.cookie, /secret=s3/);
  assert.equal((await tools.cookies()).find(cookie => cookie.name === 'secret').httpOnly, true);

  const report = await eventually(async () => {
    const result = await tools.lcp();
    return result.lcp && result;
  });
  assert.equal(report.supported, true);
  const { time, ttfb, loadDelay, loadDuration, renderDelay } = report.lcp;
  assert.ok(Math.abs(time - ttfb - loadDelay - loadDuration - renderDelay) <= 2);

  const a11y = await tools.a11y();
  assert.match(a11y.text, /- button/);
  assert.deepEqual(a11y.issues.filter(issue => issue.rule === 'missing-name').map(issue => issue.element).sort(),
    ['button#icon', 'img#unlabelled']);
  assert.ok(a11y.issues.some(issue => issue.rule === 'low-contrast' && issue.element === 'p#faint'));

  const memory = await tools.memory();
  assert.ok(memory.jsHeapUsedBytes > 0 && memory.domNodes > 0);
  const heap = join(directory, 'page.heapsnapshot');
  await writeFile(heap, '', { mode: 0o644 });
  await tools.heapSnapshot(heap);
  assert.ok(JSON.parse(await readFile(heap, 'utf8')).snapshot);
  const trace = join(directory, 'trace.json');
  await writeFile(trace, 'previous', { mode: 0o644 });
  await assert.rejects(tools.stopTrace(join(directory, 'missing', 'trace.json')), { code: 'ENOENT' });
  await tools.stopTrace(trace);
  assert.ok(JSON.parse(await readFile(trace, 'utf8')).traceEvents.length > 0);
  if (process.platform !== 'win32') {
    for (const file of [heap, trace]) assert.equal((await stat(file)).mode & 0o777, 0o600);
  }

  await page.goto(url + '/second');
  const { messages } = await tools.console({ clear: true });
  assert.ok(messages.some(message => message.level === 'log' && message.text === 'hello 42'));
  assert.ok(messages.some(message => message.level === 'error' && message.text === 'broken'));
  assert.ok(messages.some(message => message.text === 'second page'));
  assert.deepEqual((await tools.console()).messages, []);

  const slow = async () => (await tools.network()).requests.find(request => request.url === url + '/slow');
  await page.evaluate(() => { void fetch('/slow'); });
  await eventually(async () => held.length && await slow());
  await tools.network({ clear: true });
  assert.equal((await slow()).status, undefined);
  held[0].writeHead(201).end('done');
  await eventually(async () => (await slow())?.status === 201);
  await eventually(async () => {
    await tools.network({ clear: true });
    return !(await slow());
  });

  const other = await browser.newContext();
  const clean = await attachDevTools(await other.newPage());
  assert.deepEqual(await clean.cookies({ all: true }), []);
  await context.addCookies([{ name: 'kept', value: '1', url: 'https://other.example/' }]);
  const names = cookies => cookies.map(cookie => cookie.name).sort();
  const listed = names(await tools.cookies());
  assert.deepEqual(names(await tools.clearCookies()), listed);
  assert.deepEqual((await tools.cookies({ all: true })).map(cookie => cookie.name), ['kept']);
  await tools.clearCookies({ all: true });
  assert.deepEqual(await tools.cookies({ all: true }), []);
  await assert.rejects(tools.stopTrace(trace));
  assert.ok(JSON.parse(await readFile(trace, 'utf8')).traceEvents.length > 0);
  await tools.detach();
});

for (const playwright of [true, false]) {
  test('CLI DevTools commands ' + (playwright ? 'with Playwright' : 'over direct CDP'), live, async (t) => {
    const url = await serve(t);
    const directory = await mkdtemp(join(tmpdir(), 'bloodwright-devtools-'));
    const hook = join(directory, 'no-playwright.mjs');
    // Hides the optional peer, which the default direct CDP path must not need.
    await writeFile(hook, `import { createRequire, syncBuiltinESMExports } from 'node:module';
      import module from 'node:module';
      const create = createRequire;
      module.createRequire = (...args) => {
        const require = create(...args);
        const resolve = require.resolve;
        const block = (id) => {
          if (/^playwright/.test(id)) throw Object.assign(new Error("Cannot find module '" + id + "'"), { code: 'MODULE_NOT_FOUND' });
        };
        const load = (id) => { block(id); return require(id); };
        load.resolve = (id, options) => { block(id); return resolve(id, options); };
        return load;
      };
      syncBuiltinESMExports();`);
    const daemonDir = join(directory, 'daemon');
    const env = { ...process.env };
    if (playwright) env.BLOODWRIGHT_DRIVER = 'playwright';
    else delete env.BLOODWRIGHT_DRIVER;
    if (!playwright) env.NODE_OPTIONS = '--import ' + JSON.stringify(new URL('file://' + hook).href);
    const run = async (...args) => (await exec(process.execPath, [cli, ...args, '--daemon-dir', daemonDir], { env })).stdout;
    const json = async (...args) => JSON.parse(await run(...args, '--json'));
    t.after(async () => {
      await run('daemon', 'stop');
      await rm(directory, { recursive: true, force: true, maxRetries: 3 });
    });

    await run('open', url + '/', '--capture', '--engine', 'chromium');
    await eventually(async () => (await json('network')).requests.find(request => request.url === url + '/api' && request.status));
    await run('click', 'text=Faint text');
    // Only the Playwright path understands chained selectors, which shows which path the daemon took.
    const chained = run('click', 'text=Faint text >> nth=0');
    if (playwright) await chained;
    else await assert.rejects(chained, /timed out|Timed out/);
    assert.match(await run('console'), /\[log\] hello 42/);
    assert.match(await run('network'), /set-cookie: secret=s3; HttpOnly/);
    assert.match(await run('cookies'), /secret=s3; .*HttpOnly/);
    assert.match(await run('perf'), /LCP \d+ ms|no largest contentful paint/);
    assert.match(await run('a11y'), /missing-name: button#icon/);
    assert.match(await run('memory'), /jsHeapUsedBytes: \d+/);
    await run('trace', 'start');
    await run('tab', 'new', url + '/second');
    assert.match(await run('console'), /second page/);
    await run('tab', 'switch', '0');
    await run('resize', '390', '844');
    await run('color-scheme', 'dark');
    assert.equal(await run('eval', 'innerWidth + "," + matchMedia("(prefers-color-scheme: dark)").matches'), '390,true\n');
    await assert.rejects(run('resize', 'wide', '844'), /width must be an integer/);
    const trace = join(directory, 'trace.json');
    await run('trace', 'stop', trace);
    assert.ok(JSON.parse(await readFile(trace, 'utf8')).traceEvents);
    const heap = join(directory, 'page.heapsnapshot');
    await run('heap-snapshot', heap);
    assert.ok(JSON.parse(await readFile(heap, 'utf8')).snapshot);

    await run('open', url + '/second', '--session', 'clean', '--engine', 'chromium');
    assert.equal(await run('cookies', '--all', '--session', 'clean'), '(no cookies)\n');
    await run('open', url.replace('127.0.0.1', 'localhost') + '/');
    await run('open', url + '/second');
    await run('cookies', '--clear');
    assert.equal(await run('cookies'), '(no cookies)\n');
    assert.match(await run('cookies', '--all'), /secret=s3; Domain=localhost/);
    await run('cookies', '--all', '--clear');
    assert.equal(await run('cookies', '--all'), '(no cookies)\n');
  });
}
