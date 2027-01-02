import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { passesOnBothTools } from './fixtures/both-tools.js';

const chrome = process.env.BLOODWRIGHT_TEST_CHROME;
const live = { skip: !chrome && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 120_000 };
const cli = fileURLToPath(new URL('../cli.js', import.meta.url));

// Each page moves the tab to the other site, so its commands are often cut off by the navigation.
const redirects = checks => `
  import { createServer } from 'node:http';
  import { test, expect } from '@playwright/test';
  let server, port;
  test.beforeAll(async () => {
    server = createServer((request, response) => {
      const count = Number(new URL(request.url, 'http://x').searchParams.get('n'));
      response.setHeader('content-type', 'text/html');
      const host = request.headers.host.startsWith('127') ? 'localhost' : '127.0.0.1';
      response.end('<title>Page ' + count + '</title><h1>' + (count ? 'moving' : 'done') + '</h1><button>go</button><input>'
        + (count ? '<script>setTimeout(()=>{location.href="http://' + host + ':' + port + '/?n=' + (count - 1) + '"},15)</script>' : ''));
    });
    await new Promise(resolve => server.listen(0, resolve));
    port = server.address().port;
  });
  test.afterAll(() => server.close());
  const open = page => page.goto('http://127.0.0.1:' + port + '/?n=15', { waitUntil: 'commit' });
  const wait = { timeout: 10_000 };
  const pause = () => new Promise(done => setTimeout(done, 1));
  const done = page => page.getByText('done').count();
  for (const [name, check] of Object.entries({
${checks}
  })) test(name + ' during redirects between sites', async ({ page }) => { await open(page); await check(page); });
`;

const checks = `
    text: page => expect(page.locator('h1')).toHaveText('done', wait),
    title: page => expect(page).toHaveTitle('Page 0', wait),
    hidden: page => expect(page.getByText('moving')).not.toBeVisible(wait).then(() => expect(page.locator('h1')).toHaveText('done', wait)),
    aria: page => expect(page.locator('body')).toMatchAriaSnapshot('- heading "done"', wait),
    css: page => expect(page.locator('h1', { hasText: 'x' }).or(page.getByText('done'))).toHaveCSS('display', 'block', wait),
    count: async page => { while (!await done(page)) await pause(); },
    visible: async page => { while (!await page.getByText('done').isVisible()) await pause(); },
    waitFor: page => page.getByText('done').waitFor(wait),
    read: async page => { while (await page.locator('h1').textContent() !== 'done') await pause(); },
    click: async page => { while (!await done(page)) await page.locator('button').click(); },
    press: async page => { while (!await done(page)) await page.locator('input').press('a'); },
    typing: async page => { while (!await done(page)) await page.locator('input').pressSequentially('abcdef'); },
    hover: async page => { while (!await done(page)) await page.locator('button').hover(); },
    dblclick: async page => { while (!await done(page)) await page.locator('button').dblclick(); },
    focus: async page => { while (!await done(page)) await page.locator('button').focus(); },
    evaluate: async page => { await page.getByText('done').evaluate(e => e.textContent); },
`;

test('assertions, reads and actions survive redirects between sites', live, t => passesOnBothTools(t, redirects(checks), chrome));

// Not run on Playwright: Chrome can leave its fill() without an answer here too.
test('fill survives redirects between sites', live, async t => {
  const root = await mkdtemp(join(tmpdir(), 'bloodwright-navigation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'fill.spec.mjs');
  await writeFile(path, redirects(`
    fill: async page => { while (!await done(page)) await page.locator('input').fill('abc'); },
  `));
  const { stdout } = await promisify(execFile)(process.execPath, [cli, 'test', '--reporter', 'summary', path, '--executable-path', chrome]);
  assert.match(stdout, /1 passed, 0 failed, 0 skipped/);
});

// Not run on Playwright: it only passes there when the modules are faster than its own steps.
test('a click after a navigation waits for the module scripts that the page is starting', live, async t => {
  const root = await mkdtemp(join(tmpdir(), 'bloodwright-modules-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'modules.spec.mjs');
  await writeFile(path, `
    import { createServer } from 'node:http';
    import { test, expect } from '@playwright/test';
    let server, origin;
    test.beforeAll(async () => {
      server = createServer((request, response) => {
        const { pathname } = new URL(request.url, 'http://x');
        if (pathname === '/hangs.js') return;
        if (pathname.endsWith('.js')) {
          response.setHeader('content-type', 'text/javascript');
          const source = pathname === '/start.js' ? 'import("/app.js")' : \`
            if (location.pathname === '/moves') document.body.style.paddingTop = '200px';
            document.querySelector('button').onclick = event => { event.target.textContent = 'clicked'; };\`;
          setTimeout(() => response.end(source), pathname === '/app.js' ? 100 : 0);
          return;
        }
        response.setHeader('content-type', 'text/html');
        response.end('<link rel="modulepreload" href="/start.js"><button>ready</button><script>import("/start.js")'
          + (pathname === '/hangs' ? ';import("/hangs.js")' : '') + '</script>');
      });
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      origin = 'http://127.0.0.1:' + server.address().port;
    });
    test.afterAll(() => { server.closeAllConnections(); server.close(); });
    for (const path of ['/', '/moves', '/hangs']) test('click on ' + path, async ({ page }) => {
      await page.goto(origin + path);
      await page.locator('button').click({ timeout: 2_000 });
      await expect(page.locator('button')).toHaveText('clicked', { timeout: 1_000 });
    });
  `);
  const { stdout } = await promisify(execFile)(process.execPath, [cli, 'test', '--reporter', 'summary', path, '--executable-path', chrome]);
  assert.match(stdout, /3 passed, 0 failed/);
});

const navigationStates = `
  import { createServer } from 'node:http';
  import { test, expect } from '@playwright/test';
  let server, port, refusedUrl, reloads = 0;
  const url = path => 'http://127.0.0.1:' + port + path;
  test.beforeAll(async () => {
    server = createServer((request, response) => {
      const route = new URL(request.url, 'http://x').pathname;
      if (route === '/x.js') return;
      if (route === '/slow.js' || route === '/timeout.js') {
        setTimeout(() => {
          response.setHeader('content-type', 'text/javascript');
          response.end('window.loaded = true');
        }, 180);
        return;
      }
      if (route === '/timeout') {
        setTimeout(() => {
          response.setHeader('content-type', 'text/html');
          response.end('<script src=/timeout.js></script>');
        }, 180);
        return;
      }
      response.setHeader('content-type', 'text/html');
      if (route === '/redirect') {
        response.end('<script>location.href="/old"</script><script src=/x.js></script>');
      } else if (route === '/late-redirect') {
        response.end('<script>onload=()=>setTimeout(()=>location.href="/old",100)</script>');
      } else if (route === '/replace-state') {
        setTimeout(() => response.end('<p>state</p><script>setInterval(()=>history.replaceState(0,"","#"+Math.random()),5)</script>'), 100);
      } else if (route === '/stream') {
        response.write('<p>one</p>' + ' '.repeat(2000));
        setTimeout(() => response.end('<p>two</p>'), 180);
      } else if (route === '/old') {
        response.statusCode = 201;
        response.end('<script>window.marker="old"</script><p>old</p>');
      } else if (route === '/new') {
        response.statusCode = 202;
        response.end('<script>window.marker="new"</script><p>new</p><script src=/x.js></script>');
      } else if (route === '/dom') {
        response.end('<p>dom</p><script src=/x.js async></script>');
      } else if (route === '/idle') {
        response.end('<p>idle</p><script src=/slow.js></script>');
      } else if (route === '/reload') {
        reloads++;
        if (reloads === 1) response.end('<p>first</p>');
        else {
          response.statusCode = 202;
          response.end('<script>window.marker="reloaded"</script><p>reloaded</p><script src=/x.js></script>');
        }
      } else response.end('<p>' + route + '</p>');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
    const refused = createServer();
    await new Promise(resolve => refused.listen(0, '127.0.0.1', resolve));
    refusedUrl = 'http://127.0.0.1:' + refused.address().port + '/';
    await new Promise(resolve => refused.close(resolve));
  });
  test.afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  test('commit returns the new response and document before load', async ({ page }) => {
    await page.goto(url('/old'));
    const response = await page.goto(url('/new'), { waitUntil: 'commit', timeout: 4000 });
    expect(response.status()).toBe(202);
    expect(response.url()).toBe(url('/new'));
    await expect(page.locator('p')).toHaveText('new');
    expect(await page.evaluate(() => window.marker)).toBe('new');
  });

  test('the body is complete after commit', async ({ page }) => {
    const response = await page.goto(url('/stream'), { waitUntil: 'commit', timeout: 4000 });
    expect(await response.text()).toContain('two');
  });

  test('a same-document navigation waits for the document it is in', async ({ page }) => {
    await page.goto(url('/idle'), { waitUntil: 'commit', timeout: 4000 });
    await page.goto(url('/idle') + '#a');
    expect(await page.evaluate(() => window.loaded)).toBe(true);
  });

  test('a page that redirects itself still gets to the state', async ({ page }) => {
    for (const [route, waitUntil] of [['/redirect', 'domcontentloaded'], ['/redirect', 'load'], ['/redirect', 'networkidle'], ['/late-redirect', 'networkidle']]) {
      const response = await page.goto(url(route), { waitUntil, timeout: 4000 });
      expect(response.url()).toBe(url(route));
      expect(page.url()).toBe(url('/old'));
    }
  });

  test('history.replaceState in the old page does not end a reload', async ({ page }) => {
    await page.goto(url('/replace-state'));
    expect((await page.reload()).status()).toBe(200);
  });

  test('history in one document, and at its ends', async ({ page }) => {
    await page.goto(url('/plain'));
    await page.goto(url('/plain') + '#a');
    await page.goBack();
    expect(page.url()).toBe(url('/plain'));
    await page.goForward();
    expect(page.url()).toBe(url('/plain') + '#a');
    await page.goForward();
    expect(page.url()).toBe(url('/plain') + '#a');
  });

  test('a reused page starts without the previous document', async ({ page }) => {
    expect(await page.evaluate(() => window.marker)).toBeUndefined();
  });

  test('domcontentloaded does not wait for async scripts', async ({ page }) => {
    const response = await page.goto(url('/dom'), { waitUntil: 'domcontentloaded', timeout: 4000 });
    expect(response.status()).toBe(200);
    await expect(page.locator('p')).toHaveText('dom');
    expect(await page.evaluate(() => document.readyState)).toBe('interactive');
  });

  test('load remains supported', async ({ page }) => {
    await page.goto(url('/plain'), { waitUntil: 'load', timeout: 4000 });
    expect(await page.evaluate(() => document.readyState)).toBe('complete');
  });

  test('networkidle waits for requests and the idle interval', async ({ page }) => {
    const started = Date.now();
    await page.goto(url('/idle'), { waitUntil: 'networkidle', timeout: 4000 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(600);
    expect(await page.evaluate(() => document.readyState)).toBe('complete');
  });

  test('same-document navigations return for every state', async ({ page }) => {
    await page.goto(url('/plain'));
    await page.waitForLoadState('networkidle');
    for (const waitUntil of ['commit', 'domcontentloaded', 'load', 'networkidle']) {
      const started = Date.now();
      await page.goto(url('/plain') + '#' + waitUntil, { waitUntil, timeout: 4000 });
      expect(page.url()).toBe(url('/plain') + '#' + waitUntil);
      expect(Date.now() - started).toBeLessThan(1000);
    }
  });

  test('reload supports commit', async ({ page }) => {
    await page.goto(url('/reload'));
    const response = await page.reload({ waitUntil: 'commit', timeout: 4000 });
    expect(response.status()).toBe(202);
    await expect(page.locator('p')).toHaveText('reloaded');
    expect(await page.evaluate(() => window.marker)).toBe('reloaded');
  });

  test('invalid states reject before navigation', async ({ page }) => {
    await page.goto(url('/plain'));
    for (const method of ['goto', 'reload']) {
      const action = method === 'goto' ? page.goto(url('/new'), { waitUntil: 'invalid', timeout: 4000 })
        : page.reload({ waitUntil: 'invalid', timeout: 4000 });
      await expect(action).rejects.toThrow('waitUntil: expected one of (load|domcontentloaded|networkidle|commit)');
    }
    expect(page.url()).toBe(url('/plain'));
  });

  test('connection errors still reject', async ({ page }) => {
    await expect(page.goto(refusedUrl, { waitUntil: 'commit', timeout: 4000 })).rejects.toThrow('net::ERR_CONNECTION_REFUSED');
  });

  test('timeout covers the whole navigation', async ({ page }) => {
    await expect(page.goto(url('/timeout'), { waitUntil: 'load', timeout: 300 })).rejects.toThrow('Timeout 300ms exceeded');
  });
`;

test('navigation waitUntil matches Playwright', live, t => passesOnBothTools(t, navigationStates, chrome));

// Not in Playwright too: there a reload can fail while Chrome is still changing pages.
test('reload and history work right after commit', live, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bloodwright-commit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'commit.spec.mjs');
  await writeFile(path, `
    import { createServer } from 'node:http';
    import { test, expect } from '@playwright/test';
    test('reload and history', async ({ page }) => {
      const counts = new Map();
      const server = createServer((request, response) => {
        if (request.url === '/x.js') return;
        response.setHeader('content-type', 'text/html');
        const count = (counts.get(request.url) ?? 0) + 1;
        counts.set(request.url, count);
        if (request.url === '/new') response.end('<p>new</p><script src=/x.js></script>');
        else setTimeout(() => response.end('<p>' + request.url + ' ' + count + '</p>'), count > 1 ? 40 : 0);
      });
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const url = path => 'http://127.0.0.1:' + server.address().port + path;
      const commit = { waitUntil: 'commit', timeout: 4000 };
      const text = () => page.evaluate(() => document.querySelector('p')?.textContent);
      try {
        for (let round = 0; round < 15; round++) {
          await page.goto(url('/old'));
          await page.goto(url('/new'), commit);
          await page.goBack();
          expect(await text()).toContain('/old');
          await page.goForward(commit);
          await expect(page.locator('p')).toHaveText('new');
          await page.goto(url('/count' + round), commit);
          await page.reload();
          expect(await text()).toBe('/count' + round + ' 2');
        }
      } finally {
        server.closeAllConnections();
        server.close();
      }
    });
  `);
  const { stdout } = await promisify(execFile)(process.execPath, [cli, 'test', '--reporter', 'summary', path, '--executable-path', chrome]);
  assert.match(stdout, /1 passed, 0 failed/);
});
