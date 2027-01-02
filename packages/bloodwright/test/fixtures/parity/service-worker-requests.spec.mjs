import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { expect, test as base } from '@playwright/test';

const files = {
  '/': ['text/html', '<script>window.ready = navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready)</script>'],
  '/sw.js': ['text/javascript', 'addEventListener("activate", e => e.waitUntil(clients.claim())); addEventListener("fetch", e => { if (e.request.url.endsWith("/proxied")) e.respondWith(fetch("/inner")); })'],
};
const test = base.extend({
  site: async ({}, use) => {
    const seen = [];
    const server = createServer((request, response) => {
      seen.push({ path: request.url, headers: request.headers });
      const [type, body] = files[request.url] ?? ['text/plain', 'server ' + request.url];
      response.setHeader('content-type', type).end(body);
    });
    server.listen(0);
    await once(server, 'listening');
    await use({ url: 'http://127.0.0.1:' + server.address().port, seen });
    server.close();
    server.closeAllConnections();
  },
});
const open = async (page, context, url) => {
  const [worker] = await Promise.all([context.waitForEvent('serviceworker'), page.goto(url + '/')]);
  await page.evaluate(() => window.ready);
  return worker;
};
const read = url => fetch(url).then(response => response.text(), () => 'failed');

test('reports the requests of a service worker on the context', async ({ page, context, site }) => {
  const onPage = [], onContext = [];
  page.on('request', request => onPage.push(new URL(request.url()).pathname));
  context.on('request', request => onContext.push(request));
  const worker = await open(page, context, site.url);
  const [response, text] = await Promise.all([context.waitForEvent('response', r => r.url().endsWith('/own')), worker.evaluate(read, '/own')]);
  expect(text).toBe('server /own');
  expect(await response.text()).toBe('server /own');
  const request = response.request();
  expect(request.serviceWorker()).toBe(worker);
  expect(() => request.frame()).toThrow('Service Worker requests do not have an associated frame.');
  expect(() => response.frame()).toThrow('Service Worker requests do not have an associated frame.');
  expect(onContext.map(request => [new URL(request.url()).pathname, request.serviceWorker() === worker])).toEqual([['/', false], ['/sw.js', true], ['/own', true]]);
  expect(onContext[0].serviceWorker()).toBe(null);
  expect(onPage).toEqual(['/']);
});

test('only context routes see them', async ({ page, context, site }) => {
  const worker = await open(page, context, site.url);
  await page.route('**/own', route => route.fulfill({ body: 'page' }));
  expect(await worker.evaluate(read, '/own')).toBe('server /own');
  await context.route('**/own', route => route.fulfill({ body: route.request().serviceWorker() === worker ? 'context' : 'wrong' }));
  expect(await worker.evaluate(read, '/own')).toBe('context');
  await context.unroute('**/own');
  expect(await worker.evaluate(read, '/own')).toBe('server /own');
});

test('a context route covers the script and what the worker fetches for a page', async ({ page, context, site }) => {
  const routed = [];
  await context.route(/sw\.js|proxied|inner/, async route => {
    routed.push([new URL(route.request().url()).pathname, route.request().serviceWorker() !== null]);
    await route.continue();
  });
  await open(page, context, site.url);
  await page.waitForFunction(() => navigator.serviceWorker.controller);
  const [response, text] = await Promise.all([page.waitForResponse('**/proxied'), page.evaluate(read, '/proxied')]);
  expect(text).toBe('server /inner');
  expect(response.fromServiceWorker()).toBe(true);
  expect(routed).toEqual([['/sw.js', true], ['/inner', true]]);
});

test('context headers and offline reach it', async ({ page, context, site }) => {
  const worker = await open(page, context, site.url);
  await context.setExtraHTTPHeaders({ 'x-extra': '1' });
  await worker.evaluate(read, '/extra');
  expect(site.seen.find(({ path }) => path === '/extra').headers['x-extra']).toBe('1');
  await context.setOffline(true);
  expect(await worker.evaluate(read, '/own')).toBe('failed');
  await context.setOffline(false);
  expect(await worker.evaluate(read, '/own')).toBe('server /own');
});

test('HAR files record them without a page', async ({ browser, site }, testInfo) => {
  const path = testInfo.outputPath('worker.har');
  const context = await browser.newContext({ recordHar: { path } });
  await context.route('**/mocked', route => route.fulfill({ contentType: 'text/plain', body: 'mocked' }));
  const page = await context.newPage();
  const worker = await open(page, context, site.url);
  await worker.evaluate(read, '/own');
  await worker.evaluate(read, '/mocked');
  await page.waitForFunction(() => navigator.serviceWorker.controller);
  await page.evaluate(read, '/proxied');
  await context.close();
  const { entries, pages } = JSON.parse(readFileSync(path, 'utf8')).log;
  expect(pages.length).toBe(1);
  const summary = entries.map(({ request, response, pageref, _frameref, _wasFulfilled }) => [new URL(request.url).pathname, response.status,
    response.content.text, pageref !== undefined, _frameref !== undefined, _wasFulfilled]);
  // The page reads the body of /inner as it arrives, so Chrome keeps none for the worker.
  expect(summary.filter(([name]) => name !== '/').sort(([a], [b]) => a.localeCompare(b))).toEqual([
    ['/inner', 200, '', false, false, undefined],
    ['/mocked', 200, 'mocked', false, false, true],
    ['/own', 200, 'server /own', false, false, undefined],
    ['/proxied', 200, 'server /inner', true, true, undefined],
    ['/sw.js', 200, files['/sw.js'][1], false, false, undefined],
  ]);
});
