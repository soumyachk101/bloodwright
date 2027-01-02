import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, copyFile, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'bloodwright-core/native-driver';
import { getNativePlatform, NATIVE_PLATFORMS } from 'bloodwright-core/native';

const exec = promisify(execFile);
const packageDir = fileURLToPath(new URL('../', import.meta.url));
const binary = process.env.BLOODWRIGHT_TEST_NATIVE_CLI;
const executablePath = process.env.BLOODWRIGHT_TEST_CHROME;
const skip = !(binary && executablePath) && 'set BLOODWRIGHT_TEST_NATIVE_CLI and BLOODWRIGHT_TEST_CHROME';

test('native driver executes the Playwright-shaped workflow against Chrome', { skip }, async t => {
  const server = createServer((request, response) => {
    if (request.url === '/redirect') {
      response.writeHead(302, { location: '/form' }).end();
    } else {
      response.writeHead(200, { 'content-type': 'text/html' }).end(`
        <!doctype html><title>Native form</title><body onload="window.loaded = true">
        <label>Name <input id="name"></label>
        <button onclick="out.textContent = document.querySelector('input').value">Save</button>
        <p id="out" hidden></p><i></i><i></i>`);
    }
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const previous = process.env.BLOODWRIGHT_NATIVE_BIN;
  process.env.BLOODWRIGHT_NATIVE_BIN = binary;
  t.after(() => {
    if (previous === undefined) delete process.env.BLOODWRIGHT_NATIVE_BIN;
    else process.env.BLOODWRIGHT_NATIVE_BIN = previous;
  });
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  assert.equal(browser.backend, 'native');
  const context = await browser.newContext();
  const page = await context.newPage();
  assert.equal(page.url(), 'about:blank');
  const response = await page.goto(base + '/redirect');
  assert.equal(response.status(), 200);
  assert.equal(response.url(), base + '/form');
  assert.equal(response.ok(), true);
  assert.equal(page.url(), base + '/form');
  assert.equal(await page.title(), 'Native form');
  assert.equal(await page.evaluate(() => window.loaded), true);
  assert.equal(await page.textContent('#out'), '');
  await page.fill('input', 'first');
  await page.click('button');
  assert.equal(await page.textContent('#out'), 'first');
  await page.locator('input').fill('Ada "λ"');
  const button = page.locator('button');
  await button.click();
  assert.equal(await page.locator('#out').textContent(), 'Ada "λ"');
  assert.deepEqual(await page.evaluate(async suffix => ({ value: document.querySelector('#out').textContent + suffix }), '!'),
    { value: 'Ada "λ"!' });
  assert.equal(await page.evaluate('undefined'), undefined);
  assert.equal(await button.ariaSnapshot(), '- button "Save"');
  await assert.rejects(page.locator('i').textContent(), /matched multiple elements/);
  await assert.rejects(page.textContent('missing', { timeout: 50 }), /Timeout 50ms exceeded/);
  await assert.rejects(page.evaluate(() => { throw new Error('page error'); }), /page error/);
  assert.equal(await page.goto(base + '/form#hash'), null);
  assert.equal(page.url(), base + '/form#hash');
  await page.close();
  await assert.rejects(page.title(), /Page is closed/);
  const blank = await context.newPage();
  assert.equal(await blank.title(), '');
  await context.close();
  await assert.rejects(blank.title(), /Page is closed/);
  await browser.close();
});

test('native driver shares one browser across isolated contexts and pages', { skip }, async t => {
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' }).end(
      `<!doctype html><title>${request.url}</title><main><h1>${request.url}</h1></main>`);
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const previous = process.env.BLOODWRIGHT_NATIVE_BIN;
  process.env.BLOODWRIGHT_NATIVE_BIN = binary;
  t.after(() => {
    if (previous === undefined) delete process.env.BLOODWRIGHT_NATIVE_BIN;
    else process.env.BLOODWRIGHT_NATIVE_BIN = previous;
  });
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const first = await browser.newContext();
  const second = await browser.newContext();
  const a = await first.newPage();
  const b = await second.newPage();
  const c = await first.newPage();
  await Promise.all([a.goto(base + '/a'), b.goto(base + '/b'), c.goto(base + '/c')]);
  await a.evaluate(() => localStorage.setItem('owner', 'first'));
  assert.equal(await c.evaluate(() => localStorage.getItem('owner')), 'first');
  assert.equal(await b.evaluate(() => localStorage.getItem('owner')), null);
  await c.evaluate(() => { location.hash = 'updated'; });
  assert.equal(await a.title(), '/a');
  assert.equal(await b.title(), '/b');
  assert.match(await c.locator('main').ariaSnapshot(), /heading "\/c"/);
  assert.equal(c.url(), base + '/c#updated');
  assert.equal(a.url(), base + '/a');
  assert.equal(b.url(), base + '/b');
  await a.close();
  await assert.rejects(a.title(), /Page is closed/);
  assert.equal(await c.title(), '/c');
  await first.close();
  await assert.rejects(c.title(), /Page is closed/);
  await assert.rejects(first.newPage(), /Context is closed/);
  assert.equal(await b.title(), '/b');
});

test('native driver RPC selects the newest open context or page only when the ID is omitted', { skip }, async t => {
  const child = spawn(binary, ['driver', '--native'], {
    env: { ...process.env, BLOODWRIGHT_BROWSER_PATH: executablePath },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const exit = once(child, 'close');
  t.after(async () => { child.stdin.end(); await exit; });
  const lines = createInterface({ input: child.stdout });
  let id = 0;
  async function rpc(method, params = {}) {
    const reply = once(lines, 'line');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    const [line] = await reply;
    const response = JSON.parse(line);
    assert.equal(response.id, id);
    if (response.error) throw new Error(response.error.message);
    return response.result;
  }
  await rpc('launch');
  assert.equal(await rpc('closePage'), null);
  assert.equal(await rpc('closeContext'), null);
  await assert.rejects(rpc('newPage'), /Context is closed/);
  await assert.rejects(rpc('title'), /Page is closed/);
  const first = await rpc('newContext');
  const older = await rpc('newPage');
  const second = await rpc('newContext');
  const newer = await rpc('newPage');
  assert.notEqual(first.contextId, second.contextId);
  assert.notEqual(older.pageId, newer.pageId);
  await rpc('evaluate', { expression: 'document.title = "newest"' });
  assert.equal((await rpc('title')).value, 'newest');
  assert.equal((await rpc('title', older)).value, '');
  await assert.rejects(rpc('title', { pageId: 'unknown' }), /Page is closed/);
  await assert.rejects(rpc('closePage', { pageId: null }), /Expected a string pageId/);
  await assert.rejects(rpc('closeContext', { contextId: 'unknown' }), /Context is closed/);
  await rpc('closePage');
  await assert.rejects(rpc('title', newer), /Page is closed/);
  const next = await rpc('newPage');
  await rpc('closeContext');
  await assert.rejects(rpc('title', next), /Page is closed/);
  assert.equal((await rpc('title')).value, '');
  await rpc('close');
  await rpc('launch');
  await assert.rejects(rpc('newPage'), /Context is closed/);
  assert.equal(await rpc('close'), null);
});

test('the packed driver uses its bundled binary and runs over direct CDP when unavailable or disabled', {
  skip: skip || !NATIVE_PLATFORMS.includes(getNativePlatform()) && 'no bundle for this platform',
  timeout: 30_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'bloodwright-driver-package-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { stdout } = await exec('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', root], { cwd: packageDir });
  const [{ filename }] = JSON.parse(stdout);
  await exec('tar', ['-xzf', join(root, filename), '-C', root]);
  const packed = join(root, 'package');
  await symlink(join(packageDir, 'node_modules'), join(packed, 'node_modules'), 'junction');
  const platformDir = join(packed, 'native', getNativePlatform());
  const bundled = join(platformDir, 'bloodwright');
  await mkdir(platformDir, { recursive: true });
  await copyFile(resolve(binary), bundled);
  await chmod(bundled, 0o755);

  const run = async ({ backend, native, disable, incompatible = false }) => {
    const { stderr } = await exec(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { chromium } from 'bloodwright-core/native-driver';
      if (process.platform === 'linux') {
        process.report.getReport = () => ({ header: { glibcVersionRuntime: ${JSON.stringify(incompatible ? '2.33' : '2.34')} } });
      }
      const browser = await chromium.launch(${JSON.stringify({ executablePath, native })});
      try {
        assert.equal(browser.backend, ${JSON.stringify(backend)});
        const context = await browser.newContext();
        const page = await context.newPage();
        const other = await (await browser.newContext()).newPage();
        await page.goto('data:text/html,<title>Agent</title><input aria-label=Name><button>Save</button>');
        await page.locator('input').fill('Ada');
        await page.click('button');
        assert.equal(await page.title(), 'Agent');
        assert.equal(await other.title(), '');
        assert.equal(await page.evaluate(() => document.querySelector('input').value), 'Ada');
        assert.match(await page.locator('button').ariaSnapshot(), /button "Save"/);
        await page.close();
        await context.close();
      } finally {
        await browser.close();
      }
    `], {
      cwd: packed, timeout: 10_000,
      env: { ...process.env, BLOODWRIGHT_NATIVE_BIN: '', BLOODWRIGHT_NATIVE: disable ? '0' : '' },
    });
    assert.equal(stderr, '');
  };
  await run({ backend: 'native' });
  await run({ backend: 'direct', native: false });
  await run({ backend: 'direct', disable: true });
  if (process.platform === 'linux') await run({ backend: 'direct', incompatible: true });
  await rm(bundled);
  await run({ backend: 'direct' });
});
