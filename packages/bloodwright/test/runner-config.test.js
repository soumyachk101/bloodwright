import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { resolveConfig, startWebServers } from '../runner-config.js';
import { checkContextOptions, checkSettings } from '../runner-options.js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const chrome = process.env.BLOODWRIGHT_TEST_CHROME;
const live = { skip: !chrome && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 40_000 };

async function fixture(t, files) {
  const dir = await mkdtemp(join(tmpdir(), 'bloodwright-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, contents] of Object.entries(files)) {
    const path = join(dir, name);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, contents);
  }
  return dir;
}

function load(config) {
  const { projects } = resolveConfig({ config, root: process.cwd() });
  return checkSettings(config, projects.map(({ index, project: { use } }) => ({ ...config.projects?.[index], use })));
}

const run = (cwd, ...args) => exec(process.execPath, [cli, 'test', '--reporter', 'summary', ...args], { cwd, timeout: 30_000 });

test('a single webServer port supplies the default baseURL', () => {
  const port = { command: 'node server.js', port: 5173 };
  const url = { command: 'node server.js', url: 'http://localhost:5173/health' };
  const baseURLs = config => resolveConfig({ config, root: process.cwd() }).projects
    .map(({ project }) => project.use.baseURL);

  assert.deepEqual(baseURLs({ webServer: port }), ['http://localhost:5173']);
  assert.deepEqual(baseURLs({
    webServer: port,
    use: { baseURL: 'http://config.example' },
    projects: [{}, { use: { baseURL: 'http://project.example' } }, { use: { baseURL: undefined } }],
  }), ['http://config.example', 'http://project.example', 'http://config.example']);
  for (const webServer of [undefined, url, [port], [port, url]]) {
    assert.deepEqual(baseURLs({ webServer }), [undefined]);
  }
});

test('config settings that could change a result are rejected, and output settings are named', () => {
  const server = { command: 'node server.js', port: 5173 };
  assert.throws(() => load({ expect: { toMatchAriaSnapshot: { children: 'equal' } }, webServer: { ...server, ignoreHTTPSErrors: true } }),
    /settings: webServer\.ignoreHTTPSErrors\./);
  assert.deepEqual(load({ repeatEach: 1, maxFailures: 0, shard: null, failOnFlakyTests: false, tag: [], quiet: false, projects: [{ dependencies: [] }] }), []);
  assert.deepEqual(load({ reporter: 'coverage', outputDir: 'results', webServer: { ...server, stdout: 'pipe' },
    projects: [{ name: 'a', ignoreSnapshots: true }, { snapshotDir: 'b' }] }), ['reporter', 'webServer.stdout']);
  assert.deepEqual(load({ reporter: [['./cli.js', { name: 'html' }]] }), []);
});

test('snapshot CLI overrides preserve the default and distinguish all from changed', async () => {
  const { testArguments } = await import('../cli-test.js');
  const loaded = { config: { updateSnapshots: 'none', ignoreSnapshots: true, projects: [{ ignoreSnapshots: false }] }, root: process.cwd() };
  const fromArgs = (...args) => resolveConfig(loaded, testArguments(args).options.overrides);
  assert.equal(fromArgs().config.updateSnapshots, 'none');
  assert.equal(fromArgs().projects[0].project.ignoreSnapshots, false);
  for (const flag of ['--update-snapshots', '-u']) assert.equal(fromArgs(flag).config.updateSnapshots, 'all');
  assert.equal(fromArgs('-u', 'changed').config.updateSnapshots, 'changed');
  assert.equal(fromArgs('--update-snapshots=default').config.updateSnapshots, 'default');
  assert.equal(fromArgs('--ignore-snapshots').projects[0].project.ignoreSnapshots, true);
  assert.throws(() => fromArgs('--update-snapshots=invalid'), /--update-snapshots must be one of/);
  assert.throws(() => resolveConfig({ ...loaded, config: { updateSnapshots: 'invalid' } }), /updateSnapshots must be one of/);
});

test('config use sets custom fixture options, below later fixtures and test.use', async t => {
  const dir = await fixture(t, {
    'playwright.config.mjs': `
      const pattern = process.env.PATTERN ? /x/ : undefined;
      export default { use: { user: 'config', level: 1, pattern }, projects: [{ name: 'a', use: { user: 'project' } }] };
    `,
    'options.spec.mjs': `
      import assert from 'node:assert/strict';
      import { test as base } from 'bloodwright-core/test';
      const test = base.extend({
        user: ['default', { option: true }], level: [0, { option: true, scope: 'worker' }], other: ['default', { option: true }],
        greeting: async ({ user }, use) => use('hi ' + user),
      });
      test('config', ({ user, level, other, greeting }) => {
        assert.deepEqual([user, level, other, greeting], ['project', 1, 'default', 'hi project']);
      });
      test.extend({ user: async ({ user }, use) => use(user + '!') })('later fixture', ({ user }) => assert.equal(user, 'project!'));
      test.describe('suite', () => {
        test.use({ user: 'suite' });
        test('use', ({ greeting }) => assert.equal(greeting, 'hi suite'));
      });
    `,
  });
  for (const workers of ['1', '2']) assert.match((await run(dir, '--workers', workers)).stdout, /3 passed, 0 failed/);
  await exec(process.execPath, [cli, 'test', '--reporter', 'summary', '--workers', '2'], { cwd: dir, env: { ...process.env, PATTERN: '1' } });
});

test('use, context and launch options without an effect are rejected, or warn when they only change output', async t => {
  const check = use => load({ projects: [{ use }] });
  const rejected = { browserName: 'firefox', defaultBrowserType: 'webkit' };
  for (const [key, value] of Object.entries(rejected)) {
    assert.throws(() => check({ [key]: value }), new RegExp('settings: use\\.' + key + '\\.'));
  }
  assert.deepEqual(check({ contextOptions: { recordVideo: { dir: 'a' } } }), []);
  assert.doesNotThrow(() => checkContextOptions({ recordVideo: { dir: 'a' } }));
  assert.deepEqual(check({ browserName: 'chromium', actionTimeout: 0, trace: 'off', acceptDownloads: true, contextOptions: { bypassCSP: false } }), []);
  assert.deepEqual(check({ trace: 'on', screenshot: 'on', launchOptions: { tracesDir: 'a' } }), ['use.launchOptions.tracesDir']);

  const dir = await fixture(t, {
    'playwright.config.mjs': 'export default {};',
    'a.spec.mjs': `
      import { test } from '@playwright/test';
      test.use({ trace: 'on', browserName: 'chromium' });
      test('runs', () => {});
    `,
    'b.spec.mjs': `import { test } from '@playwright/test';\ntest.use({ browserName: 'firefox' });\ntest('never runs', () => {});`,
  });
  const { stdout, stderr } = await run(dir, 'a.spec.mjs');
  assert.match(stdout, /1 passed, 0 failed/);
  assert.doesNotMatch(stderr, /ignores this test\.use\(\) option: trace/);
  await assert.rejects(run(dir, 'b.spec.mjs'), /Unsupported lightweight runner fixture option: browserName/);
});

test('mixed browser projects run only Chromium projects and warn about the rest', async t => {
  const dir = await fixture(t, {
    'playwright.config.mjs': `
      import { devices } from '@playwright/test';
      export default { use: { defaultBrowserType: 'firefox' }, projects: [
        { name: 'chromium', use: { browserName: 'chromium' } },
        { name: 'firefox' },
        { name: 'webkit', use: devices['Desktop Safari'] },
        { name: 'chrome', use: { defaultBrowserType: 'chromium' } },
      ] };
    `,
    'browser.spec.mjs': `
      import assert from 'node:assert/strict';
      import { test } from '@playwright/test';
      test('uses Chromium', ({ browserName }, info) => {
        assert.equal(browserName, 'chromium');
        assert.ok(['chromium', 'chrome'].includes(info.project.name));
      });
    `,
  });
  const { stdout, stderr } = await run(dir);
  assert.match(stdout, /2 passed, 0 failed/);
  assert.match(stderr, /Skipping unsupported projects: "firefox" \(firefox\), "webkit" \(webkit\)\. Bloodwright only supports Chromium\/CDP browsers/);

  const selected = await run(dir, '--project=chromium');
  assert.match(selected.stdout, /1 passed, 0 failed/);
  assert.doesNotMatch(selected.stderr, /Skipping unsupported projects/);
});

test('a selection with only unsupported browser projects fails even with --pass-with-no-tests', async t => {
  const dir = await fixture(t, {
    'playwright.config.mjs': `export default { projects: [
      { name: 'chromium' },
      { name: 'firefox', use: { browserName: 'firefox', defaultBrowserType: 'chromium' } },
      { name: 'webkit', use: { browserName: 'webkit' } },
    ] };`,
    'unsupported.config.mjs': "export default { use: { browserName: 'webkit' } };",
  });
  for (const browser of ['firefox', 'webkit']) {
    await assert.rejects(run(dir, '--project=' + browser, '--pass-with-no-tests'), error =>
      error.code === 1 && error.stderr.includes('No supported projects to run: "' + browser + '" (' + browser
        + '). Bloodwright only supports Chromium/CDP browsers.'));
  }
  await assert.rejects(run(dir, '--config=unsupported.config.mjs', '--pass-with-no-tests'), error =>
    error.code === 1 && /No supported projects to run: \(unnamed project\) \(webkit\)/.test(error.stderr));
});

test('a Chromium project does not bypass a required unsupported setup', async t => {
  const dir = await fixture(t, {
    'playwright.config.mjs': `export default { projects: [
      { name: 'chromium', dependencies: ['setup'] },
      { name: 'setup', use: { browserName: 'firefox' } },
    ] };`,
    'browser.spec.mjs': "import { test } from '@playwright/test'; test('runs', () => {});",
  });
  await assert.rejects(run(dir, '--project=chromium'), error =>
    error.code === 1 && /require unsupported setup or teardown projects: "setup" \(firefox\)/.test(error.stderr));
  assert.match((await run(dir, '--project=chromium', '--no-deps')).stdout, /1 passed, 0 failed/);
});

test('use, context and launch options reach the browser', live, async t => {
  const dir = await fixture(t, {
    'playwright.config.mjs': `
      import { devices } from '@playwright/test';
      export default { projects: [
        { name: 'options', testMatch: /options/, use: {
          locale: 'de-DE', offline: true, viewport: { width: 400, height: 700 }, screen: { width: 410, height: 800 },
          contextOptions: { deviceScaleFactor: 2, hasTouch: true, locale: 'fr-FR' },
          launchOptions: { args: ['--user-agent=from-launch-args'] },
        } },
        { name: 'mobile', testMatch: /mobile/, use: devices['Pixel 5'] },
      ] };
    `,
    'options.spec.mjs': `
      import assert from 'node:assert/strict';
      import { test } from '@playwright/test';
      const read = () => ({ locale: navigator.language, number: (1.5).toLocaleString(), online: navigator.onLine, ratio: devicePixelRatio,
        touch: navigator.maxTouchPoints > 0, screen: [screen.width, screen.height] });
      const expected = { locale: 'de-DE', number: '1,5', online: false, ratio: 2, touch: true, screen: [410, 800] };
      test('fixtures', async ({ page, context }) => {
        assert.equal(await page.evaluate(() => navigator.userAgent), 'from-launch-args');
        assert.deepEqual(await page.evaluate(read), expected);
        assert.deepEqual(await (await context.newPage()).evaluate(read), expected);
        await page.setViewportSize({ width: 500, height: 600 });
        assert.deepEqual(await page.evaluate(() => [innerWidth, devicePixelRatio]), [500, 2]);
      });
      test.describe('suite', () => {
        test.use({ locale: 'en-GB', offline: false, deviceScaleFactor: 1, hasTouch: false, screen: undefined });
        test('overrides', async ({ page }) => {
          assert.deepEqual(await page.evaluate(read),
            { locale: 'en-GB', number: '1.5', online: true, ratio: 1, touch: false, screen: [410, 800] });
        });
      });
      test('own context', async ({ browser }) => {
        const context = await browser.newContext({ locale: 'es-ES', deviceScaleFactor: 3 });
        assert.deepEqual(await (await context.newPage()).evaluate(() => [navigator.language, devicePixelRatio]), ['es-ES', 3]);
        await context.close();
        await assert.rejects(browser.newPage({ recordVideo: {} }), /recordVideo\.dir/);
      });
    `,
    'mobile.spec.mjs': `
      import assert from 'node:assert/strict';
      import { devices, test } from '@playwright/test';
      test('device', async ({ page }) => {
        const device = devices['Pixel 5'];
        assert.deepEqual(await page.evaluate(() => [navigator.userAgent, devicePixelRatio, navigator.maxTouchPoints > 0,
          matchMedia('(pointer: coarse)').matches, screen.orientation.type]),
        [device.userAgent, device.deviceScaleFactor, true, true, 'portrait-primary']);
      });
    `,
  });
  for (const workers of ['1', '2']) assert.match((await run(dir, '--workers', workers, '--executable-path', chrome)).stdout, /4 passed, 0 failed/);
});

test('httpCredentials and navigationTimeout apply from config use and new contexts', live, async t => {
  const server = createServer((request, response) => {
    if (request.url === '/slow') return;
    const allowed = request.headers.authorization === 'Basic ' + Buffer.from('user:pass').toString('base64');
    response.writeHead(allowed ? 200 : 401, { 'www-authenticate': 'Basic realm="test"' }).end('body');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const baseURL = 'http://127.0.0.1:' + server.address().port;
  const dir = await fixture(t, {
    'playwright.config.mjs': `export default { use: { baseURL: '${baseURL}', httpCredentials: { username: 'user', password: 'pass' }, navigationTimeout: 300 } };`,
    'auth.spec.mjs': `
      import assert from 'node:assert/strict';
      import { test } from '@playwright/test';
      test('fixtures', async ({ page, request }) => {
        assert.equal((await page.goto('/')).status(), 200);
        assert.equal((await request.get('/')).status(), 200);
        await assert.rejects(page.goto('/slow'), { name: 'TimeoutError' });
      });
      test.describe('override', () => {
        test.use({ httpCredentials: { username: 'user', password: 'wrong' } });
        test('wrong password', async ({ page }) => { assert.equal((await page.goto('/')).status(), 401); });
      });
      test('new context', async ({ browser }) => {
        const context = await browser.newContext({ httpCredentials: { username: 'user', password: 'pass' } });
        assert.equal((await (await context.newPage()).goto('${baseURL}/')).status(), 200);
        await context.close();
      });
    `,
  });
  assert.match((await run(dir, '--executable-path', chrome)).stdout, /3 passed, 0 failed/);
});

test('ignoreHTTPSErrors opens a page with a self-signed certificate', live, async t => {
  const dir = await fixture(t, {
    'playwright.config.mjs': 'export default {};',
    'https.spec.mjs': `
      import assert from 'node:assert/strict';
      import { test } from '@playwright/test';
      test('rejected by default', async ({ page }) => { await assert.rejects(page.goto(process.env.ORIGIN), /ERR_CERT/); });
      test.describe('ignored', () => {
        test.use({ ignoreHTTPSErrors: true });
        test('loads', async ({ page, context }) => {
          await page.goto(process.env.ORIGIN);
          assert.equal(await page.title(), 'secure');
          assert.equal((await context.request.get(process.env.ORIGIN)).status(), 200);
        });
      });
      test('rejected again', async ({ page }) => { await assert.rejects(page.goto(process.env.ORIGIN), /ERR_CERT/); });
    `,
  });
  const [key, cert] = [join(dir, 'key.pem'), join(dir, 'cert.pem')];
  try {
    await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-keyout', key, '-out', cert]);
  } catch (error) {
    if (error.code === 'ENOENT') return t.skip('openssl is not installed');
    throw error;
  }
  const server = createSecureServer({ key: await readFile(key), cert: await readFile(cert) }, (_, res) => res.end('<title>secure</title>'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { stdout } = await exec(process.execPath, [cli, 'test', '--reporter', 'summary', '--executable-path', chrome],
    { cwd: dir, timeout: 30_000, env: { ...process.env, ORIGIN: 'https://localhost:' + server.address().port } });
  assert.match(stdout, /3 passed, 0 failed/);
});

test('baseURL fixture reflects config, project and suite use', async t => {
  const dir = await fixture(t, {
    'playwright.config.ts': `
      export default {
        use: { baseURL: 'http://config.example' },
        projects: [
          { name: 'default' },
          { name: 'override', use: { baseURL: 'http://project.example' } },
          { name: 'unset', use: { baseURL: undefined } },
        ],
      };
    `,
    'options.spec.ts': `
      import assert from 'node:assert/strict';
      import { test } from '@playwright/test';
      test('project', ({ baseURL }) => {
        assert.equal(baseURL, process.env.EXPECTED_BASE_URL);
      });
      test.describe('scoped', () => {
        test.use({ baseURL: 'http://suite.example' });
        test('overrides project', ({ baseURL }) => {
          assert.equal(baseURL, 'http://suite.example');
        });
        test.describe('unset', () => {
          test.use({ baseURL: undefined });
          test('restores the value from the config', ({ baseURL }) => {
            assert.equal(baseURL, process.env.EXPECTED_BASE_URL);
          });
        });
      });
    `,
  });
  for (const [project, expected] of [['default', 'http://config.example'], ['override', 'http://project.example'], ['unset', 'http://config.example']]) {
    const { stdout } = await exec(process.execPath, [cli, 'test', '--reporter', 'summary', '--project', project], {
      cwd: dir, timeout: 30_000, env: { ...process.env, EXPECTED_BASE_URL: expected },
    });
    assert.match(stdout, /3 passed, 0 failed, 0 skipped/);
  }
});

test('worker fixtures cannot depend on baseURL', async t => {
  const dir = await fixture(t, {
    'options.spec.ts': `
      import { test as base } from '@playwright/test';
      const test = base.extend({
        url: [async ({ baseURL }, use) => { await use(baseURL); }, { scope: 'worker' }],
      });
      test('uses a worker fixture', ({ url }) => {});
    `,
  });
  await assert.rejects(run(dir), error =>
    error.code === 1 && /Worker fixture cannot depend on test fixture: baseURL/.test(error.stderr));
});

test('built-in device and browser fixtures reflect effective use', async t => {
  const dir = await fixture(t, {
    'playwright.config.ts': `
      import { devices } from '@playwright/test';
      export default { projects: [{ name: 'default' }, { name: 'mobile', use: devices['Pixel 5'] }] };
    `,
    'options.spec.ts': `
      import assert from 'node:assert/strict';
      import { test } from '@playwright/test';
      test('project', ({ isMobile, browserName }) => {
        assert.deepEqual([isMobile, browserName], JSON.parse(process.env.EXPECTED_DEVICE));
      });
      test.describe('scoped', () => {
        test.use({ isMobile: false });
        test('overrides project', ({ isMobile, browserName }) => {
          assert.equal(isMobile, false);
          assert.equal(browserName, 'chromium');
        });
      });
    `,
  });
  for (const [project, expected] of [['default', [false, 'chromium']], ['mobile', [true, 'chromium']]]) {
    const { stdout } = await exec(process.execPath, [cli, 'test', '--reporter', 'summary', '--project', project], {
      cwd: dir, timeout: 30_000, env: { ...process.env, EXPECTED_DEVICE: JSON.stringify(expected) },
    });
    assert.match(stdout, /2 passed, 0 failed, 0 skipped/);
  }
});

test('context init scripts and offline settings apply to current and future pages', live, async t => {
  const { port } = await listen(t);
  const dir = await fixture(t, {
    'settings.spec.mjs': `
      import assert from 'node:assert/strict';
      import { test } from '@playwright/test';
      const url = 'http://127.0.0.1:${port}';
      test('current and future pages', async ({ browser, context, page }) => {
        await page.goto(url);
        await context.addInitScript(({ value }) => { globalThis.initialized = value; }, { value: 'context' });
        await context.addInitScript({ path: new URL('./init.txt', import.meta.url) });
        assert.equal(await page.evaluate(() => globalThis.initialized), undefined);
        await context.setOffline(true);
        assert.equal(await page.evaluate(() => navigator.onLine), false);
        const future = await context.newPage();
        assert.equal(await future.evaluate(() => navigator.onLine), false);
        await assert.rejects(future.goto(url), /INTERNET_DISCONNECTED/);

        const other = await browser.newContext({ extraHTTPHeaders: {} });
        const otherPage = await other.newPage();
        await otherPage.goto(url);
        assert.equal(await otherPage.evaluate(() => globalThis.initialized), undefined);
        assert.equal(await otherPage.evaluate(() => navigator.onLine), true);
        await other.close();
        await assert.rejects(other.setOffline(true), /context or browser has been closed/);
        await assert.rejects(other.addInitScript(''), /context or browser has been closed/);

        await context.setOffline(false);
        for (const tab of [page, future]) {
          await tab.goto(url);
          assert.deepEqual(await tab.evaluate(() => [globalThis.initialized, globalThis.fromFile, navigator.onLine]),
            ['context', true, true]);
        }
      });
      test('state does not leak', async ({ page }) => {
        await page.goto(url);
        assert.deepEqual(await page.evaluate(() => [typeof globalThis.initialized, navigator.onLine]), ['undefined', true]);
      });
    `,
    'init.txt': 'globalThis.fromFile = true;',
  });
  assert.match((await run(dir, '--executable-path', chrome)).stdout, /2 passed, 0 failed, 0 skipped/);
});

test('context grants Chromium permissions by origin without leaking to other contexts', live, async t => {
  const { port } = await listen(t);
  const dir = await fixture(t, {
    'permissions.spec.mjs': `
      import assert from 'node:assert/strict';
      import { test } from '@playwright/test';
      const url = 'http://127.0.0.1:${port}';
      const status = (page, name) => page.evaluate(async name => (await navigator.permissions.query({ name })).state, name);
      test('permissions', async ({ browser, context, page }) => {
        await context.grantPermissions([]);
        await context.grantPermissions(['clipboard-read'], { origin: url + '/path' });
        await context.grantPermissions(['clipboard-write'], { origin: url });
        await assert.rejects(context.grantPermissions(['unknown']), /Unknown permission: unknown/);
        await page.goto(url);
        assert.equal(await status(page, 'clipboard-read'), 'granted');
        assert.equal(await status(page, 'clipboard-write'), 'granted');
        const other = await browser.newContext();
        const tab = await other.newPage();
        await tab.goto(url);
        assert.notEqual(await status(tab, 'clipboard-read'), 'granted');
        await other.close();
        await assert.rejects(other.grantPermissions(['clipboard-read']), /context or browser has been closed/);
      });
    `,
  });
  assert.match((await run(dir, '--executable-path', chrome)).stdout, /1 passed, 0 failed, 0 skipped/);
});

test('a Playwright device descriptor can be spread into project use', live, async t => {
  const dir = await fixture(t, {
    'playwright.config.ts': `
      import { defineConfig, devices } from '@playwright/test';
      export default defineConfig({
        use: { viewport: { width: 640, height: 480 } },
        projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
      });
    `,
    'device.spec.ts': `
      import assert from 'node:assert/strict';
      import { devices, test } from '@playwright/test';
      test('device viewport', async ({ page }) => {
        const viewport = devices['Desktop Chrome'].viewport;
        assert.deepEqual(page.viewportSize(), viewport);
        assert.equal(await page.evaluate(() => innerWidth), viewport.width);
      });
    `,
  });
  const { stdout } = await run(dir, '--project', 'chromium', '--executable-path', chrome);
  assert.match(stdout, /1 passed, 0 failed, 0 skipped/);
});

test('timezone follows project, suite and explicit browser context options across pages and navigations', live, async t => {
  const dir = await fixture(t, {
    'playwright.config.mjs': `
      export default { projects: [{ name: 'chromium', use: { timezoneId: 'UTC' } }] };
    `,
    'timezone.spec.mjs': `
      import assert from 'node:assert/strict';
      import { test } from '@playwright/test';
      const zone = page => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
      test('project default', async ({ page }) => assert.equal(await zone(page), 'UTC'));
      test.describe('suite override', () => {
        test.use({ timezoneId: 'America/New_York' });
        for (const title of ['first suite page', 'same timezone on next test']) {
          test(title, async ({ page }) => {
            assert.equal(await zone(page), 'America/New_York');
            await page.goto('data:text/html,<p>navigation</p>');
            assert.equal(await zone(page), 'America/New_York');
          });
        }
        test('explicit context override', async ({ browser }) => {
          const context = await browser.newContext({ timezoneId: 'Asia/Tokyo' });
          try {
            assert.equal(await zone(await context.newPage()), 'Asia/Tokyo');
            assert.equal(await zone(await context.newPage()), 'Asia/Tokyo');
          } finally {
            await context.close();
          }
          const page = await browser.newPage({ timezoneId: 'UTC' });
          try { assert.equal(await zone(page), 'UTC'); }
          finally { await page.close(); }
        });
      });
      test('no timezone leak from suite', async ({ page }) => assert.equal(await zone(page), 'UTC'));
    `,
  });
  const { stdout } = await run(dir, '--project', 'chromium', '--executable-path', chrome);
  assert.match(stdout, /5 passed, 0 failed, 0 skipped/);
});

test('config discovery loads TypeScript, filters tests and applies project, fixture and CLI settings', live, async t => {
  const origin = 'https://config.invalid';
  const { server, port } = await listen(t);
  await new Promise(resolve => server.close(resolve));
  const dir = await fixture(t, {
    'playwright.config.ts': `
      import { defineConfig } from '@playwright/test';
      import { base } from './settings';
      export default defineConfig(base, {
        expect: { timeout: 50 },
        projects: [{ name: 'chromium', timeout: 1200, retries: 1, use: { viewport: { width: 555, height: 400 } } }],
      });
    `,
    'settings.ts': `
      enum Project { Chromium = 'chromium' }
      export const base = {
        testDir: 'specs', testMatch: '**/*.trial.ts', testIgnore: /ignored/,
        workers: '50%' as const, timeout: 2100, fullyParallel: true,
        grep: /smoke/, grepInvert: [/negative/],
        use: {
          baseURL: ${JSON.stringify(origin)}, headless: false, colorScheme: 'dark',
          viewport: { width: 410, height: 380 },
          storageState: 'auth.json', extraHTTPHeaders: { 'x-source': 'base' },
        },
        webServer: {
          command: 'node server.cjs', cwd: './web', env: { PORT: '${port}' },
          url: 'http://127.0.0.1:${port}/ready', timeout: 5000,
        },
        projects: [{ name: Project.Chromium, use: { extraHTTPHeaders: { 'x-source': 'project' } } },
          { name: 'other', testDir: './other' }],
      };
    `,
    'web/server.cjs': `
      require('node:fs').writeFileSync('pid', String(process.pid));
      require('node:http').createServer((req, res) => res.end('ready')).listen(+process.env.PORT, '127.0.0.1');
    `,
    'auth.json': JSON.stringify({ origins: [{ origin, localStorage: [{ name: 'role', value: 'config' }] }] }),
    'specs/wont-import.spec.ts': 'throw new Error("testMatch ignored")',
    'specs/ignored.trial.ts': 'throw new Error("testIgnore ignored")',
    'other/other.trial.ts': 'throw new Error("wrong project imported")',
    'specs/config.trial.ts': `
      import assert from 'node:assert/strict';
      import { test, expect } from '@playwright/test';
      test.use({ reducedMotion: 'reduce' });
      test('smoke rejected first attempt', async ({ page }, info) => {
        expect(info.timeout).toBe(1800);
        expect(await fetch('http://127.0.0.1:${port}/ready').then(r => r.text())).toBe('ready');
        await page.route('**/*', (route, request) => route.fulfill({
          contentType: 'text/html', body: '<!doctype html><p>' + request.headers()['x-source'] + '</p>',
        }));
        await page.goto('/nested');
        expect(page.url()).toBe(${JSON.stringify(origin + '/nested')});
        expect(await page.evaluate(() => innerWidth)).toBe(555);
        expect(await page.locator('p').textContent()).toBe('project');
        expect(await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches)).toBe(true);
        expect(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(true);
        expect(await page.evaluate(() => localStorage.getItem('role'))).toBe('config');
        await assert.rejects(expect.poll(() => 0).toBe(1), /Timeout \\d+ms exceeded/);
        expect(info.retry).toBe(1);
      });
      test('smoke independent', ({}, info) => expect(info.retry).toBe(0));
      test('smoke negative', () => { throw new Error('grepInvert ignored'); });
      test('excluded', () => { throw new Error('grep ignored'); });
    `,
  });
  const { stdout } = await run(dir, '--executable-path', chrome, '--headless', '--project', 'chromium', '--timeout', '1800', '--durations');
  assert.match(stdout, /PASS \[chromium\].*smoke rejected first attempt/);
  assert.match(stdout, /2 passed, 0 failed, 0 skipped/);
  const pid = Number(await readFile(join(dir, 'web/pid'), 'utf8'));
  await assert.rejects(fetch('http://127.0.0.1:' + port), /fetch failed/);
  assert.ok(pid > 0);
});

async function listen(t) {
  const server = createServer((req, res) => res.end('existing'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { server, port: server.address().port };
}

test('explicit CommonJS config supports defineConfig, project selection, reuse and empty/error results', async t => {
  const { port } = await listen(t);
  const dir = await fixture(t, {
    'playwright.config.mjs': 'throw new Error("used implicit config")',
    'config/custom.cjs': `
      const { defineConfig } = require('@playwright/test');
      const { devices } = require('@playwright/test');
      if (devices['Pixel 7'].defaultBrowserType !== 'chromium') throw new Error('Wrong device');
      module.exports = defineConfig({
        testDir: '../specs', forbidOnly: true,
        use: { ...devices['Pixel 7'] },
        webServer: [{ command: 'exit 42', port: ${port}, reuseExistingServer: true }],
        projects: [{ name: 'slow', grep: /nomatch/ },
          { name: 'fast', testDir: '../specs/fast' },
          { name: 'parallel', testDir: '../specs/parallel', retries: 1, fullyParallel: true, timeout: 1200 }],
      });
    `,
    'specs/fast/a.spec.mjs': "import { test } from '@playwright/test'; test('pass', () => {});",
    'specs/parallel/b.spec.mjs': `
      import assert from 'node:assert/strict';
      import { test } from '@playwright/test';
      test.beforeAll(({}, { workerIndex }) => console.log('hook worker ' + workerIndex));
      test('one', () => {});
      test('two', () => {});
      test.afterAll(({}, { retry }) => assert.equal(retry, 1));
    `,
  });
  const { stdout } = await run(dir, '-c', 'config/custom.cjs', '--project', 'fast');
  assert.match(stdout, /1 passed, 0 failed, 0 skipped/);
  assert.equal(await fetch('http://127.0.0.1:' + port).then(r => r.text()), 'existing');
  const multiple = await run(dir, 'specs', '-c', 'config/custom.cjs', '--project', 'fast', '--project', 'parallel', '--workers', '2');
  assert.match(multiple.stdout, /3 passed, 0 failed, 0 skipped/);
  assert.equal(new Set(multiple.stdout.match(/hook worker \d/g)).size, 4);
  await assert.rejects(run(dir, '-c', 'config/custom.cjs', '--project', 'missing'), /Project\(s\) "missing" not found/);
  await assert.rejects(run(dir, '-c', 'config/custom.cjs', '--project', 'slow'), /No tests found/);
  await writeFile(join(dir, 'specs/fast/a.spec.mjs'), "import { test } from '@playwright/test'; test.only('only', () => {});");
  await assert.rejects(run(dir, '-c', 'config/custom.cjs', '--project', 'fast'), /only are forbidden/);
});

test('reports a failed webServer and stops earlier servers', async t => {
  const { server, port } = await listen(t);
  await new Promise(resolve => server.close(resolve));
  const dir = await fixture(t, {
    'playwright.config.mjs': `
      export default { testDir: 'specs', webServer: [
        { command: 'node server.cjs', port: ${port} },
        { command: 'exit 42', url: 'http://127.0.0.1:${port}/missing' },
      ] };
    `,
    'server.cjs': `
      require('node:http').createServer((req, res) => {
        res.statusCode = req.url === '/missing' ? 404 : 200;
        res.end();
      }).listen(${port}, '127.0.0.1');
    `,
    'specs/a.spec.mjs': "import { test } from '@playwright/test'; test('pass', () => {});",
  });
  await assert.rejects(run(dir), /webServer exited with 42/);
  await assert.rejects(fetch('http://127.0.0.1:' + port), /fetch failed/);
});

test('webServer tolerates kill EPERM only for an exiting Darwin process group', {
  skip: process.platform === 'win32' && 'Requires POSIX process groups',
  timeout: 10_000,
}, async t => {
  const { server, port } = await listen(t);
  await new Promise(resolve => server.close(resolve));
  const dir = await fixture(t, {
    'server.cjs': `require('node:http').createServer((req, res) => res.end()).listen(${port}, '127.0.0.1');`,
  });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const kill = process.kill;
  const denial = Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
  for (const [os, remains] of [['darwin', false], ['darwin', true], ['linux', false]]) {
    const close = await startWebServers({ command: 'exec node server.cjs', port, timeout: 5000 }, dir,
      { signal: new AbortController().signal, cleanups: [] });
    const signals = [];
    const mockKill = t.mock.method(process, 'kill', (pid, signal) => {
      if (pid >= 0) return kill(pid, signal);
      if (signal === 0 && !remains) return kill(pid, signal);
      if (signal === 'SIGTERM') kill(pid, signal);
      signals.push(signal);
      if (signal === 'SIGTERM' && os !== 'darwin') return;
      throw denial;
    });
    Object.defineProperty(process, 'platform', { ...platform, value: os });
    try {
      if (os === 'darwin' && !remains) await close();
      else await assert.rejects(close(), error => error === denial);
    } finally {
      Object.defineProperty(process, 'platform', platform);
      mockKill.mock.restore();
    }
    assert.deepEqual(signals.filter(signal => signal !== 0), ['SIGTERM', 'SIGKILL']);
    await assert.rejects(fetch('http://127.0.0.1:' + port), /fetch failed/);
  }
});
