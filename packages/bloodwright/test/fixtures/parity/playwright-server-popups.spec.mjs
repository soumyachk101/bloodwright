import { chromium, expect, test } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Both tools connect to a browser server that stock Playwright runs.
const script = `require(process.argv[1]).chromium.launchServer({ executablePath: process.argv[2] })
  .then(server => console.log(server.wsEndpoint()));`;
// The first script of each popup records whether the context's init script ran before it.
const popup = '<title>popup</title><script>window.seen = window.early ?? "late"</script>';
const bodies = {
  '/': '<a target=_blank href=/popup></a><form target=_blank action=/popup></form><input type=file multiple>',
  '/popup': popup,
  '/sw.js': `self.answer = 42; onactivate = event => event.waitUntil(clients.claim());
    onfetch = event => { if (event.request.url.endsWith('/from-worker')) event.respondWith(new Response(${JSON.stringify(popup)}, { headers: { 'content-type': 'text/html' } })); };`,
};
let browser, directory, endpoint, origin, port, server, site;
const seen = [];
test.beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), 'playwright-server-'));
  site = createServer((request, response) => {
    seen.push(request);
    const path = request.url.split('?')[0];
    if (path === '/private' && request.headers.authorization !== 'Basic ' + btoa('me:secret')) {
      return response.writeHead(401, { 'www-authenticate': 'Basic realm=x' }).end();
    }
    if (path === '/redirect') return response.writeHead(302, { location: '/popup' }).end();
    response.writeHead(200, { 'content-type': path === '/sw.js' ? 'text/javascript' : 'text/html' }).end(bodies[path] ?? popup);
  });
  await new Promise(resolve => site.listen(0, resolve));
  port = site.address().port;
  origin = 'http://localhost:' + port;
  server = spawn(process.execPath, ['-e', script, process.env.PARITY_PLAYWRIGHT, process.env.PARITY_BROWSER]);
  endpoint = String((await once(server.stdout, 'data'))[0]).trim();
  browser = await chromium.connect(endpoint);
});
test.afterAll(async () => {
  await browser.close();
  site.close();
  server.kill();
  await once(server, 'exit');
  rmSync(directory, { recursive: true, force: true });
});

async function start(options, prepare) {
  const context = await browser.newContext(options);
  await prepare?.(context);
  const page = await context.newPage();
  await page.goto(origin);
  return { context, page };
}
async function open(page, fn, arg) {
  const [opened] = await Promise.all([page.waitForEvent('popup'), page.evaluate(fn, arg)]);
  return opened;
}
const register = page => page.evaluate(async () => {
  const controlled = new Promise(resolve => { navigator.serviceWorker.oncontrollerchange = resolve; });
  await navigator.serviceWorker.register('/sw.js');
  await controlled;
});

const kinds = {
  'a page': () => void window.open('/popup'),
  'a page without an opener': () => void window.open('/popup', '', 'noopener'),
  'a page of another site': () => void window.open(location.origin.replace('localhost', '127.0.0.1') + '/popup'),
  'a redirect': () => void window.open('/redirect'),
  'a link': () => document.querySelector('a').click(),
  'a form': () => document.forms[0].submit(),
  'a blob: URL': html => void window.open(URL.createObjectURL(new Blob([html], { type: 'text/html' }))),
  'document.write()': html => {
    const opened = window.open('about:blank');
    opened.document.write(html);
    opened.document.close();
  },
  'about:blank': () => { const opened = window.open('about:blank'); opened.seen = opened.early ?? 'late'; },
  'no URL': () => { const opened = window.open(); opened.seen = opened.early ?? 'late'; },
  'a page opened later': () => { window.open('about:blank').location = '/popup'; },
  'a page from a service worker': () => void window.open('/from-worker'),
};
for (const [name, fn] of Object.entries(kinds)) {
  test('init scripts run first in a popup with ' + name, async () => {
    const { context, page } = await start({}, context => context.addInitScript(() => { window.early = 'early'; }));
    if (name.endsWith('service worker')) await register(page);
    for (let i = 0; i < 5; i++) {
      const [opened] = await Promise.all([context.waitForEvent('page'), page.evaluate(fn, popup)]);
      expect(await (await opened.waitForFunction(() => window.seen)).jsonValue()).toBe('early');
      await opened.close();
    }
    await context.close();
  });
}

test('another client of the server does not let popups run early', async () => {
  const other = await chromium.connect(endpoint);
  const others = await other.newContext();
  await others.route('**/*', route => route.continue());
  await others.newPage();
  const { context, page } = await start({}, context => context.addInitScript(() => { window.early = 'early'; }));
  await register(page);
  for (const fn of Object.values(kinds)) {
    for (let i = 0; i < 3; i++) {
      const [opened] = await Promise.all([context.waitForEvent('page'), page.evaluate(fn, popup)]);
      expect(await (await opened.waitForFunction(() => window.seen)).jsonValue()).toBe('early');
      await opened.close();
    }
  }
  expect(others.pages()).toHaveLength(1);
  await context.close();
  await other.close();
});

test('a call from a popup that closes at once still arrives', async () => {
  let calls = 0;
  const { context, page } = await start({}, context => context.exposeFunction('count', () => { calls++; }));
  for (let i = 0; i < 40; i++) {
    const opened = await open(page, () => { window.open('about:blank').count(); });
    await opened.close();
  }
  expect(calls).toBe(40);
  await context.close();
});

test('a removed init script does not run', async () => {
  let script;
  const { context, page } = await start({}, async context => { script = await context.addInitScript(() => { window.early = 1; }); });
  await script.dispose();
  const opened = await open(page, () => void window.open('/popup'));
  await expect.poll(() => opened.evaluate(() => window.seen)).toBe('late');
  await context.close();
});

test('a popup has the options of its context from the start', async () => {
  const { context, page } = await start({ userAgent: 'remote', locale: 'de-DE', timezoneId: 'Asia/Tokyo', colorScheme: 'dark', viewport: { width: 500, height: 400 },
    deviceScaleFactor: 3, extraHTTPHeaders: { 'x-own': '1' }, httpCredentials: { username: 'me', password: 'secret' } });
  const blank = page.waitForEvent('popup');
  expect(await page.evaluate(() => {
    const opened = window.open('about:blank');
    return [opened.navigator.userAgent, opened.navigator.language, new opened.Intl.DateTimeFormat().resolvedOptions().timeZone,
      opened.matchMedia('(prefers-color-scheme: dark)').matches, opened.devicePixelRatio];
  })).toEqual(['remote', 'de-DE', 'Asia/Tokyo', true, 3]);
  await blank;
  await context.setExtraHTTPHeaders({ 'x-own': '2' });
  const opened = await open(page, () => void window.open('/private'));
  await expect(opened).toHaveTitle('popup');
  const request = seen.findLast(({ url }) => url === '/private');
  expect([request.headers['x-own'], request.headers['user-agent']]).toEqual(['2', 'remote']);
  await context.close();
});

test('offline mode and JavaScript settings reach popups', async () => {
  const { context, page } = await start({});
  await context.setOffline(true);
  const count = seen.length;
  const opened = await open(page, () => void window.open('/popup?offline'));
  await opened.waitForTimeout(300);
  expect(seen.length).toBe(count);
  await context.setOffline(false);
  await opened.goto(origin + '/popup');
  await context.close();
  const still = await start({ javaScriptEnabled: false });
  const [plain] = await Promise.all([still.page.waitForEvent('popup'), still.page.click('a', { force: true }).catch(() => still.page.evaluate(() => document.querySelector('a').click()))]);
  await expect(plain).toHaveTitle('popup');
  expect(await plain.evaluate(() => window.seen)).toBeUndefined();
  await still.context.close();
});

for (const features of ['', 'noopener']) {
  test('the first request of a popup is routed and reported' + (features && ' without an opener'), async () => {
    const events = [];
    const { context, page } = await start({}, async context => {
      await context.route('**/routed', async route => {
        await new Promise(resolve => setTimeout(resolve, 100));
        await route.fulfill({ contentType: 'text/html', body: popup });
      });
      await context.route('**/changed', route => route.continue({ headers: { ...route.request().headers(), 'x-route': '1' } }));
      for (const event of ['request', 'requestfinished']) context.on(event, request => events.push(event + ' ' + new URL(request.url()).pathname));
      context.on('response', response => events.push('response ' + response.status()));
    });
    events.length = 0;
    for (const path of ['/routed', '/changed']) {
      const [opened] = await Promise.all([context.waitForEvent('page'), page.evaluate(args => void window.open(args[0], '', args[1]), [path, features])]);
      await expect(opened).toHaveTitle('popup');
      await expect.poll(() => events).toEqual(['request ' + path, 'response 200', 'requestfinished ' + path]);
      events.length = 0;
    }
    expect(seen.findLast(({ url }) => url === '/changed').headers['x-route']).toBe('1');
    expect(seen.some(({ url }) => url === '/routed')).toBe(false);
    await context.close();
  });
}

test('a HAR has the first request of each popup', async () => {
  const path = join(directory, 'popups.har');
  const { context, page } = await start({ recordHar: { path } });
  for (const features of ['', 'noopener']) {
    const [opened] = await Promise.all([context.waitForEvent('page'), page.evaluate(features => void window.open('/popup?' + features, '', features), features)]);
    await expect(opened).toHaveTitle('popup');
  }
  await context.close();
  const { log } = JSON.parse(readFileSync(path, 'utf8'));
  expect(log.entries.filter(({ request }) => request.url.includes('/popup')).map(({ request, response, time }) => [request.url, response.status, time > 0]))
    .toEqual([[origin + '/popup?', 200, true], [origin + '/popup?noopener', 200, true]]);
});

test('the first script of a popup can call exposed functions and open routed sockets', async () => {
  const calls = [];
  const { context, page } = await start({}, async context => {
    await context.exposeFunction('double', value => { calls.push(value); return value * 2; });
    await context.routeWebSocket('**/socket', socket => socket.onMessage(message => socket.send('echo ' + message)));
  });
  const opened = await open(page, html => {
    const opened = window.open('about:blank');
    opened.document.write(html);
    opened.document.close();
  }, `<script>
    double(4).then(value => { window.doubled = value; });
    const socket = new WebSocket('ws://localhost:${port}/socket');
    socket.onopen = () => socket.send('hi');
    socket.onmessage = ({ data }) => { window.received = data; };
  </script>`);
  await expect.poll(() => opened.evaluate(() => [window.doubled, window.received])).toEqual([8, 'echo hi']);
  expect(calls).toEqual([4]);
  await context.close();
});

test('popups know their opener and answer dialogs', async () => {
  const { context, page } = await start({});
  const opened = await open(page, () => void window.open('/popup'));
  expect(await opened.opener()).toBe(page);
  expect(context.pages()).toEqual([page, opened]);
  opened.on('dialog', dialog => dialog.accept('typed'));
  expect(await opened.evaluate(() => prompt('name'))).toBe('typed');
  expect(await page.evaluate(() => confirm('sure'))).toBe(false);
  await context.close();
});

test('a context reports its service workers', async () => {
  const { context, page } = await start({});
  const [worker] = await Promise.all([context.waitForEvent('serviceworker'), register(page)]);
  expect(context.serviceWorkers()).toEqual([worker]);
  expect(worker.url()).toBe(origin + '/sw.js');
  expect(await worker.evaluate(() => self.answer)).toBe(42);
  const closed = new Promise(resolve => worker.on('close', resolve));
  await context.close();
  await closed;
  const blocked = await start({ serviceWorkers: 'block' });
  await blocked.page.evaluate(() => { void navigator.serviceWorker.register('/sw.js'); });
  expect(blocked.context.serviceWorkers()).toEqual([]);
  await blocked.context.close();
});

test('uploads send the contents of files', async () => {
  const { context, page } = await start({});
  const path = join(directory, 'local.txt');
  writeFileSync(path, 'from disk');
  const input = page.locator('input');
  const read = () => input.evaluate(async element => Promise.all([...element.files].map(async file => [file.name, file.type, await file.text()])));
  await input.setInputFiles(path);
  expect(await read()).toEqual([['local.txt', 'text/plain', 'from disk']]);
  await input.setInputFiles([{ name: 'a.json', mimeType: 'application/json', buffer: Buffer.from('{}') }]);
  expect(await read()).toEqual([['a.json', 'application/json', '{}']]);
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), input.click()]);
  await chooser.setFiles([path]);
  expect(await read()).toEqual([['local.txt', 'text/plain', 'from disk']]);
  await context.close();
});
