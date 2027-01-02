import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { P, assert, executablePath, expect, fs, pw, seen, tmp } from '../lib/probe.mjs';

const button = '<button onclick="window.clicked = (window.clicked ?? 0) + 1">b</button>';

// Page
P('Page.event:dialogclosed', async ({ page }) => {
  let closed = 0;
  page.on('dialog', (dialog) => dialog.accept());
  page.on('dialogclosed', () => closed++);
  await page.evaluate(() => alert(1));
  await expect.poll(() => closed).toBe(1);
});
P('Page.pickLocator', async ({ page }) => {
  await page.setContent(button);
  const picked = page.pickLocator();
  await page.waitForTimeout(500);
  await page.mouse.move(20, 20);
  await page.mouse.click(20, 20);
  assert.equal(await (await picked).innerText(), 'b');
});
P('Page.cancelPickLocator', async ({ page }) => {
  const outcome = page.pickLocator().then(
    () => 'picked',
    () => 'cancelled',
  );
  await page.waitForTimeout(500);
  await page.cancelPickLocator();
  assert.equal(await outcome, 'cancelled');
});
P('Page.hideHighlight', async ({ page }) => {
  await page.setContent(button);
  await page.locator('button').highlight();
  await page.hideHighlight();
});
P('WebMCP.callTool', async ({ page, S }) => {
  await page.goto(S + '/a');
  await page.evaluate(() => {
    const tool = {
      name: 'add',
      description: 'Adds',
      inputSchema: { type: 'object', properties: { a: { type: 'number' } } },
      execute: ({ a }) => ({ content: [{ type: 'text', text: String(a + 1) }] }),
    };
    (document.modelContext ?? navigator.modelContext).registerTool(tool);
  });
  const result = await page.webmcp.callTool('add', { a: 1 });
  assert.match(JSON.stringify(result), /2/);
});
P('WebSocketRoute.[Symbol.asyncDispose]', async ({ page, S }) => {
  let route;
  await page.routeWebSocket(/\/ws/, (socket) => {
    route = socket;
  });
  await page.goto(S + '/a');
  const closed = page.evaluate(
    () =>
      new Promise((resolve) => {
        new WebSocket(`ws://${location.host}/ws`).onclose = () => resolve(true);
      }),
  );
  await expect.poll(() => !!route).toBe(true);
  await route[Symbol.asyncDispose]();
  assert.equal(await closed, true);
});

// Context and browser
P('BrowserContext.removeAllListeners', async ({ context }) => {
  let pages = 0;
  context.on('page', () => pages++);
  await context.removeAllListeners('page');
  await context.newPage();
  assert.equal(pages, 0);
});
P('BrowserContext.event:backgroundpage', ({ context }) => {
  const listener = () => {};
  context.on('backgroundpage', listener);
  context.off('backgroundpage', listener);
});
P('BrowserContext.event:close', async ({ browser }) => {
  const context = await browser.newContext();
  let closed = 0;
  context.on('close', () => closed++);
  await context.close();
  assert.equal(closed, 1);
});
P('Browser.removeAllListeners', async ({ browser }) => {
  let contexts = 0;
  browser.on('context', () => contexts++);
  await browser.removeAllListeners('context');
  await (await browser.newContext()).close();
  assert.equal(contexts, 0);
});
P('Browser.bind', async () => {
  const browser = await pw.chromium.launch({ executablePath });
  try {
    const { endpoint } = await browser.bind('probe', { host: '127.0.0.1', port: 0 });
    const client = await pw.chromium.connect(endpoint);
    assert(client.isConnected());
    await client.close();
  } finally {
    await browser.close();
  }
});
P('Browser.unbind', async () => {
  const browser = await pw.chromium.launch({ executablePath });
  try {
    const { endpoint } = await browser.bind('probe', { host: '127.0.0.1', port: 0 });
    await browser.unbind();
    await assert.rejects(pw.chromium.connect(endpoint, { timeout: 2000 }));
  } finally {
    await browser.close();
  }
});
P('Browser.[Symbol.asyncDispose]', async () => {
  const browser = await pw.chromium.launch({ executablePath });
  await browser[Symbol.asyncDispose]();
  assert.equal(browser.isConnected(), false);
});
P('CDPSession.event:close', async ({ context, page }) => {
  const session = await context.newCDPSession(page);
  let closed = 0;
  session.on('close', () => closed++);
  await page.close();
  await expect.poll(() => closed).toBe(1);
});
P('Debugger.event:pausedstatechanged', async ({ context, page }) => {
  let changes = 0;
  context.debugger.on('pausedstatechanged', () => changes++);
  await context.debugger.requestPause();
  const action = page.setContent('<p>1');
  await expect.poll(() => changes, { timeout: 3000 }).toBe(1);
  await context.debugger.resume();
  await action;
});

const server = (name, check) =>
  P('BrowserServer.' + name, async () => {
    const launched = await pw.chromium.launchServer({ executablePath });
    try {
      await check(launched);
    } finally {
      await launched.close();
    }
  });
server('wsEndpoint', async (launched) => {
  const browser = await pw.chromium.connect(launched.wsEndpoint());
  assert(browser.isConnected());
  await browser.close();
});
server('process', (launched) => assert(launched.process().pid > 0));
for (const close of ['close', 'kill', Symbol.asyncDispose])
  server(typeof close === 'symbol' ? '[Symbol.asyncDispose]' : close, async (launched) => {
    const browser = await pw.chromium.connect(launched.wsEndpoint());
    await launched[close]();
    await expect.poll(() => browser.isConnected()).toBe(false);
  });
server('event:close', async (launched) => {
  let closed = 0;
  launched.on('close', () => closed++);
  await launched.close();
  await expect.poll(() => closed).toBe(1);
});

const onPlaywrightServer = async (use, options) => {
  const script = `const { chromium } = require(process.argv[1]);
    chromium.launchServer({ executablePath: process.argv[2] }).then(server => console.log(server.wsEndpoint()));`;
  const child = spawn(process.execPath, ['-e', script, process.env.CONFORMANCE_PLAYWRIGHT, executablePath]);
  try {
    const [endpoint] = await once(child.stdout, 'data');
    const browser = await pw.chromium.connect(String(endpoint).trim(), options);
    await use(await browser.newPage());
    await browser.close();
  } finally {
    child.kill();
  }
};
P('BrowserType.connect#playwright-server', () => onPlaywrightServer(async (page) =>
  assert.equal(await page.evaluate(() => 1 + 1), 2)));
P('BrowserType.connect#exposeNetwork', ({ S }) => onPlaywrightServer(async (page) =>
  assert.equal((await page.goto(S + '/a')).status(), 200), { exposeNetwork: '*' }));

/** Attaches to a separately started browser with the given connectOverCDP options. */
async function attached(options, check, args = []) {
  const child = spawn(executablePath, [
    '--headless=new',
    '--no-sandbox',
    '--remote-debugging-port=0',
    '--user-data-dir=' + tmp('profile'),
    ...args,
  ]);
  try {
    const endpoint = await new Promise((resolve) => {
      child.stderr.on('data', (data) => {
        const match = /ws:\/\/\S+/.exec(data);
        if (match) resolve(match[0]);
      });
    });
    const browser = await pw.chromium.connectOverCDP(endpoint, options);
    await check(browser);
    await browser.close();
  } finally {
    child.kill('SIGKILL');
  }
}
P('ConnectOverCDPOptions.headers', async ({ S }) => {
  await assert.rejects(pw.chromium.connectOverCDP(S, { headers: { 'x-probe': '1' }, timeout: 3000 }));
  assert(seen.some(({ headers }) => headers['x-probe'] === '1'));
});
P('ConnectOverCDPOptions.slowMo', () =>
  attached({ slowMo: 300 }, async (browser) => {
    const page = await (await browser.newContext()).newPage();
    const start = Date.now();
    await page.mouse.click(1, 1);
    assert(Date.now() - start >= 290);
  }),
);
P('ConnectOverCDPOptions.noDefaults', () =>
  attached(
    { noDefaults: true },
    async (browser) => {
      const page = await browser.contexts()[0].newPage();
      assert.equal(await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches), true);
    },
    ['--blink-settings=preferredColorScheme=0'],
  ),
);
P('ConnectOverCDPOptions.isLocal', async () => {
  const large = tmp('large.bin');
  fs.writeFileSync(large, '');
  fs.truncateSync(large, 51 * 1024 * 1024);
  const upload = async (browser) => {
    const page = await (await browser.newContext()).newPage();
    await page.setContent('<input type=file>');
    await page.setInputFiles('input', large);
    return page.evaluate(() => document.querySelector('input').files[0].size);
  };
  await attached({ isLocal: true }, async (browser) => assert.equal(await upload(browser), 51 * 1024 * 1024));
  await attached({}, (browser) => assert.rejects(upload(browser), /larger than 50Mb/));
});
P('ConnectOverCDPOptions.artifactsDir', async ({ S }) => {
  const artifactsDir = tmp('artifacts');
  await attached({ artifactsDir }, async (browser) => {
    const page = await (await browser.newContext()).newPage();
    await page.setContent(`<a href="${S}/download">d</a>`);
    const [download] = await Promise.all([page.waitForEvent('download'), page.click('a')]);
    await download.path();
    assert(fs.readdirSync(artifactsDir, { recursive: true }).length > 0);
  });
});

// Parts of an API that work on their own, so that a partly supported API is not reported as missing.
P('BrowserContext.clearCookies#page-cookies', async ({ context, page, S }) => {
  await page.goto(S + '/a');
  await page.evaluate(() => {
    document.cookie = 'c=1';
  });
  await context.clearCookies();
  assert.equal(await page.evaluate(() => document.cookie), '');
});
P('BrowserContext.close#closes-pages', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await context.close();
  assert.equal(page.isClosed(), true);
});
P('BrowserContext.storageState#page-state', async ({ context, page, S }) => {
  await page.goto(S + '/a');
  await page.evaluate(() => {
    document.cookie = 'c=1';
    localStorage.setItem('k', 'v');
  });
  const state = await context.storageState();
  assert.equal(state.cookies[0].name, 'c');
  assert.equal(state.origins[0].localStorage[0].value, 'v');
});
P('BrowserContextOptions.strictSelectors#off', async ({ page }) => {
  await page.setContent('<p>1<p>2');
  assert.equal(await page.textContent('p', { timeout: 1500 }), '1');
});
P('Page.waitForURL#regexp-function', async ({ page, S }) => {
  await page.goto(S + '/b');
  await page.waitForURL(/b$/);
  await page.waitForURL((url) => url.pathname === '/b');
});
P('Page.event:download#waitForEvent', async ({ page, S }) => {
  await page.setContent(`<a href="${S}/download">d</a>`);
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('a')]);
  assert.equal(download.suggestedFilename(), 'f.txt');
});
P('Page.event:filechooser#waitForEvent', async ({ page }) => {
  await page.setContent('<input type=file>');
  await Promise.all([page.waitForEvent('filechooser'), page.click('input')]);
});
P('Keyboard.down#key-name', async ({ page }) => {
  await page.setContent('<input>');
  await page.locator('input').focus();
  await page.keyboard.down('Shift');
  await page.keyboard.down('A');
  assert.equal(await page.locator('input').inputValue(), 'A');
});
P('JSHandle.evaluate#style-tag', async ({ page }) => {
  const handle = await page.addStyleTag({ content: 'a{}' });
  assert.equal(await handle.evaluate((element, suffix) => element.tagName + suffix, '!'), 'STYLE!');
});
P('JSHandle.dispose#style-tag', async ({ page }) => {
  const handle = await page.addStyleTag({ content: 'a{}' });
  await handle.dispose();
  await assert.rejects(handle.evaluate((element) => element.tagName));
});
for (const [name, check] of Object.entries({
  url: (request, S) => assert.equal(request.url(), S + '/echo'),
  method: (request) => assert.equal(request.method(), 'POST'),
  headers: (request) => assert.equal(request.headers()['x-q'], '1'),
  postData: (request) => assert.equal(request.postData(), '{"a":1}'),
  postDataJSON: (request) => assert.deepEqual(request.postDataJSON(), { a: 1 }),
  resourceType: (request) => assert.equal(request.resourceType(), 'fetch'),
  isNavigationRequest: (request) => assert.equal(request.isNavigationRequest(), false),
}))
  P(`Request.${name}#in-route`, async ({ page, S }) => {
    await page.goto(S + '/a');
    let request;
    await page.route('**/echo', (route) => {
      request = route.request();
      return route.continue();
    });
    await page.evaluate(() => fetch('/echo', { method: 'POST', body: '{"a":1}', headers: { 'x-q': '1' } }));
    check(request, S);
  });

// Playwright's page methods use the first match unless strictSelectors is on.
for (const [method, selector, ...args] of [
  ['click', 'button'],
  ['dblclick', 'button'],
  ['hover', 'button'],
  ['check', 'input[type=checkbox]'],
  ['uncheck', 'input[type=checkbox]'],
  ['fill', 'input:not([type])', 'z'],
  ['focus', 'input:not([type])'],
  ['press', 'input:not([type])', 'a'],
  ['type', 'input:not([type])', 'z'],
  ['selectOption', 'select', 'a'],
  ['setInputFiles', 'input[type=file]', []],
  ['dispatchEvent', 'button', 'click'],
  ['getAttribute', 'p', 'title'],
  ['innerText', 'p'],
  ['textContent', 'p'],
  ['inputValue', 'input:not([type])'],
])
  P(`Page.${method}#first-match`, async ({ page }) => {
    const one =
      '<button>b</button><input type=checkbox><input><input type=file><select><option>a</select><p title=t>p</p>';
    await page.setContent(one + one);
    await page[method](selector, ...args, ...(method === 'dispatchEvent' ? [{}] : []), { timeout: 1500 });
  });
