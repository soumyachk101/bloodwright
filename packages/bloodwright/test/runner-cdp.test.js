import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import * as runner from 'bloodwright-core/runner';
import { connectDirect } from '../direct.js';
import { launchBrowser } from '../launcher.js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const executablePath = process.env.BLOODWRIGHT_TEST_CHROME;
const live = { skip: !executablePath && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 50_000 };

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return 'http://127.0.0.1:' + server.address().port;
}

async function run(root, endpoint, workers = 1, ...args) {
  return exec(process.execPath, [cli, 'test', '--reporter', 'summary', '.', '--workers', String(workers),
    '--executable-path', join(root, 'must-not-launch'), ...args], {
    cwd: root,
    env: { ...process.env, TEST_CDP: endpoint },
    timeout: 30_000,
  });
}

async function externalBrowser(t) {
  const local = await launchBrowser({ executablePath, engine: 'chromium', timeout: 10_000 });
  let admin;
  let stopping;
  const stop = () => stopping ??= (async () => {
    try {
      const requested = admin?.send('Browser.close').catch(() => {});
      await local.close(true);
      await requested;
    } finally {
      await admin?.close();
    }
  })();
  t.after(stop);
  admin = await connectDirect(local.endpoint, { timeout: 5_000 });
  return { endpoint: local.endpoint, admin, stop };
}

async function fixtureProject(t) {
  const root = await mkdtemp(join(tmpdir(), 'bloodwright-runner-cdp-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'fixtures.ts'), `
    import { appendFileSync } from 'node:fs';
    import { test as base, chromium, type Browser } from '@playwright/test';
    export { expect } from '@playwright/test';
    export const test = base.extend<{ browser: Browser }>({
      browser: [
        async ({}, use, info) => {
          const browser = await chromium.connectOverCDP(process.env.TEST_CDP, { timeout: 5000 });
          appendFileSync('fixture-events.txt', 'open:' + info.workerIndex + '\\n');
          try { await use(browser); }
          finally {
            await browser.close();
            await browser.close();
            appendFileSync('fixture-events.txt', 'close:' + info.workerIndex + '\\n');
          }
        },
        { scope: 'worker' },
      ],
    });
  `);
  return root;
}

test('redirected Chromium fixture runs all specs with isolated contexts on the external browser', live, async t => {
  const origin = await listen(t, createServer((_, res) => res.end('<title>loopback</title>')));
  const { endpoint: wsEndpoint, admin } = await externalBrowser(t);
  const { browserContextId } = await admin.send('Target.createBrowserContext', { disposeOnDetach: true });
  const { targetId } = await admin.send('Target.createTarget', { url: origin, browserContextId });
  const { targetInfos: before } = await admin.send('Target.getTargets');
  const httpEndpoint = new URL(wsEndpoint);
  for (const [workers, endpoint] of [[1, 'http://' + httpEndpoint.host], [2, wsEndpoint]]) {
    const root = await fixtureProject(t);
    for (const spec of ['a', 'b']) {
      await writeFile(join(root, spec + '.spec.ts'), `
        import assert from 'node:assert/strict';
        import { test, expect } from './fixtures';
        for (const name of ['first', 'second']) {
          test(name, async ({ browser, context, page }) => {
            assert.equal(page.context(), context);
            assert.equal(context.browser(), browser);
            const { targetInfos } = await page.client.send('Target.getTargets');
            assert(targetInfos.some(target => target.targetId === ${JSON.stringify(targetId)}));
            await page.goto(${JSON.stringify(origin)});
            assert.equal(await page.evaluate(() => localStorage.getItem('synthetic')), null);
            assert.deepEqual((await context.storageState()).cookies, []);
            await page.evaluate(() => {
              localStorage.setItem('synthetic', 'written');
              document.cookie = 'synthetic=written';
            });
            await page.setContent('<h1>hi</h1>');
            await expect(page.locator('h1')).toHaveText('hi');
          });
        }
      `);
    }
    const { stdout } = await run(root, endpoint, workers, '--share-browser');
    assert.equal(stdout.trim(), '4 passed, 0 failed, 0 skipped');
    const events = (await readFile(join(root, 'fixture-events.txt'), 'utf8')).trim().split('\n').sort();
    assert.deepEqual(events, workers === 1 ? ['close:0', 'open:0'] : ['close:0', 'close:1', 'open:0', 'open:1']);
    const { browserContextIds } = await admin.send('Target.getBrowserContexts');
    assert.deepEqual(browserContextIds, [browserContextId]);
    const { targetInfos: after } = await admin.send('Target.getTargets');
    assert.deepEqual(after.map(target => target.targetId).sort(), before.map(target => target.targetId).sort());
  }
});

test('Chromium CDP rejects unsupported inputs before connecting and keeps endpoints out of errors', async t => {
  assert.equal(typeof runner.chromium?.connectOverCDP, 'function');
  const { connectOverCDP } = runner.chromium;
  const withUserInfo = new URL('http://127.0.0.1:12345');
  withUserInfo.username = 'fixture';
  withUserInfo.password = 'synthetic-secret';
  for (const endpoint of [undefined, {}, '', 'bad-url', 'file:///fixture',
    withUserInfo.href, 'ws://127.0.0.1:12345/#synthetic-secret']) {
    await assert.rejects(connectOverCDP(endpoint), error => {
      assert.match(error.message, /CDP (?:endpoint|URL)/);
      assert.doesNotMatch(error.message, /synthetic-secret/);
      return true;
    });
  }
  for (const timeout of [0, -1, 1.5, Infinity, NaN, 2_147_483_648]) {
    await assert.rejects(connectOverCDP('http://127.0.0.1:1', { timeout }), /timeout/i);
  }
  await assert.rejects(connectOverCDP('http://127.0.0.1:1', { unknown: true }), /unsupported.*option/i);
  const server = createServer();
  assert.ok(await listen(t, server));
  const endpoint = 'ws://127.0.0.1:' + server.address().port + '/devtools/browser/fixture?synthetic-secret';
  await assert.rejects(connectOverCDP(endpoint, { timeout: 100 }), /connection timed out/i);
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await assert.rejects(connectOverCDP(endpoint, { timeout: 1000 }), /connection failed/i);
});

test('a failed assertion and its retry leave no CDP contexts or pages behind', live, async t => {
  const { endpoint, admin } = await externalBrowser(t);
  const root = await fixtureProject(t);
  await writeFile(join(root, 'playwright.config.ts'), 'export default { retries: 1, timeout: 15000 };');
  await writeFile(join(root, 'retry.spec.ts'), `
    import assert from 'node:assert/strict';
    import { readFileSync, writeFileSync } from 'node:fs';
    import { test } from './fixtures';
    test('retries with a clean context', async ({ browser, page }, info) => {
      const { targetInfo } = await page.client.send('Target.getTargetInfo', { targetId: page.targetId });
      if (info.retry === 0) {
        await browser.newPage(); // closed by the browser fixture, even after the assertion fails
        writeFileSync('failed-context.txt', targetInfo.browserContextId);
        throw new Error('synthetic assertion failure');
      }
      const { browserContextIds } = await page.client.send('Target.getBrowserContexts');
      assert(!browserContextIds.includes(readFileSync('failed-context.txt', 'utf8')));
      assert.equal(browserContextIds.length, 1);
    });
  `);
  assert.equal((await run(root, endpoint)).stdout.trim(), '1 passed, 0 failed, 0 skipped');
  assert.deepEqual((await admin.send('Target.getBrowserContexts')).browserContextIds, []);
  assert.equal((await readFile(join(root, 'fixture-events.txt'), 'utf8')).trim(), 'open:0\nclose:0\nopen:1\nclose:1');
});

test('fixture setup and teardown failures release attachments and report failure', live, async t => {
  const { endpoint, admin } = await externalBrowser(t);
  const root = await fixtureProject(t);
  for (const phase of ['setup', 'teardown']) {
    await writeFile(join(root, 'failure.spec.ts'), `
      import { test as base, chromium } from '@playwright/test';
      const test = base.extend({
        browser: [async ({}, use) => {
          const browser = await chromium.connectOverCDP(process.env.TEST_CDP);
          await browser.newPage();
          if (${JSON.stringify(phase)} === 'teardown') await use(browser);
          throw new Error('synthetic ${phase} failure');
        }, { scope: 'worker' }],
      });
      test('uses the attached page', async ({ page }) => {
        await page.setContent('<p>synthetic</p>');
      });
    `);
    await assert.rejects(run(root, endpoint), error => {
      assert.match(error.stderr, new RegExp('synthetic ' + phase + ' failure'));
      // As in Playwright, an error in a worker fixture's teardown belongs to no test but fails the run.
      assert.equal(error.stdout.trim(), phase === 'setup' ? '0 passed, 1 failed, 0 skipped' : '1 passed, 0 failed, 0 skipped');
      return true;
    });
    assert.deepEqual((await admin.send('Target.getBrowserContexts')).browserContextIds, []);
  }
});

test('an external disconnect fails pending work and leaves close idempotent', live, async t => {
  assert.equal(typeof runner.chromium?.connectOverCDP, 'function');
  const { endpoint, stop } = await externalBrowser(t);
  const browser = await runner.chromium.connectOverCDP(endpoint, { timeout: 5000 });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const sessionId = await page.attach();
  const disconnected = once(page.client, 'disconnect');
  const pending = assert.rejects(page.client.send('Runtime.evaluate', {
    expression: 'new Promise(() => {})', awaitPromise: true,
  }, sessionId), /CDP .*closed|CDP .*failed/);
  await stop();
  await disconnected;
  await pending;
  await assert.rejects(browser.newContext(), /CDP .*closed|browser.*closed/i);
  await Promise.all([browser.close(), browser.close()]);
});

test('interrupting a worker run releases external CDP resources', {
  ...live, skip: live.skip || (process.platform === 'win32' && 'Requires POSIX signals'),
}, async t => {
  const { endpoint, admin } = await externalBrowser(t);
  const root = await fixtureProject(t);
  await writeFile(join(root, 'interrupt.spec.ts'), `
    import { test } from './fixtures';
    test('wait for interruption', async ({ page }) => {
      await page.setContent('<h1>ready</h1>');
      console.log('fixture ready');
      await new Promise(() => {});
    });
  `);
  const child = spawn(process.execPath, [cli, 'test', '--reporter', 'summary', '.', '--workers', '2', '--executable-path', join(root, 'must-not-launch')], {
    cwd: root, env: { ...process.env, TEST_CDP: endpoint }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const done = once(child, 'close');
  t.after(async () => { child.kill(); await done; });
  const lines = createInterface({ input: child.stdout });
  child.stderr.resume();
  let ready = false;
  for await (const line of lines) {
    if (line === 'fixture ready') {
      ready = true;
      break;
    }
  }
  assert.equal(ready, true);
  assert.equal((await admin.send('Target.getBrowserContexts')).browserContextIds.length, 1);
  child.kill('SIGTERM');
  assert.deepEqual(await done, [143, null]);
  assert.deepEqual((await admin.send('Target.getBrowserContexts')).browserContextIds, []);
});

test('a short connectOverCDP timeout does not cap subsequent CDP commands', live, async t => {
  const { endpoint } = await externalBrowser(t);
  const browser = await runner.chromium.connectOverCDP(endpoint, { timeout: 500 });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const value = await page.evaluate(() => new Promise(resolve => setTimeout(() => resolve('completed'), 800)));
  assert.equal(value, 'completed');
});
