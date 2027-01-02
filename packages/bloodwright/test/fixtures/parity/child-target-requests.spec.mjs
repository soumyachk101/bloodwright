import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test as base } from '@playwright/test';

const pages = {
  '/host': other => `<iframe src="${other}/frame"></iframe>`,
  '/nested': other => `<iframe src="${other}/middle"></iframe>`,
  '/middle': (other, here) => `<iframe src="${here}/frame"></iframe>`,
  '/frame': () => '<p></p><script>fetch("/api").then(r => r.text(), () => "failed").then(text => document.querySelector("p").textContent = text)</script>',
  '/worker': () => '<p></p><script>(window.worker = new Worker("/worker.js")).onmessage = e => document.querySelector("p").textContent = e.data</script>',
  '/nested-worker': () => '<p></p><script>new Worker("/outer.js").onmessage = e => document.querySelector("p").textContent = e.data</script>',
};
const scripts = {
  '/worker.js': 'importScripts("/library.js"); fetch("/api").then(r => r.text(), () => "failed").then(text => postMessage(library + text))',
  '/outer.js': 'new Worker("/worker.js").onmessage = e => postMessage(e.data)',
  '/library.js': 'self.library = "library "',
};

const test = base.extend({
  // The same server on two sites, so that a frame of the other one runs in its own process.
  site: async ({}, use) => {
    const seen = [];
    const server = createServer((request, response) => {
      seen.push({ path: request.url, headers: request.headers });
      const { port } = server.address();
      const sites = ['http://127.0.0.1:' + port, 'http://localhost:' + port];
      const here = sites[Number(request.headers.host.startsWith('localhost'))];
      const other = sites.find(site => site !== here);
      if (pages[request.url]) response.setHeader('content-type', 'text/html').end(pages[request.url](other, here));
      else if (scripts[request.url]) response.setHeader('content-type', 'text/javascript').end(scripts[request.url]);
      else if (request.url === '/secret' && !request.headers.authorization) response.writeHead(401, { 'www-authenticate': 'Basic realm="x"' }).end('denied');
      else if (request.url === '/hop') response.writeHead(302, { location: '/end' }).end();
      else response.end('server ' + request.url);
    });
    server.listen(0);
    await once(server, 'listening');
    await use({ url: 'http://127.0.0.1:' + server.address().port, seen });
    server.close();
    server.closeAllConnections();
  },
});
const path = request => new URL(request.url()).pathname;
const frameOf = page => page.frames().find(frame => frame.url().endsWith('/frame'));

for (const level of ['page', 'context']) {
  for (const [start, routed] of [
    ['/host', ['/host', '/frame', '/api']],
    ['/nested', ['/nested', '/middle', '/frame', '/api']],
    ['/worker', ['/worker', '/worker.js', '/library.js', '/api']],
    ['/nested-worker', ['/nested-worker', '/outer.js', '/library.js', '/api']],
  ]) {
    test(`${level} routes every request of ${start}`, async ({ page, context, site }) => {
      const calls = [], events = [];
      page.on('request', request => events.push(path(request)));
      await { page, context }[level].route('**/*', (route, request) => {
        calls.push(path(request));
        if (path(request) !== '/api') return route.continue();
        expect(new URL(request.frame().url()).pathname).toBe(start === '/host' || start === '/nested' ? '/frame' : start);
        return route.fulfill({ body: 'mocked' });
      });
      await page.goto(site.url + start);
      const frame = start === '/nested' ? page.frameLocator('iframe').frameLocator('iframe') : start === '/host' ? page.frameLocator('iframe') : page;
      await expect(frame.locator('p')).toHaveText(/mocked$/);
      expect(calls).toEqual(routed);
      expect(events).toEqual(routed);
      expect(site.seen.map(({ path }) => path)).not.toContain('/api');
    });
  }
}

test('routes added and removed while a cross-site frame is open', async ({ page, context, site }) => {
  await page.goto(site.url + '/host');
  await expect(page.frameLocator('iframe').locator('p')).toHaveText('server /api');
  const get = url => frameOf(page).evaluate(url => fetch(url).then(r => r.text(), error => error.name), url);
  await page.route('**/late', route => route.fulfill({ body: 'mocked' }));
  expect(await get('/late')).toBe('mocked');
  await page.route('**/gone', route => route.abort());
  expect(await get('/gone')).toBe('TypeError');
  await page.route('**/old', route => route.continue({ url: site.url.replace('127.0.0.1', 'localhost') + '/new', headers: { ...route.request().headers(), 'x-added': 'yes' } }));
  expect(await get('/old')).toBe('server /new');
  expect(site.seen.at(-1).headers['x-added']).toBe('yes');
  await context.route('**/hop', route => route.continue());
  expect(await get('/hop')).toBe('server /end');
  await page.unrouteAll();
  await context.unrouteAll();
  expect(await get('/late')).toBe('server /late');
});

test('a handler outlives its cross-site frame', async ({ page, site }) => {
  const paused = Promise.withResolvers();
  await page.route('**/api', route => paused.resolve(route));
  await page.goto(site.url + '/host');
  const route = await paused.promise;
  await page.locator('iframe').evaluate(frame => frame.remove());
  await route.fulfill({ body: 'late' }).catch(() => {});
  await page.route('**/after', route => route.fulfill({ body: 'still routed' }));
  expect(await page.evaluate(() => fetch('/after').then(r => r.text()))).toBe('still routed');
});

test('credentials answer a cross-site frame', async ({ browser, site }) => {
  const context = await browser.newContext({ httpCredentials: { username: 'user', password: 'pass' } });
  const page = await context.newPage();
  await page.goto(site.url + '/host');
  await expect(page.frameLocator('iframe').locator('p')).toHaveText('server /api');
  expect(await frameOf(page).evaluate(() => fetch('/secret').then(r => r.text()))).toBe('server /secret');
  await context.close();
});

test('extra headers and offline reach cross-site frames and workers', async ({ page, context, site }) => {
  await context.setExtraHTTPHeaders({ 'x-context': 'one' });
  await page.goto(site.url + '/host');
  await expect(page.frameLocator('iframe').locator('p')).toHaveText('server /api');
  await page.evaluate(() => { new Worker('/worker.js'); });
  await expect.poll(() => site.seen.filter(({ path }) => path === '/api').length).toBe(2);
  expect(site.seen.filter(({ path }) => path === '/api').map(({ headers }) => headers['x-context'])).toEqual(['one', 'one']);
  await page.setExtraHTTPHeaders({ 'x-page': 'two' });
  const frame = frameOf(page), worker = page.workers()[0];
  const get = () => fetch('/more').then(r => r.text(), error => error.name);
  for (const target of [frame, worker]) {
    expect(await target.evaluate(get)).toBe('server /more');
    expect(site.seen.at(-1).headers).toMatchObject({ 'x-context': 'one', 'x-page': 'two' });
  }
  await context.setOffline(true);
  for (const target of [page, frame, worker]) expect(await target.evaluate(get)).toBe('TypeError');
  await context.setOffline(false);
  for (const target of [page, frame, worker]) expect(await target.evaluate(get)).toBe('server /more');
});

test('a routed page reports no request that Chrome never pauses', async ({ page, site }) => {
  const events = [];
  await page.goto(site.url + '/middle-empty');
  page.on('request', request => events.push(request.url().split(':')[0]));
  const read = () => page.evaluate(() => fetch(URL.createObjectURL(new Blob(['blob']))).then(r => r.text()));
  expect(await read()).toBe('blob');
  expect(events).toEqual(['blob']);
  await page.route('**/*', route => route.continue());
  expect(await read()).toBe('blob');
  expect(await page.evaluate(() => fetch('/hop').then(r => r.text()))).toBe('server /end');
  expect(events).toEqual(['blob', 'http', 'http']);
});
