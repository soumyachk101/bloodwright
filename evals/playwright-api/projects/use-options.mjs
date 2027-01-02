import assert from 'node:assert/strict';
import { C, T, art, bad, ok } from '../lib/project.mjs';

const J = (js) =>
  `test('x', async ({ page, context, browser }) => { await page.goto(process.env.S + '/a'); log('v=' + JSON.stringify(await page.evaluate(${js}))); });`;
const U = (k, v, js, want) => C('UseOption.' + k, J(js), ok('v=' + want), { use: { [k]: v } });
const mm = (q) => `() => matchMedia('${q}').matches`;
U('viewport', { width: 400, height: 300 }, '() => innerWidth', '400');
U('colorScheme', 'dark', mm('(prefers-color-scheme: dark)'), 'true');
U('contrast', 'more', mm('(prefers-contrast: more)'), 'true');
U('reducedMotion', 'reduce', mm('(prefers-reduced-motion: reduce)'), 'true');
U('forcedColors', 'active', mm('(forced-colors: active)'), 'true');
U('deviceScaleFactor', 2, '() => devicePixelRatio', '2');
U('locale', 'de-DE', '() => navigator.language', '"de-DE"');
U('timezoneId', 'Asia/Tokyo', '() => Intl.DateTimeFormat().resolvedOptions().timeZone', '"Asia/Tokyo"');
U('userAgent', 'UA', '() => navigator.userAgent', '"UA"');
U('hasTouch', true, '() => navigator.maxTouchPoints > 0', 'true');
U(
  'permissions',
  ['geolocation'],
  `async () => (await navigator.permissions.query({ name: 'geolocation' })).state`,
  '"granted"',
);
U('screen', { width: 999, height: 800 }, '() => screen.width', '999');
U('contextOptions', { reducedMotion: 'reduce' }, mm('(prefers-reduced-motion: reduce)'), 'true');
U('headless', true, '() => 1', '1');
U('defaultBrowserType', 'chromium', '() => 1', '1');
U(
  'storageState',
  {
    cookies: [
      {
        name: 'c',
        value: '1',
        domain: 'localhost',
        path: '/',
        expires: -1,
        httpOnly: false,
        secure: false,
        sameSite: 'Lax',
      },
    ],
    origins: [],
  },
  '() => document.cookie',
  '"c=1"',
);
C(
  'UseOption.geolocation',
  J(`() => new Promise(r => navigator.geolocation.getCurrentPosition(p => r(p.coords.latitude)))`),
  ok('v=5'),
  { use: { geolocation: { latitude: 5, longitude: 5 }, permissions: ['geolocation'] } },
);
C(
  'UseOption.baseURL',
  `test('x', async ({ page }) => { await page.goto('/a'); log('v' + await page.title()); });`,
  ok('vA'),
  { useS: 1 },
);
C(
  'UseOption.extraHTTPHeaders',
  `test('x', async ({ page }) => { log(await (await page.goto(process.env.S + '/echo')).text()); });`,
  ok('"x-u":"1"'),
  { use: { extraHTTPHeaders: { 'x-u': '1' } } },
);
C(
  'UseOption.httpCredentials',
  `test('x', async ({ page }) => { log('s' + (await page.goto(process.env.S + '/auth')).status()); });`,
  ok('s200'),
  { use: { httpCredentials: { username: 'u', password: 'p' } } },
);
C(
  'UseOption.offline',
  `test('x', async ({ page }) => { await page.goto(process.env.S + '/a').catch(() => log('off')); });`,
  ok('off'),
  { use: { offline: true } },
);
C(
  'UseOption.javaScriptEnabled',
  `test('x', async ({ page }) => { await page.goto(process.env.S + '/cov'); log('v' + await page.evaluate(() => window.fromUrl)); });`,
  ok('vundefined'),
  { use: { javaScriptEnabled: false } },
);
C(
  'UseOption.testIdAttribute',
  `test('x', async ({ page }) => { await page.setContent('<p data-q=z>k</p>'); log('n' + await page.getByTestId('z').count()); });`,
  ok('n1'),
  { use: { testIdAttribute: 'data-q' } },
);
C(
  'UseOption.actionTimeout',
  `test('x', async ({ page }) => { const t = Date.now(); await page.locator('z').click().catch(() => {}); log('q' + (Date.now() - t < 3000)); });`,
  ok('qtrue'),
  { use: { actionTimeout: 200 } },
);
C(
  'UseOption.navigationTimeout',
  `test('x', async ({ page }) => { const t = Date.now(); await page.goto(process.env.S + '/slow?ms=5000').catch(() => {}); log('q' + (Date.now() - t < 3000)); });`,
  ok('qtrue'),
  { use: { navigationTimeout: 200 } },
);
for (const [k, v, e] of [
  ['screenshot', 'only-on-failure', '.png'],
  ['trace', 'retain-on-failure', 'trace.zip'],
  ['video', 'on', '.webm'],
])
  C(
    'UseOption.' + k,
    `test('x', async ({ page }) => { await page.setContent('<p>1'); log('k'); await page.waitForTimeout(200); throw 1; });`,
    (r) => {
      bad('k')(r);
      art(e)(r);
    },
    { use: { [k]: v } },
  );

/** A test with browser fixtures and one `use` option. */
const E = (k, value, body, check, options = {}) =>
  C('UseOption.' + k, `test('x', async ({ page, context, browser }) => { ${body} });`, check, {
    use: { [k]: value },
    ...options,
  });
const title = (url) => `await page.goto(${url}); log('title ' + await page.title());`;
E(
  'bypassCSP',
  true,
  `await page.goto(process.env.S + '/csp'); log('v' + await page.evaluate(() => { const s = document.createElement('script'); s.textContent = 'window.z = 1'; document.head.append(s); return window.z; }));`,
  ok('v1'),
);
E('ignoreHTTPSErrors', true, title(`process.env.TLS + '/a'`), ok('title A'));
E(
  'acceptDownloads',
  false,
  `await page.setContent('<a href="' + process.env.S + '/download">d</a>'); const [d] = await Promise.all([page.waitForEvent('download'), page.click('a')]); log(await d.path().then(() => 'saved', () => 'refused'));`,
  ok('refused'),
);
E(
  'serviceWorkers',
  'block',
  `await page.goto(process.env.S + '/a'); log('count ' + await page.evaluate(async () => { await navigator.serviceWorker.register('/sw.js').catch(() => {}); return (await navigator.serviceWorker.getRegistrations()).length; }));`,
  ok('count 0'),
);
E(
  'locateOnlyVisible',
  true,
  `await page.setContent('<p>1</p><p hidden>2</p>'); log('n' + await page.locator('p').count());`,
  ok('n1'),
);
E(
  'isMobile',
  true,
  `await page.goto(process.env.S + '/a'); log('w' + await page.evaluate(() => innerWidth));`,
  ok('w980'),
  {
    use: { isMobile: true, viewport: { width: 400, height: 600 } },
  },
);
C('UseOption.isMobile#fixture', `test('x', ({ isMobile }) => log('v' + isMobile));`, ok('vtrue'), {
  use: { isMobile: true },
});
E(
  'launchOptions',
  { args: ['--user-agent=ZZ'] },
  `log('ua ' + await page.evaluate(() => navigator.userAgent));`,
  ok('ua ZZ'),
);
E('proxy', { server: 'S' }, title(`'http://nowhere.test/a'`), ok('title A'), { useS: 'proxy' });
// The same browser target serves both tests only when the context is reused.
C(
  'UseOption.reuseContext',
  ['a', 'b']
    .map(
      (name) =>
        `test('${name}', async ({ page, context }) => { const session = await context.newCDPSession(page); log((await session.send('Target.getTargetInfo')).targetInfo.targetId); await context.addInitScript(() => {}); await page.setViewportSize({ width: 300, height: 300 }); await context.newPage(); });`,
    )
    .join('\n'),
  (r) => {
    ok()(r);
    const [first, second] = r.log.split('\n');
    assert(first && first === second, 'each test got its own page');
  },
  { use: { reuseContext: true } },
);
// Bloodwright clears these between tests on purpose, so this keeps the option at partial. See "Intended differences".
C(
  'UseOption.reuseContext#carries-permissions-offline-and-headers',
  `test('a', async ({ page, context }) => { await context.grantPermissions(['geolocation']); await context.setExtraHTTPHeaders({ 'x-left': '1' }); await context.setOffline(true); });
test('b', async ({ page, context }) => { log('offline ' + await page.evaluate(() => !navigator.onLine)); await context.setOffline(false); const response = await page.goto(process.env.S + '/a'); log('header ' + (await response.request().allHeaders())['x-left']); log('geolocation ' + await page.evaluate(async () => (await navigator.permissions.query({ name: 'geolocation' })).state)); });`,
  ok('offline true', 'header 1', 'geolocation granted'),
  { use: { reuseContext: true } },
);
E(
  'clientCertificates',
  [],
  `await page.goto(process.env.MTLS + '/certificate'); log('cert ' + await page.locator('body').innerText());`,
  ok('cert client'),
  {
    use: { ignoreHTTPSErrors: true },
    useS: 'clientCertificates',
  },
);
// These settings need another browser or server, so the run must fail instead of using the given Chromium.
const refused = (r) => {
  assert.notEqual(r.code, 0, 'the run passed');
  assert(!/does not support|ignores these/i.test(r.out), 'the option itself was rejected');
  assert(!r.log.includes('Chrome'), 'the test ran in Chromium');
};
const userAgent = 'log(await page.evaluate(() => navigator.userAgent));';
E('channel', 'no-such-channel', userAgent, refused, { noBrowser: true });
E('browserName', 'firefox', userAgent, refused, { noBrowser: true });
E('connectOptions', { wsEndpoint: 'ws://localhost:1/' }, userAgent, refused);
