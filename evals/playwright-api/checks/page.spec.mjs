import { P, assert, expect, quick, pw, tmp, fs, seen } from '../lib/probe.mjs';
const J = async (r) => JSON.parse(await r.text());
for (const K of ['Page', 'Frame']) {
  const R = (p) => (K === 'Page' ? p : p.mainFrame());
  const Q = (n, fn) => P(K + '.' + n, async (o) => fn({ ...o, r: R(o.page) }));
  Q('goto', async ({ r, S }) => {
    const x = await r.goto(S + '/a');
    assert.equal(x.status(), 200);
  });
  Q('goto#waitUntil', async ({ r, S }) => {
    for (const waitUntil of ['commit', 'domcontentloaded', 'load', 'networkidle'])
      await r.goto(S + '/a', { waitUntil });
  });
  Q('goto#timeout', async ({ r, S }) => quick(r.goto(S + '/slow?ms=4000', { timeout: 200 })));
  Q('goto#referer', async ({ r, S }) => {
    await r.goto(S + '/a', { referer: S + '/ref' });
    assert.equal(seen.find((h) => h.url === '/a').headers.referer, S + '/ref');
  });
  Q('setContent', async ({ r }) => {
    await r.setContent('<p>1</p>', { waitUntil: 'domcontentloaded' });
    assert.equal(await r.evaluate(() => document.body.innerHTML), '<p>1</p>');
  });
  Q('content', async ({ r }) => {
    await r.setContent('<p>1</p>');
    assert.match(await r.content(), /<p>1<\/p>/);
  });
  Q('title', async ({ r, S }) => {
    await r.goto(S + '/a');
    assert.equal(await r.title(), 'A');
  });
  Q('url', async ({ r, S }) => {
    await r.goto(S + '/a');
    assert.equal(r.url(), S + '/a');
  });
  Q('evaluate', async ({ r }) => {
    assert.deepEqual(await r.evaluate((x) => ({ a: x.a, d: new Date(5), u: undefined, n: NaN, m: [1n] }), { a: 1 }), {
      a: 1,
      d: new Date(5),
      u: undefined,
      n: NaN,
      m: [1n],
    });
  });
  Q('evaluate#string', async ({ r }) => assert.equal(await r.evaluate('1+2'), 3));
  Q('evaluate#handle-arg', async ({ r }) => {
    const h = await r.evaluateHandle(() => ({ q: 1 }));
    assert.equal(await r.evaluate(({ h }) => h.q, { h }), 1);
  });
  Q('evaluateHandle', async ({ r }) => assert.equal(await (await r.evaluateHandle(() => 7)).jsonValue(), 7));
  Q('addScriptTag', async ({ r, S }) => {
    await r.goto(S + '/a');
    await r.addScriptTag({ content: 'window.q=1' });
    await r.addScriptTag({ url: '/s.js' });
    assert.equal(await r.evaluate(() => window.q + window.fromUrl), 2);
  });
  Q('addScriptTag#path-type', async ({ r }) => {
    const p = tmp('a.js');
    fs.writeFileSync(p, 'window.q=3');
    await r.addScriptTag({ path: p, type: 'text/javascript' });
    assert.equal(await r.evaluate(() => window.q), 3);
  });
  Q('addStyleTag', async ({ r, S }) => {
    await r.goto(S + '/a');
    await r.addStyleTag({ content: 'body{color:rgb(9,9,9)}' });
    assert.equal(await r.evaluate(() => getComputedStyle(document.body).color), 'rgb(9, 9, 9)');
    await r.addStyleTag({ url: '/s.css' });
    assert.equal(await r.evaluate(() => getComputedStyle(document.body).color), 'rgb(1, 2, 3)');
  });
  Q('addStyleTag#path', async ({ r }) => {
    const p = tmp('a.css');
    fs.writeFileSync(p, 'body{color:rgb(4,4,4)}');
    await r.addStyleTag({ path: p });
    assert.equal(await r.evaluate(() => getComputedStyle(document.body).color), 'rgb(4, 4, 4)');
  });
  Q('waitForFunction', async ({ r }) => {
    setTimeout(
      () =>
        r.evaluate(() => {
          window.z = 5;
        }),
      150,
    );
    const h = await r.waitForFunction((a) => window.z === a && 9, 5);
    assert.equal(await h.jsonValue(), 9);
  });
  Q('waitForFunction#polling-timeout', async ({ r }) => {
    await r.waitForFunction(() => (window.n = (window.n || 0) + 1) > 2, null, { polling: 50 });
    await quick(r.waitForFunction(() => false, null, { timeout: 200 }));
  });
  Q('waitForLoadState', async ({ r, S }) => {
    await r.goto(S + '/a');
    for (const s of ['load', 'domcontentloaded', 'networkidle']) await r.waitForLoadState(s);
  });
  Q('waitForURL', async ({ r, S }) => {
    await r.goto(S + '/a');
    setTimeout(
      () =>
        r
          .evaluate(() => {
            location.href = '/b';
          })
          .catch(() => {}),
      100,
    );
    await r.waitForURL('**/b');
    await r.waitForURL(/b$/);
    await r.waitForURL((u) => u.pathname === '/b');
    await quick(r.waitForURL('**/zz', { timeout: 200 }));
  });
  Q('waitForNavigation', async ({ r, S }) => {
    await r.goto(S + '/a');
    const [x] = await Promise.all([
      r.waitForNavigation(),
      r.evaluate(() => {
        location.href = '/b';
      }),
    ]);
    assert.equal(x.url(), S + '/b');
  });
  Q('waitForSelector', async ({ r }) => {
    setTimeout(
      () =>
        r.evaluate(() => {
          document.body.innerHTML = '<p>t</p>';
        }),
      100,
    );
    const e = await r.waitForSelector('p');
    assert.equal(await e.innerText(), 't');
  });
  Q('waitForSelector#state', async ({ r }) => {
    await r.setContent('<p hidden>t</p>');
    await r.waitForSelector('p', { state: 'attached' });
    assert.equal(await r.waitForSelector('p', { state: 'hidden' }), null);
    await r.waitForSelector('z', { state: 'detached' });
    await quick(r.waitForSelector('p', { timeout: 200 }));
  });
  Q('waitForTimeout', async ({ r }) => {
    const t = Date.now();
    await r.waitForTimeout(200);
    assert(Date.now() - t > 190);
  });
  Q('$', async ({ r }) => {
    await r.setContent('<p>t</p>');
    assert.equal(await (await r.$('p')).innerText(), 't');
    assert.equal(await r.$('z'), null);
  });
  Q('$$', async ({ r }) => {
    await r.setContent('<p>t</p><p>');
    assert.equal((await r.$$('p')).length, 2);
  });
  Q('$eval', async ({ r }) => {
    await r.setContent('<p>t</p>');
    assert.equal(await r.$eval('p', (e, a) => e.textContent + a, 1), 't1');
  });
  Q('$$eval', async ({ r }) => {
    await r.setContent('<p>t</p><p>');
    assert.equal(await r.$$eval('p', (e) => e.length), 2);
  });
}
const Q = (n, fn) => P('Page.' + n, fn);
Q('goBack', async ({ page, S }) => {
  await page.goto(S + '/a');
  await page.goto(S + '/b');
  await page.goBack();
  assert.equal(page.url(), S + '/a');
});
Q('goForward', async ({ page, S }) => {
  await page.goto(S + '/a');
  await page.goto(S + '/b');
  await page.goBack();
  await page.goForward();
  assert.equal(page.url(), S + '/b');
});
Q('reload', async ({ page, S }) => {
  await page.goto(S + '/a');
  await page.evaluate(() => {
    window.k = 1;
  });
  const r = await page.reload();
  assert.equal(r.status(), 200);
  assert.equal(await page.evaluate(() => window.k), undefined);
});
Q('goto#baseURL', async ({ browser, S }) => {
  const p = await browser.newPage({ baseURL: S });
  await p.goto('/a');
  assert.equal(p.url(), S + '/a');
  await p.close();
});
Q('context', ({ page, context }) => assert.equal(page.context(), context));
Q('mainFrame', ({ page }) => assert.equal(page.mainFrame().url(), 'about:blank'));
Q('frames', async ({ page, S }) => {
  await page.goto(S + '/frame');
  assert.equal(page.frames().length, 2);
});
Q('frame', async ({ page, S }) => {
  await page.goto(S + '/frame');
  assert.equal(page.frame('kid').url(), S + '/inner');
  assert.equal(page.frame({ url: /inner/ }).name(), 'kid');
});
Q('isClosed', async ({ page }) => {
  assert.equal(page.isClosed(), false);
  await page.close();
  assert.equal(page.isClosed(), true);
});
Q('close#runBeforeUnload', async ({ context }) => {
  const p = await context.newPage();
  let c;
  p.on('close', () => {
    c = 1;
  });
  await p.close({ runBeforeUnload: true });
  await new Promise((r) => setTimeout(r, 400));
  assert(c);
});
Q('close', async ({ context }) => {
  const p = await context.newPage();
  let c = 0;
  p.on('close', () => c++);
  await p.close();
  assert.equal(c, 1);
});
Q('opener', async ({ page, S }) => {
  await page.goto(S + '/a');
  const [p] = await Promise.all([
    page.waitForEvent('popup'),
    page.evaluate(() => {
      window.open('/b');
    }),
  ]);
  assert.equal(await p.opener(), page);
});
Q('bringToFront', ({ page }) => page.bringToFront());
Q('viewportSize', async ({ page }) => {
  assert.deepEqual(page.viewportSize(), { width: 1280, height: 720 });
});
Q('setViewportSize', async ({ page }) => {
  await page.setViewportSize({ width: 400, height: 300 });
  assert.deepEqual(await page.evaluate(() => [innerWidth, innerHeight]), [400, 300]);
});
for (const [k, v, q] of [
  ['media', 'print', 'print'],
  ['colorScheme', 'dark', '(prefers-color-scheme: dark)'],
  ['reducedMotion', 'reduce', '(prefers-reduced-motion: reduce)'],
  ['forcedColors', 'active', '(forced-colors: active)'],
  ['contrast', 'more', '(prefers-contrast: more)'],
])
  Q('emulateMedia#' + k, async ({ page }) => {
    await page.emulateMedia({ [k]: v });
    assert(await page.evaluate((q) => matchMedia(q).matches, q));
  });
Q('addInitScript', async ({ page, S }) => {
  await page.addInitScript((a) => {
    window.w = a;
  }, 3);
  await page.addInitScript({ content: 'window.v=4' });
  await page.goto(S + '/a');
  assert.equal(await page.evaluate(() => window.w + window.v), 7);
});
Q('addInitScript#path', async ({ page, S }) => {
  const p = tmp('a.js');
  fs.writeFileSync(p, 'window.q=3');
  await page.addInitScript({ path: p });
  await page.goto(S + '/a');
  assert.equal(await page.evaluate(() => window.q), 3);
});
Q('exposeFunction', async ({ page, S }) => {
  await page.exposeFunction('dbl', (x) => x * 2);
  await page.goto(S + '/a');
  assert.equal(await page.evaluate(() => window.dbl(4)), 8);
});
Q('exposeBinding', async ({ page }) => {
  await page.exposeBinding('who', (s, x) => [s.page === page, x]);
  assert.deepEqual(await page.evaluate(() => window.who(4)), [true, 4]);
});
Q('setDefaultTimeout', async ({ page }) => {
  page.setDefaultTimeout(200);
  await quick(page.locator('z').click());
});
Q('setDefaultNavigationTimeout', async ({ page, S }) => {
  page.setDefaultNavigationTimeout(200);
  await quick(page.goto(S + '/slow?ms=4000'));
});
Q('setExtraHTTPHeaders', async ({ page, S }) => {
  await page.setExtraHTTPHeaders({ 'x-z': '1' });
  assert.equal((await J(await page.goto(S + '/echo'))).headers['x-z'], '1');
});
Q('screenshot', async ({ page }) => {
  const b = await page.screenshot();
  assert.equal(b.readUInt32BE(16), 1280);
});
Q('screenshot#fullPage', async ({ page }) => {
  await page.setContent('<div style="height:2000px">');
  assert((await page.screenshot({ fullPage: true })).readUInt32BE(20) >= 2000);
});
Q('screenshot#clip', async ({ page }) =>
  assert.equal((await page.screenshot({ clip: { x: 0, y: 0, width: 50, height: 40 } })).readUInt32BE(16), 50),
);
Q('screenshot#path-type', async ({ page }) => {
  const p = tmp('a.jpeg');
  await page.screenshot({ path: p, type: 'jpeg', quality: 30 });
  assert.equal(fs.readFileSync(p)[0], 0xff);
});
Q('screenshot#omitBackground', async ({ page }) => {
  assert(!(await page.screenshot({ omitBackground: true })).equals(await page.screenshot()));
});
Q('screenshot#mask', async ({ page }) => {
  await page.setContent('<p>x');
  assert(!(await page.screenshot({ mask: [page.locator('p')] })).equals(await page.screenshot()));
});
Q('screenshot#style', async ({ page }) => {
  await page.setContent('<p>x');
  assert(!(await page.screenshot({ style: 'p{background:red}' })).equals(await page.screenshot()));
});
Q('screenshot#animations', async ({ page }) => {
  // A block, not text: Chromium can antialias text that has moved differently from one screenshot to the next.
  await page.setContent(
    '<style>@keyframes k{to{margin-left:500px}}div{width:100px;height:100px;background:red;animation:k 1s infinite}</style><div></div>',
  );
  const a = await page.screenshot({ animations: 'disabled' });
  await page.waitForTimeout(150);
  assert(a.equals(await page.screenshot({ animations: 'disabled' })));
});
Q('pdf', async ({ page }) => assert.equal((await page.pdf({ format: 'A4' })).subarray(0, 4).toString(), '%PDF'));
Q('pdf#options', async ({ page }) => {
  const p = tmp('a.pdf');
  await page.pdf({ path: p, landscape: true, printBackground: true, margin: { top: '1cm' }, pageRanges: '1' });
  assert(fs.existsSync(p));
});
Q('ariaSnapshot', async ({ page }) => {
  await page.setContent('<button>x</button>');
  assert.match(await page.ariaSnapshot(), /button "x"/);
});
Q('ariaSnapshotJSON', async ({ page }) => {
  await page.setContent('<button>x</button>');
  assert.match(JSON.stringify(await page.ariaSnapshotJSON()), /button/);
});
Q('consoleMessages', async ({ page }) => {
  await page.evaluate(() => console.log('q'));
  assert.equal((await page.consoleMessages())[0].text(), 'q');
});
Q('clearConsoleMessages', async ({ page }) => {
  await page.evaluate(() => console.log('q'));
  await page.clearConsoleMessages();
  assert.equal((await page.consoleMessages()).length, 0);
});
Q('pageErrors', async ({ page }) => {
  await page.evaluate(() => {
    setTimeout(() => {
      throw new Error('zz');
    });
  });
  await page.waitForTimeout(150);
  assert.equal((await page.pageErrors())[0].message, 'zz');
});
Q('clearPageErrors', async ({ page }) => {
  await page.clearPageErrors();
  assert.equal((await page.pageErrors()).length, 0);
});
Q('requests', async ({ page, S }) => {
  await page.goto(S + '/a');
  assert((await page.requests()).some((r) => r.url() === S + '/a'));
});
Q('requestGC', ({ page }) => page.requestGC());
Q('workers', async ({ page, S }) => {
  await page.goto(S + '/a');
  await Promise.all([
    page.waitForEvent('worker'),
    page.evaluate(() => {
      window.w = new Worker('/worker.js');
    }),
  ]);
  assert.equal(page.workers().length, 1);
});
Q('video', ({ page }) => assert.equal(page.video(), null));
Q('addLocatorHandler', async ({ page }) => {
  await page.setContent(
    '<div id=o style="position:fixed;inset:0;background:#fff" onclick="this.remove()">ov</div><button onclick="window.k=1">b</button>',
  );
  await page.addLocatorHandler(page.locator('#o'), async (o) => {
    await o.click();
  });
  await page.locator('button').click({ timeout: 3000 });
  assert.equal(await page.evaluate(() => window.k), 1);
});
Q('removeLocatorHandler', async ({ page }) => {
  const l = page.locator('#o');
  await page.addLocatorHandler(l, () => {});
  await page.removeLocatorHandler(l);
});
Q('waitForRequest', async ({ page, S }) => {
  await page.goto(S + '/a');
  const [r] = await Promise.all([
    page.waitForRequest('**/json'),
    page.evaluate(() => {
      fetch('/json');
    }),
  ]);
  assert.equal(r.method(), 'GET');
  await quick(page.waitForRequest('**/n', { timeout: 200 }));
});
Q('waitForRequest#predicate', async ({ page, S }) => {
  await page.goto(S + '/a');
  const [r] = await Promise.all([
    page.waitForRequest((r) => r.url().endsWith('json')),
    page.evaluate(() => {
      fetch('/json');
    }),
  ]);
  assert(r);
});
Q('waitForResponse', async ({ page, S }) => {
  await page.goto(S + '/a');
  const [r] = await Promise.all([
    page.waitForResponse('**/json'),
    page.evaluate(() => {
      fetch('/json');
    }),
  ]);
  assert.deepEqual(await r.json(), { a: 1 });
});
Q('waitForResponse#predicate', async ({ page, S }) => {
  await page.goto(S + '/a');
  const [r] = await Promise.all([
    page.waitForResponse(async (r) => r.ok() && /json/.test(r.url())),
    page.evaluate(() => {
      fetch('/json');
    }),
  ]);
  assert(r);
});
Q('waitForEvent', async ({ page }) => {
  const [m] = await Promise.all([
    page.waitForEvent('console', { predicate: (m) => m.text() === 'b', timeout: 2000 }),
    page.evaluate(() => {
      console.log('a');
      console.log('b');
    }),
  ]);
  assert.equal(m.text(), 'b');
});
Q('pause', ({ page }) => page.pause());
// events
const ev = {
  close: (p) => p.close(),
  console: (p) => p.evaluate(() => console.log(1)),
  crash: (p) => p.goto('chrome://crash').catch(() => {}),
  domcontentloaded: (p, S) => p.goto(S + '/a'),
  load: (p, S) => p.goto(S + '/a'),
  dialog: (p) =>
    p.evaluate(() => {
      setTimeout(() => alert(1));
    }),
  download: (p, S) => p.goto(S + '/download').catch(() => {}),
  frameattached: (p, S) => p.goto(S + '/frame'),
  framenavigated: (p, S) => p.goto(S + '/a'),
  framedetached: async (p, S) => {
    await p.goto(S + '/frame');
    await p.evaluate(() => document.getElementById('kid').remove());
  },
  pageerror: (p) =>
    p.evaluate(() => {
      setTimeout(() => {
        throw new Error('x');
      });
    }),
  popup: (p) =>
    p.evaluate(() => {
      window.open('about:blank');
    }),
  request: (p, S) => p.goto(S + '/a'),
  requestfinished: (p, S) => p.goto(S + '/a'),
  requestfailed: (p, S) => p.goto(S + '/fail').catch(() => {}),
  response: (p, S) => p.goto(S + '/a'),
  worker: async (p, S) => {
    await p.goto(S + '/a');
    await p.evaluate(() => {
      window.w = new Worker('/worker.js');
    });
  },
  websocket: async (p, S) => {
    await p.goto(S + '/a');
    await p.evaluate(() => {
      window.w = new WebSocket('ws://' + location.host);
    });
  },
  filechooser: async (p) => {
    await p.setContent('<input type=file>');
    await p.locator('input').click();
  },
};
for (const [e, go] of Object.entries(ev))
  Q('event:' + e, async ({ context, S }) => {
    const p = await context.newPage();
    let arg,
      n = 0;
    p.on(e, (a) => {
      n++;
      arg = a;
      if (e === 'dialog') a.accept();
    });
    await go(p, S);
    for (let i = 0; i < 30 && !n; i++) await new Promise((r) => setTimeout(r, 50));
    assert(n >= 1, 'no event');
  });
Q('once', async ({ page }) => {
  let n = 0;
  page.once('console', () => n++);
  await page.evaluate(() => {
    console.log(1);
    console.log(2);
  });
  await page.waitForTimeout(100);
  assert.equal(n, 1);
});
Q('off', async ({ page }) => {
  let n = 0;
  const f = () => n++;
  page.on('console', f);
  page.off('console', f);
  await page.evaluate(() => console.log(1));
  await page.waitForTimeout(100);
  assert.equal(n, 0);
});
Q('removeListener', async ({ page }) => {
  const f = () => {};
  page.addListener('console', f);
  page.removeListener('console', f);
});
Q('removeAllListeners', async ({ page }) => {
  let n = 0;
  page.on('console', () => n++);
  await page.removeAllListeners('console');
  await page.evaluate(() => console.log(1));
  await page.waitForTimeout(100);
  assert.equal(n, 0);
});
Q('[Symbol.asyncDispose]', async ({ context }) => {
  const p = await context.newPage();
  await p[Symbol.asyncDispose]();
  assert(p.isClosed());
});
// Frame
P('Frame.name', async ({ page, S }) => {
  await page.goto(S + '/frame');
  assert.equal(page.frames()[1].name(), 'kid');
});
P('Frame.parentFrame', async ({ page, S }) => {
  await page.goto(S + '/frame');
  assert.equal(page.frames()[1].parentFrame(), page.mainFrame());
});
P('Frame.childFrames', async ({ page, S }) => {
  await page.goto(S + '/frame');
  assert.equal(page.mainFrame().childFrames().length, 1);
});
P('Frame.page', ({ page }) => assert.equal(page.mainFrame().page(), page));
P('Frame.isDetached', async ({ page, S }) => {
  await page.goto(S + '/frame');
  const f = page.frames()[1];
  assert.equal(f.isDetached(), false);
  await page.evaluate(() => document.getElementById('kid').remove());
  await page.waitForTimeout(50);
  assert.equal(f.isDetached(), true);
});
P('Frame.frameElement', async ({ page, S }) => {
  await page.goto(S + '/frame');
  assert.equal(await (await page.frames()[1].frameElement()).getAttribute('id'), 'kid');
});
P('Frame.click#child-frame', async ({ page, S }) => {
  await page.goto(S + '/frame');
  const f = page.frames()[1];
  await f.locator('button').click();
  assert.equal(await f.locator('button').innerText(), 'ok');
});
// keyboard & mouse
const inp = '<input id=i autofocus>';
P('Keyboard.press', async ({ page }) => {
  await page.setContent(inp);
  await page.locator('input').focus();
  await page.keyboard.press('a');
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('b', { delay: 10 });
  assert.equal(await page.locator('input').inputValue(), 'b');
});
P('Keyboard.type', async ({ page }) => {
  await page.setContent(inp);
  await page.locator('input').focus();
  await page.keyboard.type('héy', { delay: 5 });
  assert.equal(await page.locator('input').inputValue(), 'héy');
});
P('Keyboard.insertText', async ({ page }) => {
  await page.setContent(inp);
  await page.locator('input').focus();
  await page.keyboard.insertText('嗨');
  assert.equal(await page.locator('input').inputValue(), '嗨');
});
P('Keyboard.down', async ({ page }) => {
  await page.setContent(inp);
  await page.locator('input').focus();
  await page.keyboard.down('Shift');
  await page.keyboard.press('KeyA');
  assert.equal(await page.locator('input').inputValue(), 'A');
});
P('Keyboard.up', async ({ page }) => {
  await page.setContent(inp);
  await page.locator('input').focus();
  await page.keyboard.down('Shift');
  await page.keyboard.up('Shift');
  await page.keyboard.press('a');
  assert.equal(await page.locator('input').inputValue(), 'a');
});
const M =
    '<body style="margin:0;height:4000px"><script>window.e=[];for(const t of ["mousedown","mouseup","click","dblclick","mousemove","touchstart"])addEventListener(t,x=>e.push([t,x.clientX,x.button,x.detail]))</script>',
  E = (p, t) => p.evaluate((t) => e.filter((x) => x[0] === t), t);
P('Mouse.click', async ({ page }) => {
  await page.setContent(M);
  await page.mouse.click(5, 6, { button: 'left', clickCount: 1, delay: 5 });
  assert.equal((await E(page, 'click'))[0][1], 5);
});
P('Mouse.dblclick', async ({ page }) => {
  await page.setContent(M);
  await page.mouse.dblclick(5, 6);
  assert.equal((await E(page, 'dblclick')).length, 1);
});
P('Mouse.move', async ({ page }) => {
  await page.setContent(M);
  await page.mouse.move(0, 0);
  await page.evaluate(() => {
    e.length = 0;
  });
  await page.mouse.move(50, 50, { steps: 5 });
  assert.equal((await E(page, 'mousemove')).length, 5);
});
P('Mouse.down', async ({ page }) => {
  await page.setContent(M);
  await page.mouse.move(5, 5);
  await page.mouse.down({ button: 'right' });
  assert.equal((await E(page, 'mousedown'))[0][2], 2);
});
P('Mouse.up', async ({ page }) => {
  await page.setContent(M);
  await page.mouse.move(5, 5);
  await page.mouse.down();
  await page.mouse.up();
  assert.equal((await E(page, 'mouseup')).length, 1);
});
P('Mouse.wheel', async ({ page }) => {
  await page.setContent(M);
  await page.mouse.move(5, 5);
  await page.mouse.wheel(0, 200);
  await page.waitForFunction(() => scrollY > 0);
});
P('Touchscreen.tap', async ({ browser }) => {
  const p = await browser.newPage({ hasTouch: true });
  await p.setContent(M);
  await p.touchscreen.tap(5, 5);
  assert.equal((await E(p, 'touchstart')).length, 1);
  await p.close();
});
// JSHandle
const JH = (n, fn) =>
  P('JSHandle.' + n, async (o) => fn(await o.page.evaluateHandle(() => ({ a: 1, b: document.body })), o));
JH('evaluate', async (h) => assert.equal(await h.evaluate((o, x) => o.a + x, 2), 3));
JH('evaluateHandle', async (h) => assert.equal(await (await h.evaluateHandle((o) => o.a)).jsonValue(), 1));
JH('jsonValue', async (h, { page }) =>
  assert.deepEqual(await (await page.evaluateHandle(() => ({ a: 1 }))).jsonValue(), { a: 1 }),
);
JH('asElement', async (h) => {
  assert.equal(h.asElement(), null);
  assert((await h.getProperty('b')).asElement());
});
JH('getProperty', async (h) => assert.equal(await (await h.getProperty('a')).jsonValue(), 1));
JH('getProperties', async (h) => assert((await h.getProperties()).has('b')));
JH('dispose', async (h) => {
  await h.dispose();
  await assert.rejects(h.evaluate((x) => x));
});
JH('[Symbol.asyncDispose]', async (h) => {
  await h[Symbol.asyncDispose]();
});
// events payload classes
const D = (n, js, fn) =>
  P('Dialog.' + n, async ({ page }) => {
    let err;
    page.once('dialog', async (d) => {
      try {
        await fn(d, page);
      } catch (e) {
        err = e;
        await d.dismiss().catch(() => {});
      }
    });
    const r = await page.evaluate(js);
    if (err) throw err;
    if (n === 'accept') assert.equal(r, 'zz');
    if (n === 'dismiss') assert.equal(r, null);
  });
D('accept', 'prompt("m","d")', (d) => d.accept('zz'));
D('dismiss', 'prompt("m","d")', (d) => d.dismiss());
D('message', 'alert("m")', async (d) => {
  assert.equal(d.message(), 'm');
  await d.accept();
});
D('type', 'confirm("m")', async (d) => {
  assert.equal(d.type(), 'confirm');
  await d.accept();
});
D('defaultValue', 'prompt("m","d")', async (d) => {
  assert.equal(d.defaultValue(), 'd');
  await d.accept();
});
D('page', 'alert("m")', async (d, p) => {
  assert.equal(d.page(), p);
  await d.accept();
});
P('Dialog.auto-dismiss', async ({ page }) => assert.equal(await page.evaluate(() => confirm('x')), false));
const C = (n, fn) =>
  P('ConsoleMessage.' + n, async ({ page, S }) => {
    await page.goto(S + '/a');
    const [m] = await Promise.all([page.waitForEvent('console'), page.evaluate(() => console.warn('q', { a: 1 }))]);
    await fn(m, page);
  });
C('text', (m) => assert.match(m.text(), /^q /));
C('type', (m) => assert.equal(m.type(), 'warning'));
C('args', async (m) => assert.deepEqual(await m.args()[1].jsonValue(), { a: 1 }));
C('location', (m) => assert.equal(typeof m.location().lineNumber, 'number'));
C('page', (m, p) => assert.equal(m.page(), p));
C('timestamp', (m) => assert(m.timestamp() > 1e12));
C('worker', (m) => assert.equal(m.worker(), null));
const DL = (n, fn) =>
  P('Download.' + n, async ({ page, S }) => {
    await page.setContent(`<a href="${S}/download">d</a>`);
    const [d] = await Promise.all([page.waitForEvent('download'), page.locator('a').click()]);
    await fn(d, page, S);
  });
DL('path', async (d) => assert.equal(fs.readFileSync(await d.path(), 'utf8'), 'data'));
DL('saveAs', async (d) => {
  const p = tmp('o');
  await d.saveAs(p);
  assert.equal(fs.readFileSync(p, 'utf8'), 'data');
});
DL('suggestedFilename', (d) => assert.equal(d.suggestedFilename(), 'f.txt'));
DL('url', (d, p, S) => assert.equal(d.url(), S + '/download'));
DL('page', (d, p) => assert.equal(d.page(), p));
DL('failure', async (d) => assert.equal(await d.failure(), null));
DL('delete', async (d) => {
  const p = await d.path();
  await d.delete();
  assert(!fs.existsSync(p));
});
DL('createReadStream', async (d) => {
  let s = '';
  for await (const c of await d.createReadStream()) s += c;
  assert.equal(s, 'data');
});
DL('cancel', (d) => d.cancel());
const FC = (n, fn) =>
  P('FileChooser.' + n, async ({ page }) => {
    await page.setContent('<input type=file multiple>');
    const [f] = await Promise.all([page.waitForEvent('filechooser'), page.locator('input').click()]);
    await fn(f, page);
  });
FC('setFiles', async (f, p) => {
  await f.setFiles([{ name: 'a', mimeType: 'text/plain', buffer: Buffer.from('1') }]);
  assert.equal(await p.evaluate(() => document.querySelector('input').files.length), 1);
});
FC('isMultiple', (f) => assert.equal(f.isMultiple(), true));
FC('page', (f, p) => assert.equal(f.page(), p));
FC('element', async (f) => assert.equal(await f.element().evaluate((e) => e.tagName), 'INPUT'));
const W = (n, fn) =>
  P('Worker.' + n, async ({ page, S }) => {
    await page.goto(S + '/a');
    const [w] = await Promise.all([
      page.waitForEvent('worker'),
      page.evaluate(() => {
        window.w = new Worker('/worker.js');
      }),
    ]);
    await fn(w, page, S);
  });
W('evaluate', async (w) => assert.equal(await w.evaluate(() => 1 + 1), 2));
W('evaluateHandle', async (w) => assert.equal(await (await w.evaluateHandle(() => 3)).jsonValue(), 3));
W('url', (w, p, S) => assert.equal(w.url(), S + '/worker.js'));
W('event:close', async (w, p) => {
  await Promise.all([new Promise((r) => w.on('close', r)), p.evaluate(() => window.w.terminate())]);
});
W('event:console', async (w, p) => {
  await p.waitForTimeout(100);
  await Promise.all([new Promise((r) => w.on('console', r)), p.evaluate(() => window.w.postMessage(1))]);
});
W('waitForEvent', async (w, p) => {
  await Promise.all([w.waitForEvent('close'), p.evaluate(() => window.w.terminate())]);
});
const WS = (n, fn) =>
  P('WebSocket.' + n, async ({ page, S }) => {
    await page.goto(S + '/a');
    const [w] = await Promise.all([
      page.waitForEvent('websocket'),
      page.evaluate(() => {
        window.w = new WebSocket('ws://' + location.host + '/ws');
        window.o = new Promise((r) => {
          window.w.onopen = r;
        });
      }),
    ]);
    await fn(w, page);
  });
WS('url', (w) => assert.match(w.url(), /\/ws$/));
WS('isClosed', (w) => assert.equal(w.isClosed(), false));
WS('event:framereceived', async (w) =>
  assert.equal((await new Promise((r) => w.on('framereceived', r))).payload, 'hi'),
);
WS('event:framesent', async (w, p) => {
  const r = new Promise((r) => w.on('framesent', r));
  await p.evaluate(async () => {
    await o;
    window.w.send('x');
  });
  assert.equal((await r).payload, 'x');
});
WS('event:close', async (w, p) => {
  await p.evaluate(() => o.then(() => 1));
  await Promise.all([new Promise((r) => w.on('close', r)), p.evaluate(() => window.w.close())]);
});
WS('event:socketerror', async (w, p) => {
  const [v] = await Promise.all([
    p.waitForEvent('websocket'),
    p.evaluate(() => {
      new WebSocket('ws://localhost:1');
    }),
  ]);
  await new Promise((r) => v.on('socketerror', r));
});
WS('waitForEvent', (w) => w.waitForEvent('framereceived'));
for (const k of ['localStorage', 'sessionStorage']) {
  const G = (n, fn) =>
    P('WebStorage.' + n + '#' + k, async ({ page, S }) => {
      await page.goto(S + '/a');
      await page.evaluate((k) => window[k].setItem('a', '1'), k);
      await fn(page[k]);
    });
  G('getItem', async (s) => assert.equal(await s.getItem('a'), '1'));
  G('setItem', async (s) => {
    await s.setItem('b', '2');
    assert.equal(await s.getItem('b'), '2');
  });
  G('items', async (s) => assert.equal((await s.items()).length, 1));
  G('removeItem', async (s) => {
    await s.removeItem('a');
    assert.equal((await s.items()).length, 0);
  });
  G('clear', async (s) => {
    await s.clear();
    assert.equal((await s.items()).length, 0);
  });
}
for (const k of ['JS', 'CSS']) {
  P(`Coverage.start${k}Coverage`, ({ page }) => page.coverage[`start${k}Coverage`]({ resetOnNavigation: false }));
  P(`Coverage.stop${k}Coverage`, async ({ page, S }) => {
    await page.coverage[`start${k}Coverage`]();
    await page.goto(S + '/cov');
    assert((await page.coverage[`stop${k}Coverage`]()).length);
  });
}
// clock
P('Clock.install', async ({ page }) => {
  await page.clock.install({ time: new Date('2020-01-01T00:00:00Z') });
  assert.equal(await page.evaluate(() => new Date().getUTCFullYear()), 2020);
});
P('Clock.fastForward', async ({ page }) => {
  await page.clock.install({ time: 0 });
  await page.evaluate(() => {
    setTimeout(() => {
      window.f = 1;
    }, 60000);
  });
  await page.clock.fastForward('01:00');
  assert.equal(await page.evaluate(() => window.f), 1);
});
P('Clock.runFor', async ({ page }) => {
  await page.clock.install({ time: 0 });
  await page.evaluate(() => {
    window.n = 0;
    setInterval(() => window.n++, 1000);
  });
  await page.clock.runFor(5000);
  assert((await page.evaluate(() => window.n)) >= 5);
});
P('Clock.pauseAt', async ({ page }) => {
  await page.clock.install({ time: 0 });
  await page.clock.pauseAt(10000);
  assert.equal(await page.evaluate(() => Date.now()), 10000);
});
P('Clock.resume', async ({ page }) => {
  await page.clock.install({ time: 0 });
  await page.clock.pauseAt(10000);
  await page.clock.resume();
  await page.waitForTimeout(150);
  assert((await page.evaluate(() => Date.now())) > 10000);
});
P('Clock.setFixedTime', async ({ page }) => {
  await page.clock.setFixedTime(5);
  assert.equal(await page.evaluate(() => Date.now()), 5);
});
P('Clock.setSystemTime', async ({ page }) => {
  await page.clock.setSystemTime(new Date(1e9));
  assert((await page.evaluate(() => Date.now())) < 2e9);
});
// web sockets mocking
const WR = (n, fn) =>
  P('WebSocketRoute.' + n, async ({ page, S }) => {
    let ws;
    await page.routeWebSocket(/\/ws/, (w) => {
      ws = w;
      w.onMessage((m) => w.send('re:' + m));
    });
    await page.goto(S + '/a');
    await page.evaluate(() => {
      window.m = [];
      window.w = new WebSocket('ws://' + location.host + '/ws', ['p1']);
      window.w.onmessage = (e) => window.m.push(e.data);
      window.cl = new Promise((r) => {
        window.w.onclose = (e) => r(e.code);
      });
      return new Promise((r) => {
        window.w.onopen = () => r();
      });
    });
    await fn(ws, page);
  });
WR('send', async (w, p) => {
  w.send('s');
  await p.waitForFunction(() => window.m.includes('s'));
});
WR('onMessage', async (w, p) => {
  await p.evaluate(() => window.w.send('1'));
  await p.waitForFunction(() => window.m.includes('re:1'));
});
WR('close', async (w, p) => {
  await w.close({ code: 3001, reason: 'x' });
  assert.equal(await p.evaluate(() => window.cl), 3001);
});
WR('url', (w) => assert.match(w.url(), /\/ws$/));
WR('protocols', (w) => assert.deepEqual(w.protocols(), ['p1']));
WR('onClose', async (w, p) => {
  const c = new Promise((r) => w.onClose(r));
  await p.evaluate(() => window.w.close());
  await c;
});
P('WebSocketRoute.connectToServer', async ({ page, S }) => {
  await page.routeWebSocket(/\/ws/, (w) => {
    const s = w.connectToServer();
    s.onMessage((m) => w.send(m + '!'));
  });
  await page.goto(S + '/a');
  assert.equal(
    await page.evaluate(
      () =>
        new Promise((r) => {
          new WebSocket('ws://' + location.host + '/ws').onmessage = (e) => r(e.data);
        }),
    ),
    'hi!',
  );
});
P('Screencast.start', async ({ page }) => {
  const p = tmp('v.webm');
  await page.screencast.start({ path: p });
  await page.waitForTimeout(200);
  await page.screencast.stop();
  assert(fs.existsSync(p));
});
for (const m of ['stop', 'showActions', 'hideActions', 'showOverlays', 'hideOverlays'])
  P('Screencast.' + m, async ({ page }) => {
    await page.screencast[m]();
  });
P('Screencast.showChapter', ({ page }) => page.screencast.showChapter('c', { duration: 50 }));
P('Screencast.showOverlay', ({ page }) => page.screencast.showOverlay('<b>x</b>', { duration: 50 }));
P('WebMCP.tools', async ({ page, S }) => {
  await page.goto(S + '/a');
  assert(Array.isArray(await page.webmcp.tools()));
});
