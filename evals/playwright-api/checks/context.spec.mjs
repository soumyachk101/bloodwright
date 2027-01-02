import { P, assert, executablePath, quick, pw, tmp, fs, seen } from '../lib/probe.mjs';
const J = async (r) => JSON.parse(await r.text());
const X = (n, fn) => P('BrowserContext.' + n, fn);
const B = (n, fn) => P('Browser.' + n, fn);
const ck = (S) => ({ name: 'c', value: '1', url: S });
X('addCookies', async ({ context, page, S }) => {
  await context.addCookies([ck(S)]);
  await page.goto(S + '/a');
  assert.equal(await page.evaluate(() => document.cookie), 'c=1');
});
X('cookies', async ({ context, S }) => {
  await context.addCookies([ck(S), { name: 'z', value: '1', domain: 'x.test', path: '/' }]);
  assert.equal((await context.cookies()).length, 2);
  assert.equal((await context.cookies(S)).length, 1);
});
X('clearCookies', async ({ context, S }) => {
  await context.addCookies([ck(S)]);
  await context.clearCookies();
  assert.equal((await context.cookies()).length, 0);
});
X('clearCookies#filter', async ({ context, S }) => {
  await context.addCookies([ck(S), { ...ck(S), name: 'd' }]);
  await context.clearCookies({ name: 'c' });
  assert.equal((await context.cookies())[0].name, 'd');
});
X('grantPermissions', async ({ context, page, S }) => {
  await context.grantPermissions(['geolocation'], { origin: S });
  await page.goto(S + '/a');
  assert.equal(
    await page.evaluate(async () => (await navigator.permissions.query({ name: 'geolocation' })).state),
    'granted',
  );
});
X('clearPermissions', async ({ context, page, S }) => {
  await context.grantPermissions(['geolocation']);
  await context.clearPermissions();
});
X('setGeolocation', async ({ context, page, S }) => {
  await context.grantPermissions(['geolocation']);
  await context.setGeolocation({ latitude: 10, longitude: 20 });
  await page.goto(S + '/a');
  assert.equal(
    await page.evaluate(
      () => new Promise((r, j) => navigator.geolocation.getCurrentPosition((p) => r(p.coords.latitude), j)),
    ),
    10,
  );
});
X('setOffline', async ({ context, page, S }) => {
  await page.goto(S + '/a');
  await context.setOffline(true);
  await assert.rejects(page.goto(S + '/b'));
  await context.setOffline(false);
  await page.goto(S + '/b');
});
X('setExtraHTTPHeaders', async ({ context, page, S }) => {
  await context.setExtraHTTPHeaders({ 'x-c': '2' });
  assert.equal((await J(await page.goto(S + '/echo'))).headers['x-c'], '2');
});
X('setHTTPCredentials', async ({ context, page, S }) => {
  await context.setHTTPCredentials({ username: 'u', password: 'p' });
  assert.equal((await page.goto(S + '/auth')).status(), 200);
});
X('setDefaultTimeout', async ({ context, page }) => {
  context.setDefaultTimeout(200);
  await quick(page.locator('z').click());
});
X('setDefaultNavigationTimeout', async ({ context, page, S }) => {
  context.setDefaultNavigationTimeout(200);
  await quick(page.goto(S + '/slow?ms=4000'));
});
X('addInitScript', async ({ context, S }) => {
  await context.addInitScript(() => {
    window.w = 1;
  });
  const p = await context.newPage();
  await p.goto(S + '/a');
  assert.equal(await p.evaluate(() => window.w), 1);
});
X('exposeFunction', async ({ context, S }) => {
  await context.exposeFunction('dbl', (x) => x * 2);
  const p = await context.newPage();
  await p.goto(S + '/a');
  assert.equal(await p.evaluate(() => window.dbl(4)), 8);
});
X('exposeBinding', async ({ context }) => {
  await context.exposeBinding('who', (s, x) => x);
  const p = await context.newPage();
  assert.equal(await p.evaluate(() => window.who(4)), 4);
});
X('newPage', async ({ context }) => {
  const p = await context.newPage();
  assert.equal(p.url(), 'about:blank');
});
X('pages', async ({ context, page }) => {
  await context.newPage();
  assert.equal(context.pages().length, 2);
});
X('browser', ({ context, browser }) => assert.equal(context.browser(), browser));
X('close', async ({ browser }) => {
  const c = await browser.newContext();
  let n = 0;
  c.on('close', () => n++);
  await c.newPage();
  await c.close();
  assert.equal(n, 1);
});
X('isClosed', async ({ browser }) => {
  const c = await browser.newContext();
  assert.equal(c.isClosed(), false);
  await c.close();
  assert.equal(c.isClosed(), true);
});
X('newCDPSession', async ({ context, page }) => {
  const s = await context.newCDPSession(page);
  assert((await s.send('Runtime.evaluate', { expression: '1+1' })).result.value === 2);
});
P('CDPSession.send', async ({ context, page }) => {
  const s = await context.newCDPSession(page);
  assert.equal((await s.send('Runtime.evaluate', { expression: '2' })).result.value, 2);
});
P('CDPSession.event:T', async ({ context, page, S }) => {
  const s = await context.newCDPSession(page);
  await s.send('Network.enable');
  let n = 0;
  s.on('Network.requestWillBeSent', () => n++);
  await page.goto(S + '/a');
  assert(n);
});
P('CDPSession.detach', async ({ context, page }) => {
  const s = await context.newCDPSession(page);
  await s.detach();
  await assert.rejects(s.send('Runtime.evaluate', { expression: '2' }));
});
X('serviceWorkers', async ({ context, page, S }) => {
  const e = context.waitForEvent('serviceworker');
  await page.goto(S + '/sw');
  await e;
  assert.equal(context.serviceWorkers().length, 1);
});
X('backgroundPages', ({ context }) => assert.deepEqual(context.backgroundPages(), []));
X('storageState', async ({ context, page, S }) => {
  await context.addCookies([ck(S)]);
  await page.goto(S + '/a');
  await page.evaluate(() => localStorage.setItem('k', 'v'));
  const p = tmp('s.json');
  const s = await context.storageState({ path: p });
  assert.equal(s.cookies.length, 1);
  assert.equal(s.origins[0].localStorage[0].value, 'v');
  assert(fs.existsSync(p));
});
X('storageState#indexedDB', async ({ context, page, S }) => {
  await page.goto(S + '/a');
  await page.evaluate(
    () =>
      new Promise((r) => {
        const q = indexedDB.open('d', 1);
        q.onupgradeneeded = () => q.result.createObjectStore('s').put(1, 'k');
        q.onsuccess = () => {
          q.result.close();
          r();
        };
      }),
  );
  const s = await context.storageState({ indexedDB: true });
  assert.equal(s.origins[0].indexedDB.length, 1);
});
X('setStorageState', async ({ context, page, S }) => {
  await context.setStorageState({ cookies: [], origins: [{ origin: S, localStorage: [{ name: 'k', value: 'v' }] }] });
  await page.goto(S + '/a');
  assert.equal(await page.evaluate(() => localStorage.k), 'v');
});
X('waitForEvent', async ({ context }) => {
  const [p] = await Promise.all([context.waitForEvent('page'), context.newPage()]);
  assert(p);
});
X('[Symbol.asyncDispose]', async ({ browser }) => {
  const c = await browser.newContext();
  await c[Symbol.asyncDispose]();
});
for (const [e, go] of Object.entries({
  page: (c) => c.newPage(),
  console: async (c, p) => p.evaluate(() => console.log(1)),
  dialog: async (c, p) =>
    p.evaluate(() => {
      setTimeout(() => alert(1));
    }),
  request: (c, p, S) => p.goto(S + '/a'),
  response: (c, p, S) => p.goto(S + '/a'),
  requestfinished: (c, p, S) => p.goto(S + '/a'),
  requestfailed: (c, p, S) => p.goto(S + '/fail').catch(() => {}),
  weberror: (c, p) =>
    p.evaluate(() => {
      setTimeout(() => {
        throw new Error('x');
      });
    }),
  serviceworker: (c, p, S) => p.goto(S + '/sw'),
  download: (c, p, S) => p.goto(S + '/download').catch(() => {}),
  pageclose: (c, p) => p.close(),
  pageload: (c, p, S) => p.goto(S + '/a'),
  framenavigated: (c, p, S) => p.goto(S + '/a'),
  frameattached: (c, p, S) => p.goto(S + '/frame'),
  framedetached: async (c, p, S) => {
    await p.goto(S + '/frame');
    await p.evaluate(() => document.getElementById('kid').remove());
  },
}))
  X('event:' + e, async ({ browser, S }) => {
    const c = await browser.newContext(),
      p = await c.newPage();
    let n = 0;
    c.on(e, (d) => {
      n++;
      if (e === 'dialog') d.accept();
    });
    await go(c, p, S);
    for (let i = 0; i < 30 && !n; i++) await new Promise((r) => setTimeout(r, 50));
    assert(n, 'no event');
    await c.close();
  });
X('event:dialogclosed', async ({ context, page }) => {
  let n = 0;
  context.on('dialogclosed', () => n++);
  page.on('dialog', (d) => d.accept());
  await page.evaluate(() => alert(1));
  await page.waitForTimeout(100);
  assert(n);
});
const WE = (n, f) =>
  P('WebError.' + n, async ({ context, page }) => {
    const [w] = await Promise.all([
      context.waitForEvent('weberror'),
      page.evaluate(() => {
        setTimeout(() => {
          throw new Error('x');
        });
      }),
    ]);
    f(w, page);
  });
WE('error', (w) => assert.equal(w.error().message, 'x'));
WE('page', (w, p) => assert.equal(w.page(), p));
WE('location', (w) => assert(w.location()));
// context options
const O = (k, opts, fn) =>
  P('BrowserContextOptions.' + k, async (o) => {
    const { browser, S, TLS } = o;
    const c = await browser.newContext(typeof opts === 'function' ? opts(o) : opts);
    try {
      const p = await c.newPage();
      await fn(p, { ...o, c });
    } finally {
      await c.close();
    }
  });
O('acceptDownloads', { acceptDownloads: false }, async (p, { S }) => {
  const [d] = await Promise.all([p.waitForEvent('download'), p.goto(S + '/download').catch(() => {})]);
  assert(await d.failure());
});
O(
  'baseURL',
  (o) => ({ baseURL: o.S }),
  async (p) => assert.equal((await p.goto('/a')).status(), 200),
);
O('bypassCSP', { bypassCSP: true }, async (p, { S }) => {
  await p.goto(S + '/csp');
  await p.addScriptTag({ content: 'window.q=1' });
  assert.equal(await p.evaluate(() => window.q), 1);
});
O('colorScheme', { colorScheme: 'dark' }, async (p) =>
  assert(await p.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches)),
);
O('contrast', { contrast: 'more' }, async (p) =>
  assert(await p.evaluate(() => matchMedia('(prefers-contrast: more)').matches)),
);
O('forcedColors', { forcedColors: 'active' }, async (p) =>
  assert(await p.evaluate(() => matchMedia('(forced-colors: active)').matches)),
);
O('reducedMotion', { reducedMotion: 'reduce' }, async (p) =>
  assert(await p.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)),
);
O('deviceScaleFactor', { deviceScaleFactor: 3 }, async (p) =>
  assert.equal(await p.evaluate(() => devicePixelRatio), 3),
);
O('extraHTTPHeaders', { extraHTTPHeaders: { 'x-q': '1' } }, async (p, { S }) =>
  assert.equal((await J(await p.goto(S + '/echo'))).headers['x-q'], '1'),
);
O('geolocation', { geolocation: { latitude: 7, longitude: 8 }, permissions: ['geolocation'] }, async (p, { S }) => {
  await p.goto(S + '/a');
  assert.equal(
    await p.evaluate(
      () => new Promise((r, j) => navigator.geolocation.getCurrentPosition((p) => r(p.coords.latitude), j)),
    ),
    7,
  );
});
O('hasTouch', { hasTouch: true }, async (p) => assert(await p.evaluate(() => navigator.maxTouchPoints > 0)));
O('httpCredentials', { httpCredentials: { username: 'u', password: 'p' } }, async (p, { S }) =>
  assert.equal((await p.goto(S + '/auth')).status(), 200),
);
O('ignoreHTTPSErrors', { ignoreHTTPSErrors: true }, async (p, { TLS }) =>
  assert.equal((await p.goto(TLS + '/a')).status(), 200),
);
O('isMobile', { isMobile: true, viewport: { width: 300, height: 500 } }, async (p, { S }) => {
  await p.goto(S + '/a');
  assert((await p.evaluate(() => innerWidth)) > 300);
});
O('javaScriptEnabled', { javaScriptEnabled: false }, async (p, { S }) => {
  await p.goto(S + '/cov');
  assert.equal(await p.evaluate(() => window.fromUrl), undefined);
});
O('locale', { locale: 'de-DE' }, async (p) => {
  assert.equal(await p.evaluate(() => navigator.language), 'de-DE');
  assert.equal(await p.evaluate(() => (1.5).toLocaleString()), '1,5');
});
O('locateOnlyVisible', { locateOnlyVisible: true }, async (p) => {
  await p.setContent('<p hidden>1</p><p>2</p>');
  assert.equal(await p.locator('p').count(), 1);
});
O('offline', { offline: true }, async (p, { S }) => {
  await assert.rejects(p.goto(S + '/a'), /INTERNET_DISCONNECTED/);
});
O('permissions', { permissions: ['geolocation'] }, async (p, { S }) => {
  await p.goto(S + '/a');
  assert.equal(
    await p.evaluate(async () => (await navigator.permissions.query({ name: 'geolocation' })).state),
    'granted',
  );
});
O(
  'proxy',
  (o) => ({ proxy: { server: o.S, bypass: '<-loopback>' } }),
  async (p) => {
    const r = await p.goto('http://nowhere.test/a');
    assert.equal(r.status(), 200);
  },
);
const har = tmp('a.har');
P('BrowserContextOptions.recordHar', async ({ browser, S }) => {
  const c = await browser.newContext({ recordHar: { path: har } });
  await (await c.newPage()).goto(S + '/a');
  await c.close();
  assert(JSON.parse(fs.readFileSync(har)).log.entries.length);
});
P('BrowserContextOptions.recordVideo', async ({ browser }) => {
  const c = await browser.newContext({ recordVideo: { dir: tmp('v') } });
  const p = await c.newPage();
  await p.waitForTimeout(200);
  await c.close();
  assert(fs.existsSync(await p.video().path()));
});
for (const m of ['path', 'saveAs', 'delete'])
  P('Video.' + m, async ({ browser }) => {
    const c = await browser.newContext({ recordVideo: { dir: tmp('v') } });
    const p = await c.newPage();
    await p.waitForTimeout(100);
    await c.close();
    await p.video()[m](...(m === 'saveAs' ? [tmp('s.webm')] : []));
  });
O('screen', { screen: { width: 900, height: 800 }, viewport: { width: 500, height: 400 } }, async (p) =>
  assert.equal(await p.evaluate(() => screen.width), 900),
);
O('serviceWorkers', { serviceWorkers: 'block' }, async (p, { S, c }) => {
  await p.goto(S + '/sw');
  await p.waitForTimeout(200);
  assert.equal(c.serviceWorkers().length, 0);
  assert.equal(seen.filter((h) => h.url === '/sw.js').length, 0);
});
O(
  'storageState',
  (o) => ({
    storageState: {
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
      origins: [{ origin: o.S, localStorage: [{ name: 'k', value: 'v' }] }],
    },
  }),
  async (p, { S }) => {
    await p.goto(S + '/a');
    assert.equal(await p.evaluate(() => localStorage.k + document.cookie), 'vc=1');
  },
);
P('BrowserContextOptions.storageState#path', async ({ browser, S }) => {
  const f = tmp('st.json');
  fs.writeFileSync(
    f,
    JSON.stringify({ cookies: [], origins: [{ origin: S, localStorage: [{ name: 'k', value: 'v' }] }] }),
  );
  const c = await browser.newContext({ storageState: f });
  const p = await c.newPage();
  await p.goto(S + '/a');
  assert.equal(await p.evaluate(() => localStorage.k), 'v');
  await c.close();
});
O('strictSelectors', { strictSelectors: true }, async (p) => {
  await p.setContent('<p>1<p>2');
  await assert.rejects(p.textContent('p'), /strict/i);
});
O('timezoneId', { timezoneId: 'Asia/Tokyo' }, async (p) =>
  assert.equal(await p.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone), 'Asia/Tokyo'),
);
O('userAgent', { userAgent: 'UA1' }, async (p, { S }) => {
  assert.equal((await J(await p.goto(S + '/echo'))).headers['user-agent'], 'UA1');
  assert.equal(await p.evaluate(() => navigator.userAgent), 'UA1');
});
O('viewport', { viewport: { width: 333, height: 222 } }, async (p) =>
  assert.equal(await p.evaluate(() => innerWidth), 333),
);
O('viewport#null', { viewport: null }, async (p) => assert.equal(p.viewportSize(), null));
O(
  'clientCertificates',
  (o) => ({
    clientCertificates: [
      {
        origin: o.MTLS,
        certPath: process.env.CONFORMANCE_CERTIFICATES + '/cert.pem',
        keyPath: process.env.CONFORMANCE_CERTIFICATES + '/key.pem',
      },
    ],
    ignoreHTTPSErrors: true,
  }),
  async (p, { MTLS }) => assert.match(await (await p.goto(MTLS + '/certificate')).text(), /client/),
);
P('BrowserContextOptions.logger', async ({ browser }) => {
  let lines = 0;
  const c = await browser.newContext({ logger: { isEnabled: () => true, log: () => lines++ } });
  await (await c.newPage()).setContent('<p>1');
  await c.close();
  assert(lines > 0);
});
P('DeviceDescriptor.spread', async ({ browser }) => {
  const c = await browser.newContext({ ...pw.devices['iPhone 13'] });
  const p = await c.newPage();
  assert.match(await p.evaluate(() => navigator.userAgent), /iPhone/);
  assert.equal(await p.evaluate(() => devicePixelRatio), 3);
  await c.close();
});
P('devices.catalog', () => assert(Object.keys(pw.devices).length > 100));
// browser
B('newContext', async ({ browser }) => {
  const c = await browser.newContext();
  await c.newPage();
  await c.close();
});
B('newPage', async ({ browser }) => {
  const p = await browser.newPage();
  await p.close();
});
B('contexts', ({ browser, context }) => assert(browser.contexts().includes(context)));
B('isConnected', ({ browser }) => assert.equal(browser.isConnected(), true));
B('version', ({ browser }) => assert.match(browser.version(), /^\d+\./));
B('browserType', ({ browser }) => assert.equal(browser.browserType().name(), 'chromium'));
B('newBrowserCDPSession', async ({ browser }) =>
  assert((await (await browser.newBrowserCDPSession()).send('Browser.getVersion')).product),
);
B('event:context', async ({ browser }) => {
  let n = 0;
  browser.on('context', () => n++);
  await (await browser.newContext()).close();
  assert(n);
});
B('startTracing', async ({ browser, page }) => {
  await browser.startTracing(page);
  await browser.stopTracing();
});
B('stopTracing', async ({ browser, page }) => {
  await browser.startTracing(page);
  assert((await browser.stopTracing()).length);
});
B('close', async () => {
  const b = await pw.chromium.launch({ executablePath });
  await b.close();
  assert.equal(b.isConnected(), false);
});
B('event:disconnected', async () => {
  const b = await pw.chromium.launch({ executablePath });
  let n = 0;
  b.on('disconnected', () => n++);
  await b.close();
  assert(n);
});
const T = (n, fn) => P('BrowserType.' + n, fn);
T('launch', async () => {
  const b = await pw.chromium.launch({ executablePath });
  const p = await b.newPage();
  assert.equal(await p.evaluate(() => 1), 1);
  await b.close();
});
T('launchPersistentContext', async () => {
  const c = await pw.chromium.launchPersistentContext(tmp('prof'), { executablePath });
  assert(c.pages().length);
  await c.close();
});
T('launchServer', async () => {
  const s = await pw.chromium.launchServer({ executablePath });
  assert.match(s.wsEndpoint(), /^ws/);
  await s.close();
});
T('connect', async () => {
  const s = await pw.chromium.launchServer({ executablePath });
  const b = await pw.chromium.connect(s.wsEndpoint());
  await b.newPage();
  await b.close();
  await s.close();
});
T('connectOverCDP', async () => {
  const { spawn } = await import('node:child_process');
  const d = tmp('p');
  const c = spawn(executablePath, [
    '--headless=new',
    '--no-sandbox',
    '--remote-debugging-port=0',
    '--user-data-dir=' + d,
  ]);
  try {
    const ep = await new Promise((r) =>
      c.stderr.on('data', (x) => {
        const m = /ws:\/\/\S+/.exec(x);
        if (m) r(m[0]);
      }),
    );
    const b = await pw.chromium.connectOverCDP(ep);
    await (await b.newContext()).newPage();
    await b.close();
  } finally {
    c.kill('SIGKILL');
  }
});
T('name', () => assert.equal(pw.chromium.name(), 'chromium'));
T('executablePath', () => assert.equal(typeof pw.chromium.executablePath(), 'string'));
for (const [k, v] of Object.entries({
  args: ['--lang=fr'],
  headless: true,
  timeout: 20000,
  slowMo: 5,
  chromiumSandbox: false,
  env: { ...process.env },
  downloadsPath: tmp('d'),
  ignoreDefaultArgs: ['--mute-audio'],
  channel: 'chromium',
  proxy: { server: 'http://localhost:1' },
  tracesDir: tmp('t'),
  artifactsDir: tmp('ar'),
  handleSIGINT: false,
  handleSIGTERM: false,
  handleSIGHUP: false,
  logger: { isEnabled: () => false, log() {} },
}))
  P('LaunchOptions.' + k, async () => {
    const b = await pw.chromium.launch({ executablePath, [k]: v });
    await (await b.newPage()).evaluate(() => 1);
    await b.close();
  });
for (const b of ['firefox', 'webkit']) P('(export).' + b, () => assert.equal(pw[b].name(), b));
P('(export)._electron', () => assert(pw._electron.launch));
P('(export)._android', () => assert(pw._android.devices));
P('(export).request', () => assert(pw.request.newContext));
P('(export).selectors', () => assert(pw.selectors.register));
P('(export).errors', async ({ page }) => {
  await assert.rejects(
    page.locator('z').click({ timeout: 100 }),
    (e) => e instanceof pw.errors.TimeoutError && e.name === 'TimeoutError',
  );
});
P('Selectors.register', async ({ browser }) => {
  await pw.selectors.register('tg', () => ({
    query: (r, s) => r.querySelector(s),
    queryAll: (r, s) => [...r.querySelectorAll(s)],
  }));
  const p = await browser.newPage();
  await p.setContent('<p>1');
  assert.equal(await p.locator('tg=p').count(), 1);
  await p.close();
});
// tracing, debugger, credentials
const TR = (n, fn) =>
  P('Tracing.' + n, async ({ browser, S }) => {
    const c = await browser.newContext();
    const p = await c.newPage();
    await fn(c.tracing, p, S);
    await c.close();
  });
TR('start', (t) => t.start({ screenshots: true, snapshots: true, sources: true }));
TR('stop', async (t, p, S) => {
  const f = tmp('t.zip');
  await t.start({ snapshots: true });
  await p.goto(S + '/a');
  await t.stop({ path: f });
  assert(fs.statSync(f).size > 500);
});
TR('startChunk', async (t) => {
  await t.start();
  await t.startChunk();
});
TR('stopChunk', async (t) => {
  const f = tmp('t.zip');
  await t.start();
  await t.startChunk();
  await t.stopChunk({ path: f });
  assert(fs.existsSync(f));
});
TR('group', async (t) => {
  await t.start();
  await t.group('g');
});
TR('groupEnd', async (t) => {
  await t.start();
  await t.group('g');
  await t.groupEnd();
});
TR('startHar', async (t) => {
  await t.startHar(tmp('h.har'));
});
TR('stopHar', async (t) => {
  const f = tmp('h.har');
  await t.startHar(f);
  await t.stopHar();
  assert(fs.existsSync(f));
});
for (const m of ['install', 'create', 'get', 'delete'])
  P('Credentials.' + m, async ({ context }) => {
    await context.credentials.install();
    if (m !== 'install') {
      const c = await context.credentials.create('localhost');
      if (m === 'get') assert((await context.credentials.get()).length);
      if (m === 'delete') await context.credentials.delete(c.id);
    }
  });
P('Debugger.pausedDetails', ({ context }) => assert.equal(context.debugger.pausedDetails(), null));
for (const m of ['requestPause', 'resume', 'next', 'runTo'])
  P('Debugger.' + m, ({ context }) => {
    assert.equal(typeof context.debugger[m], 'function');
  });
// api request
const A = (n, fn) =>
  P('APIRequestContext.' + n, async (o) => {
    const r = await pw.request.newContext();
    await fn(r, o);
    await r.dispose().catch(() => {});
  });
const ej = async (r) => r.json();
for (const m of ['get', 'post', 'put', 'patch', 'delete', 'head'])
  A(m, async (r, { S }) => {
    const x = await r[m](S + '/echo');
    assert.equal(x.status(), 200);
    if (m !== 'head') assert.equal((await x.json()).method, m.toUpperCase());
  });
A('fetch', async (r, { S }) => assert.equal((await ej(await r.fetch(S + '/echo', { method: 'PUT' }))).method, 'PUT'));
A('fetch#request', async (r, { S, page }) => {
  const q = (await page.goto(S + '/echo')).request();
  assert.equal((await r.fetch(q)).status(), 200);
});
A('opt:data', async (r, { S }) => {
  const x = await ej(await r.post(S + '/echo', { data: { a: 1 } }));
  assert.equal(x.body, '{"a":1}');
  assert.equal(x.headers['content-type'], 'application/json');
  assert.equal((await ej(await r.post(S + '/echo', { data: 'txt' }))).body, 'txt');
});
A('opt:form', async (r, { S }) =>
  assert.equal((await ej(await r.post(S + '/echo', { form: { a: 'b c' } }))).body, 'a=b+c'),
);
A('opt:multipart', async (r, { S }) =>
  assert.match(
    (
      await ej(
        await r.post(S + '/echo', {
          multipart: { f: { name: 'x.txt', mimeType: 'text/plain', buffer: Buffer.from('zz') } },
        }),
      )
    ).body,
    /filename="x.txt"/,
  ),
);
A('opt:params', async (r, { S }) =>
  assert.equal((await ej(await r.get(S + '/echo', { params: { q: 1 } }))).url, '/echo?q=1'),
);
A('opt:headers', async (r, { S }) =>
  assert.equal((await ej(await r.get(S + '/echo', { headers: { 'X-H': '1' } }))).headers['x-h'], '1'),
);
A('opt:failOnStatusCode', async (r, { S }) => {
  await assert.rejects(r.get(S + '/404', { failOnStatusCode: true }));
  assert.equal((await r.get(S + '/404')).status(), 404);
});
A('opt:maxRedirects', async (r, { S }) =>
  assert.equal((await r.get(S + '/redirect', { maxRedirects: 0 })).status(), 302),
);
A('opt:timeout', async (r, { S }) => quick(r.get(S + '/slow?ms=4000', { timeout: 200 })));
A('opt:ignoreHTTPSErrors', async (r, { TLS }) => {
  await assert.rejects(r.get(TLS + '/a'));
  assert.equal((await r.get(TLS + '/a', { ignoreHTTPSErrors: true })).status(), 200);
});
A('opt:maxRetries', async (r, { S }) => assert.equal((await r.get(S + '/a', { maxRetries: 2 })).status(), 200));
A('opt:signal', async (r, { S }) => {
  const c = new AbortController();
  setTimeout(() => c.abort(), 100);
  await quick(r.get(S + '/slow?ms=4000', { signal: c.signal }));
});
A('storageState', async (r, { S }) => {
  await r.get(S + '/json');
  assert.equal((await r.storageState()).cookies.length, 2);
});
A('dispose', async (r, { S }) => {
  await r.dispose();
  await assert.rejects(r.get(S + '/a'));
});
A('[Symbol.asyncDispose]', (r) => r[Symbol.asyncDispose]());
A('cookies', async (r, { S }) => {
  await r.get(S + '/json');
  assert.equal((await r.cookies()).length, 2);
});
A('addCookies', async (r, { S }) => {
  await r.addCookies([ck(S)]);
  assert.equal((await ej(await r.get(S + '/echo'))).headers.cookie, 'c=1');
});
A('clearCookies', (r) => r.clearCookies());
A('tracing', (r) => assert(r.tracing.start));
P('APIRequestContext.cookie-sharing', async ({ context, page, S }) => {
  await context.request.get(S + '/json');
  assert.equal((await context.cookies()).length, 2);
  assert.equal((await page.request.get(S + '/echo').then(ej)).headers.cookie, 's1=1; s2=2');
});
P('Page.request', async ({ page, S }) => assert.equal((await page.request.get(S + '/a')).status(), 200));
for (const [k, v, f] of [
  ['baseURL', (o) => o.S, async (r) => assert.equal((await r.get('/a')).status(), 200)],
  [
    'extraHTTPHeaders',
    () => ({ 'x-e': '1' }),
    async (r, S) => assert.equal((await ej(await r.get(S + '/echo'))).headers['x-e'], '1'),
  ],
  [
    'userAgent',
    () => 'U',
    async (r, S) => assert.equal((await ej(await r.get(S + '/echo'))).headers['user-agent'], 'U'),
  ],
  [
    'httpCredentials',
    () => ({ username: 'u', password: 'p' }),
    async (r, S) => assert.equal((await r.get(S + '/auth')).status(), 200),
  ],
  ['ignoreHTTPSErrors', () => true, async (r, S, T) => assert.equal((await r.get(T + '/a')).status(), 200)],
  ['timeout', () => 200, async (r, S) => quick(r.get(S + '/slow?ms=4000'))],
  [
    'storageState',
    () => ({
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
    }),
    async (r, S) => assert.equal((await ej(await r.get(S + '/echo'))).headers.cookie, 'c=1'),
  ],
  ['failOnStatusCode', () => true, async (r, S) => assert.rejects(r.get(S + '/404'))],
  ['maxRedirects', () => 0, async (r, S) => assert.equal((await r.get(S + '/redirect')).status(), 302)],
  ['proxy', (o) => ({ server: o.S }), async (r) => assert.equal((await r.get('http://nowhere.test/a')).status(), 200)],
  ['clientCertificates', () => [], async (r, S) => r.get(S + '/a')],
])
  P('APIRequest.newContext#' + k, async (o) => {
    const r = await pw.request.newContext({ [k]: v(o) });
    await f(r, o.S, o.TLS);
    await r.dispose();
  });
const AR = (n, fn) =>
  P('APIResponse.' + n, async ({ S }) => {
    const r = await pw.request.newContext();
    await fn(await r.get(S + '/json'), S);
    await r.dispose();
  });
AR('json', async (r) => assert.deepEqual(await r.json(), { a: 1 }));
AR('text', async (r) => assert.equal(await r.text(), '{"a":1}'));
AR('body', async (r) => assert(Buffer.isBuffer(await r.body())));
AR('headers', (r) => assert.equal(r.headers()['x-a'], '1'));
AR('headersArray', (r) => assert.equal(r.headersArray().filter((h) => /set-cookie/i.test(h.name)).length, 2));
AR('ok', (r) => assert.equal(r.ok(), true));
AR('status', (r) => assert.equal(r.status(), 200));
AR('statusText', (r) => assert.equal(r.statusText(), 'OK'));
AR('url', (r, S) => assert.equal(r.url(), S + '/json'));
AR('dispose', async (r) => {
  await r.dispose();
  await assert.rejects(r.text());
});
AR('[Symbol.asyncDispose]', (r) => r[Symbol.asyncDispose]());
AR('serverAddr', async (r) => assert((await r.serverAddr()).port));
AR('securityDetails', async (r) => assert.equal(await r.securityDetails(), null));
AR('timing', (r) => assert(r.timing().startTime));
// requests and responses
const RQ = (n, fn) =>
  P('Request.' + n, async ({ page, S }) => {
    await page.goto(S + '/a');
    const [q] = await Promise.all([
      page.waitForRequest('**/echo'),
      page.evaluate(async () => {
        await (await fetch('/echo', { method: 'POST', body: '{"a":1}', headers: { 'X-Q': '1' } })).text();
      }),
    ]);
    await q.response();
    await fn(q, page, S);
  });
RQ('url', (q, p, S) => assert.equal(q.url(), S + '/echo'));
RQ('method', (q) => assert.equal(q.method(), 'POST'));
RQ('headers', (q) => assert.equal(q.headers()['x-q'], '1'));
RQ('allHeaders', async (q) => assert((await q.allHeaders()).host));
RQ('headersArray', async (q) => assert((await q.headersArray()).length > 3));
RQ('headerValue', async (q) => assert.equal(await q.headerValue('X-Q'), '1'));
RQ('postData', (q) => assert.equal(q.postData(), '{"a":1}'));
RQ('postDataBuffer', (q) => assert.equal(q.postDataBuffer().toString(), '{"a":1}'));
RQ('postDataJSON', (q) => assert.deepEqual(q.postDataJSON(), { a: 1 }));
RQ('resourceType', (q) => assert.equal(q.resourceType(), 'fetch'));
RQ('isNavigationRequest', (q) => assert.equal(q.isNavigationRequest(), false));
RQ('frame', (q, p) => assert.equal(q.frame(), p.mainFrame()));
RQ('response', async (q) => assert.equal((await q.response()).status(), 200));
RQ('existingResponse', (q) => assert.equal(q.existingResponse().status(), 200));
RQ('failure', (q) => assert.equal(q.failure(), null));
RQ('serviceWorker', (q) => assert.equal(q.serviceWorker(), null));
RQ('sizes', async (q) => assert.equal((await q.sizes()).requestBodySize, 7));
RQ('timing', async (q) => {
  await (await q.response()).finished();
  assert(q.timing().responseEnd >= 0);
});
P('Request.redirectedFrom', async ({ page, S }) => {
  const r = await page.goto(S + '/redirect');
  assert.equal(r.request().redirectedFrom().url(), S + '/redirect');
});
P('Request.redirectedTo', async ({ page, S }) => {
  const r = await page.goto(S + '/redirect');
  assert.equal(r.request().redirectedFrom().redirectedTo(), r.request());
});
P('Request.failure#failed', async ({ page, S }) => {
  const [q] = await Promise.all([page.waitForEvent('requestfailed'), page.goto(S + '/fail').catch(() => {})]);
  assert.match(q.failure().errorText, /ERR_/);
});
const RS = (n, fn) => P('Response.' + n, async ({ page, S }) => fn(await page.goto(S + '/json'), page, S));
RS('url', (r, p, S) => assert.equal(r.url(), S + '/json'));
RS('status', (r) => assert.equal(r.status(), 200));
RS('statusText', (r) => assert.equal(r.statusText(), 'OK'));
RS('ok', (r) => assert.equal(r.ok(), true));
RS('headers', (r) => assert.equal(r.headers()['x-a'], '1'));
RS('allHeaders', async (r) => assert.match((await r.allHeaders())['set-cookie'], /s2/));
RS('headersArray', async (r) => assert((await r.headersArray()).length > 2));
RS('headerValue', async (r) => assert.equal(await r.headerValue('X-A'), '1'));
RS('headerValues', async (r) => assert.equal((await r.headerValues('set-cookie')).length, 2));
RS('body', async (r) => assert.equal((await r.body()).toString(), '{"a":1}'));
RS('text', async (r) => assert.equal(await r.text(), '{"a":1}'));
RS('json', async (r) => assert.deepEqual(await r.json(), { a: 1 }));
RS('finished', async (r) => assert.equal(await r.finished(), null));
RS('frame', (r, p) => assert.equal(r.frame(), p.mainFrame()));
RS('request', (r) => assert.equal(r.request().method(), 'GET'));
RS('fromServiceWorker', (r) => assert.equal(r.fromServiceWorker(), false));
RS('serverAddr', async (r) => assert((await r.serverAddr()).port));
RS('securityDetails', async (r) => assert(!(await r.securityDetails())?.protocol));
RS('httpVersion', async (r) => assert.match(await r.httpVersion(), /1\.1/i));
// routing
for (const K of ['Page', 'BrowserContext']) {
  const R = (n, fn) => P(K + '.' + n, (o) => fn(K === 'Page' ? o.page : o.context, o));
  const go = (page, S, u = '/json') => page.goto(S + u);
  R('route', async (r, { page, S }) => {
    await r.route('**/json', (x) => x.fulfill({ body: 'm' }));
    assert.equal(await (await go(page, S)).text(), 'm');
  });
  R('route#times', async (r, { page, S }) => {
    await r.route('**/json', (x) => x.fulfill({ body: 'm' }), { times: 1 });
    await go(page, S);
    assert.equal(await (await go(page, S)).text(), '{"a":1}');
  });
  R('route#regex-predicate', async (r, { page, S }) => {
    await r.route(/json/, (x) => x.fulfill({ body: 'm' }));
    await r.route(
      (u) => u.pathname === '/b',
      (x) => x.fulfill({ body: 'n' }),
    );
    assert.equal(await (await go(page, S)).text(), 'm');
    assert.equal(await (await go(page, S, '/b')).text(), 'n');
  });
  R('unroute', async (r, { page, S }) => {
    const h = (x) => x.fulfill({ body: 'm' });
    await r.route('**/json', h);
    await r.unroute('**/json', h);
    assert.equal(await (await go(page, S)).text(), '{"a":1}');
  });
  R('unrouteAll', async (r, { page, S }) => {
    await r.route('**/json', (x) => x.fulfill({ body: 'm' }));
    await r.unrouteAll({ behavior: 'wait' });
    assert.equal(await (await go(page, S)).text(), '{"a":1}');
  });
  const H = (S, f) =>
    fs.writeFileSync(
      f,
      JSON.stringify({
        log: {
          version: '1.2',
          creator: { name: 'x', version: '1' },
          entries: [
            {
              startedDateTime: new Date().toISOString(),
              time: 1,
              request: {
                method: 'GET',
                url: S + '/json',
                httpVersion: 'HTTP/1.1',
                cookies: [],
                headers: [],
                queryString: [],
                headersSize: -1,
                bodySize: 0,
              },
              response: {
                status: 200,
                statusText: 'OK',
                httpVersion: 'HTTP/1.1',
                cookies: [],
                headers: [{ name: 'content-type', value: 'text/plain' }],
                content: { size: 3, mimeType: 'text/plain', text: 'har' },
                redirectURL: '',
                headersSize: -1,
                bodySize: 3,
              },
              cache: {},
              timings: { send: 0, wait: 0, receive: 0 },
            },
          ],
        },
      }),
    );
  R('routeFromHAR', async (r, { page, S }) => {
    const f = tmp('h.har');
    H(S, f);
    await r.routeFromHAR(f);
    assert.equal(await (await go(page, S)).text(), 'har');
  });
  R('routeFromHAR#notFound-url', async (r, { page, S }) => {
    const f = tmp('h.har');
    H(S, f);
    await r.routeFromHAR(f, { notFound: 'fallback', url: '**/json' });
    assert.equal((await go(page, S, '/a')).status(), 200);
  });
  R('routeFromHAR#update', async (r, { page, S }) => {
    await r.routeFromHAR(tmp('u.har'), { update: true });
    await go(page, S);
  });
  R('routeWebSocket', async (r, { page, S }) => {
    await r.routeWebSocket('**/ws', (w) => w.send('z'));
    await page.goto(S + '/a');
    assert.equal(
      await page.evaluate(
        () =>
          new Promise((r) => {
            new WebSocket('ws://' + location.host + '/ws').onmessage = (e) => r(e.data);
          }),
      ),
      'z',
    );
  });
}
const RT = (n, h, fn) =>
  P('Route.' + n, async ({ page, S }) => {
    await page.route('**/echo', h);
    let r, e;
    try {
      r = await page.goto(S + '/echo');
    } catch (x) {
      e = x;
    }
    await fn(r, e, page, S);
  });
RT(
  'abort',
  (r) => r.abort(),
  (r, e) => assert.match(e.message, /ERR_FAILED/),
);
RT(
  'abort#code',
  (r) => r.abort('connectionrefused'),
  (r, e) => assert.match(e.message, /CONNECTION_REFUSED/),
);
RT(
  'continue',
  (r) => r.continue(),
  async (r) => assert.equal(r.status(), 200),
);
for (const m of ['continue', 'fallback']) {
  RT(
    m + '#headers',
    (r) => r[m]({ headers: { ...r.request().headers(), 'x-r': '1' } }),
    async (r) => assert.equal((await J(r)).headers['x-r'], '1'),
  );
  RT(
    m + '#method-postData',
    (r) => r[m]({ method: 'POST', postData: 'zz' }),
    async (r) => {
      const j = await J(r);
      assert.equal(j.method + j.body, 'POSTzz');
    },
  );
  RT(
    m + '#url',
    (r) => r[m]({ url: r.request().url() + '?z=1' }),
    async (r) => assert.equal((await J(r)).url, '/echo?z=1'),
  );
}
P('Route.fallback', async ({ page, S }) => {
  await page.route('**/echo', (r) => r.fulfill({ body: 'low' }));
  await page.route('**/echo', (r) => r.fallback());
  assert.equal(await (await page.goto(S + '/echo')).text(), 'low');
});
RT(
  'request',
  (r) => r.fulfill({ body: r.request().url() }),
  async (r, e, p, S) => assert.equal(await r.text(), S + '/echo'),
);
RT(
  'fetch',
  async (r) => {
    const x = await r.fetch();
    await r.fulfill({ response: x, body: 'p' + (await x.text()).length });
  },
  async (r) => assert.match(await r.text(), /^p\d+/),
);
RT(
  'fetch#options',
  async (r) => {
    const x = await r.fetch({ headers: { 'x-f': '1' }, method: 'PUT', timeout: 3000 });
    await r.fulfill({ response: x });
  },
  async (r) => assert.equal((await J(r)).headers['x-f'], '1'),
);
RT(
  'fulfill',
  (r) => r.fulfill({ status: 201, body: 'b', contentType: 'text/plain', headers: { 'x-y': '1' } }),
  async (r) => {
    assert.equal(r.status(), 201);
    assert.equal(r.headers()['x-y'], '1');
  },
);
RT(
  'fulfill#json',
  (r) => r.fulfill({ json: { a: 2 } }),
  async (r) => assert.deepEqual(await r.json(), { a: 2 }),
);
const fp = tmp('f.html');
fs.writeFileSync(fp, '<p>file');
RT(
  'fulfill#path',
  (r) => r.fulfill({ path: fp }),
  async (r) => {
    assert.equal(await r.text(), '<p>file');
    assert.match(r.headers()['content-type'], /html/);
  },
);
