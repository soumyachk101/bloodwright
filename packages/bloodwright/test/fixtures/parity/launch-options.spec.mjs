import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '@playwright/test';
import { test } from './server.mjs';

const executablePath = process.env.PARITY_BROWSER;
const lines = [];
const logger = { isEnabled: name => name === 'api', log: (name, severity, message) => lines.push(message) };
test.use({ launchOptions: { executablePath, args: ['--user-agent=from-test-use'], slowMo: 150, logger } });

test('launchOptions in test.use reach the browser', async ({ page, browser }) => {
  assert.equal(await page.evaluate(() => navigator.userAgent), 'from-test-use');
  await page.setContent('<button>Go</button>');
  const started = Date.now();
  await page.locator('button').click();
  assert(Date.now() - started >= 150);
  const reading = Date.now();
  for (let i = 0; i < 3; i++) await page.locator('button').textContent();
  assert(Date.now() - reading < 300);
  assert(lines.includes('=> locator.click started') && lines.includes('<= locator.click succeeded'));
  lines.length = 0;
  const own = [];
  const context = await browser.newContext({ logger: { isEnabled: () => true, log: (name, severity, message) => own.push(message) } });
  const other = await context.newPage();
  await assert.rejects(other.goto('http://127.0.0.1:1/'));
  await context.close();
  assert(own.includes('<= page.goto failed'));
});

test('chromium.launch takes its own options', async ({ url }) => {
  const downloadsPath = mkdtempSync(join(tmpdir(), 'parity-downloads-'));
  const artifactsDir = mkdtempSync(join(tmpdir(), 'parity-artifacts-'));
  for (const [options, directory] of [[{ downloadsPath, artifactsDir }, downloadsPath], [{ artifactsDir }, artifactsDir]]) {
    const browser = await chromium.launch({ executablePath, slowMo: 0, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false, ...options });
    const page = await browser.newPage();
    await page.goto(url + '/a');
    const [download] = await Promise.all([page.waitForEvent('download'), page.evaluate(() => { location.href = '/download'; })]);
    assert((await download.path()).startsWith(directory));
    assert.equal(readdirSync(directory).length, 1);
    await page.context().close();
    assert.deepEqual(readdirSync(directory), []);
    await browser.close();
  }
});
