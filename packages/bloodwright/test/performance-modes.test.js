import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { SessionManager } from '../session.js';
import { createMcpServer } from '../mcp.js';

const exec = promisify(execFile);
const executablePath = process.env.BLOODWRIGHT_TEST_CHROME;
const live = { skip: !executablePath && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 60_000 };
const posix = { ...live, skip: live.skip || (process.platform === 'win32' && 'Requires a POSIX shell wrapper') };
const cliPath = fileURLToPath(new URL('../cli.js', import.meta.url));
const page = body => 'data:text/html,' + encodeURIComponent(body);

// A Chrome wrapper that records each launch.
async function countedBrowser(t) {
  const directory = await mkdtemp(join(tmpdir(), 'bloodwright-modes-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const log = join(directory, 'launches');
  const wrapper = join(directory, 'chrome');
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  await writeFile(log, '');
  await writeFile(wrapper, `#!/bin/sh\necho launch >> ${quote(log)}\nexec ${quote(executablePath)} "$@"\n`);
  await chmod(wrapper, 0o755);
  return { directory, wrapper, launches: async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean).length };
}

test('rejects an unknown driver', () => {
  assert.throws(() => new SessionManager({ driver: 'other' }), /Driver must be direct or playwright/);
});

test('the direct driver types in order, clicks, and keeps profiles in profileDir', live, async (t) => {
  const profileDir = await mkdtemp(join(tmpdir(), 'bloodwright-profiles-'));
  const manager = new SessionManager({ driver: 'direct', profileDir });
  t.after(async () => {
    await manager.closeAll();
    await rm(profileDir, { recursive: true, force: true });
  });
  await manager.open({ engine: 'chromium', executablePath, url: page(`<input><output></output>
    <button onclick="this.textContent = 'Clicked'">Go</button>
    <script>const keys = []; document.querySelector('input').onkeydown = event => keys.push(event.key);</script>`) });
  assert.match((await readdir(profileDir)).join(), new RegExp('^chromium-' + process.pid + '-'));

  const text = 'The quick brown fox! '.repeat(8) + '\u00e9\n';
  await manager.type({ target: 'input', text });
  const { value } = await manager.eval({ expression: '[document.querySelector("input").value, keys.join("")]' });
  assert.equal(value[0], text.slice(0, -1));
  assert.equal(value[1], text.slice(0, -1) + 'Enter');

  await manager.click({ target: 'button' });
  assert.equal((await manager.text({ target: 'button' })).text, 'Clicked');
  await manager.closeAll();
  assert.deepEqual(await readdir(profileDir), []);
});

test('the default direct driver handles text selectors, typed inputs, labels, and function strings', live, async (t) => {
  const manager = new SessionManager();
  t.after(() => manager.closeAll());
  await manager.open({ engine: 'chromium', executablePath, url: page(`<title>Text</title>
    <div onclick="document.title = 'Outer'"><button onclick="event.stopPropagation(); document.title = this.textContent">
      Sign <b>in</b> now</button></div>
    <p>Twice</p><p>Twice</p><input type="date"><input type="submit" value="Send it">
    <select><option value="a">First</option><option value="b">Second</option></select>
    <div id="host"></div><script>host.attachShadow({ mode: 'open' }).innerHTML = '<span>Shadowed</span>';</script>`) });
  for (const target of ['text=sign in', 'text="Sign in now"', 'text=/SIGN\\s+IN/i']) {
    assert.match((await manager.text({ target })).text, /Sign in now/, target);
  }
  await manager.click({ target: 'text=Sign in' });
  assert.equal((await manager.eval({ expression: 'document.title' })).value, 'Sign in now');
  assert.equal((await manager.text({ target: 'text=Shadowed' })).text, 'Shadowed');
  await manager.wait({ target: 'text=Send it' });
  await assert.rejects(manager.click({ target: 'text=Twice' }), /matched multiple elements/);
  await assert.rejects(manager.click({ target: 'text="sign in now"', timeout: 200 }), /Timed out/);

  await manager.fill({ target: 'input[type=date]', value: '2030-01-02' });
  await assert.rejects(manager.fill({ target: 'input[type=date]', value: 'soon' }), /Invalid value for date input/);
  assert.deepEqual((await manager.select({ target: 'select', value: 'Second' })).values, ['b']);
  const { value } = await manager.eval({ expression: '() => document.querySelector("input").value' });
  assert.equal(value, '2030-01-02');
  for (const [expression, expected] of [
    ['function () { return 1; }', 1], ['async function two() { return 2; };', 2], ['function f() { return 3; } f()', 3],
    ['function f() {}\n(window.ran = 4)', 4], ['function f() { return 1; }\n-5', -5],
    [`function long() {\n${'  // padding\n'.repeat(2000)}  return 6;\n}`, 6],
  ]) assert.equal((await manager.eval({ expression })).value, expected, expression);
});

test('direct clicks reach targets in shadow roots and still reject covered ones', live, async (t) => {
  const manager = new SessionManager();
  t.after(() => manager.closeAll());
  await manager.open({ engine: 'chromium', executablePath, url: page(`<title>Shadow</title><div id="outer"></div>
    <script>
      const inner = outer.attachShadow({ mode: 'open' }).appendChild(document.createElement('div'));
      inner.attachShadow({ mode: 'open' }).innerHTML = '<button onclick="document.title = this.textContent">Deep</button>'
        + '<button><slot></slot></button>';
      inner.append('Slotted');
      inner.shadowRoot.lastChild.onclick = () => { document.title = 'Slot'; };
    </script>`) });
  await manager.click({ target: 'text=Deep' });
  assert.equal((await manager.eval({ expression: 'document.title' })).value, 'Deep');
  const ref = (await manager.snapshot()).text.match(/button "Slotted" \[ref=(e\d+)\]/)[1];
  await manager.click({ target: ref });
  assert.equal((await manager.eval({ expression: 'document.title' })).value, 'Slot');
  await manager.eval({ expression: `document.body.insertAdjacentHTML('beforeend', '<div style="position:fixed;inset:0"></div>')` });
  await assert.rejects(manager.click({ target: 'text=Deep' }), /Cannot click target: obscured by div/);
  // A form named "host" is exposed as document.host, which is not a shadow root's host.
  await manager.eval({ expression: `document.body.insertAdjacentHTML('beforeend', '<form name="host"></form>')` });
  await assert.rejects(manager.click({ target: 'text=Deep' }), /Cannot click target: obscured by div/);
});

test('a warm browser is adopted by a matching open and closed otherwise', posix, async (t) => {
  for (const driver of ['direct', 'playwright']) {
    const browser = await countedBrowser(t);
    const options = { engine: 'chromium', executablePath: browser.wrapper };
    const matching = new SessionManager({ driver });
    matching.warm(options);
    await matching.open({ ...options, url: page('<title>Warm</title>') });
    assert.equal(await browser.launches(), 1, driver);
    assert.equal((await matching.tabs()).tabs.length, 1, driver);
    await matching.closeAll();

    const different = new SessionManager({ driver });
    different.warm(options);
    await different.open({ ...options, lowMemory: false, url: page('<title>Cold</title>') });
    assert.equal(await browser.launches(), 3, driver);
    await different.closeAll();

    const unused = new SessionManager({ driver });
    unused.warm(options);
    await unused.closeAll();
    assert.equal(await browser.launches(), 4, driver);
  }
});

test('MCP accepts 2025-11-25 and 64 batch steps but no more', { timeout: 5_000 }, async (t) => {
  const input = new PassThrough();
  const output = new PassThrough();
  const server = createMcpServer({ input, output });
  t.after(() => server.close());
  const lines = createInterface({ input: output })[Symbol.asyncIterator]();
  const request = async (method, params) => {
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n');
    return JSON.parse((await lines.next()).value).result;
  };
  assert.equal((await request('initialize', { protocolVersion: '2025-11-25' })).protocolVersion, '2025-11-25');
  const batch = count => request('tools/call', {
    name: 'browser_batch', arguments: { steps: Array(count).fill({ action: 'wait', target: 0 }) },
  });
  assert.doesNotMatch((await batch(64)).content[0].text, /Invalid tool argument/);
  assert.match((await batch(65)).content[0].text, /Invalid tool argument: steps/);
});

test('--share-browser runs parallel workers on one browser with isolated contexts', posix, async (t) => {
  const browser = await countedBrowser(t);
  for (const name of ['a', 'b', 'c']) {
    await writeFile(join(browser.directory, name + '.spec.mjs'), `
      import { test, expect } from '@playwright/test';
      for (const id of [1, 2]) test('${name}' + id, async ({ page }) => {
        await page.goto('about:blank');
        await page.setContent('<input aria-label="Name"><button>Save</button>');
        await page.getByRole('textbox', { name: 'Name' }).fill('${name}' + id);
        await page.getByRole('button', { name: 'Save' }).click();
        await expect(page.locator('input')).toHaveValue('${name}' + id);
        expect(await page.evaluate(() => { window.seen = (window.seen ?? 0) + 1; return window.seen; })).toBe(1);
      });`);
  }
  const run = (...flags) => exec(process.execPath, [cliPath, 'test', '--reporter', 'summary', browser.directory, '--workers', '3',
    '--executable-path', browser.wrapper, ...flags], { timeout: 45_000 });
  assert.match((await run('--share-browser')).stdout, /6 passed, 0 failed/);
  assert.equal(await browser.launches(), 1);
  assert.match((await run()).stdout, /6 passed, 0 failed/);
  assert.equal(await browser.launches(), 4);
});
