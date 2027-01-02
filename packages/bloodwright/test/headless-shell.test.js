import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { launchDirectSession } from '../direct-session.js';
import { findHeadlessShell } from '../playwright-cache.js';
import { chromium } from '../runner.js';
import { SessionManager } from '../session.js';

let executablePath = findHeadlessShell();
if (executablePath && process.platform === 'linux') {
  // Ubuntu blocks the shell's sandbox, and these tests only open their own pages.
  const directory = mkdtempSync(join(tmpdir(), 'bloodwright-shell-'));
  after(() => rmSync(directory, { recursive: true, force: true }));
  const wrapper = join(directory, 'chrome-headless-shell');
  writeFileSync(wrapper, `#!/bin/sh\nexec '${executablePath}' --no-sandbox "$@"\n`);
  chmodSync(wrapper, 0o700);
  executablePath = wrapper;
}
const options = { skip: !executablePath && 'Run `bloodwright install` for live headless shell tests', timeout: 60_000 };

test('dialogs that nobody handles are dismissed in the headless shell', options, async t => {
  const session = await launchDirectSession({ engine: 'chromium', executablePath });
  t.after(() => session.close());
  const direct = await (await session.newContext()).newPage();
  assert.equal(await direct.evaluate('confirm("Continue?")'), false);
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage();
  assert.equal(await page.evaluate(() => confirm('Continue?')), false);
});

test('popups that become downloads are reported in the headless shell', options, async t => {
  const server = createServer((request, response) => {
    if (request.url === '/download') response.setHeader('content-disposition', 'attachment; filename=a.txt');
    else response.setHeader('content-type', 'text/html');
    response.end('x');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const [popup] = await Promise.all([context.waitForEvent('page', { timeout: 5_000 }), page.evaluate(() => void window.open('/download'))]);
  assert.equal(popup.url(), '');
});

test('snapshots include cross-site iframes in the headless shell', options, async t => {
  const server = createServer((request, response) => response.setHeader('content-type', 'text/html').end(request.url === '/frame'
    ? '<button>Inside</button>' : `<iframe src="http://localhost:${server.address().port}/frame"></iframe>`));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const manager = new SessionManager();
  t.after(() => manager.closeAll());
  await manager.open({ url: `http://127.0.0.1:${server.address().port}/`, engine: 'chromium', executablePath });
  assert.match((await manager.snapshot()).text, /button "Inside"/);
});
