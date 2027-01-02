import { expect, test } from '@playwright/test';
import { createServer } from 'node:http';

let origin, server;
test.beforeAll(async () => {
  server = createServer((request, response) => {
    const script = request.url === '/sw.js';
    response.writeHead(200, { 'content-type': script ? 'text/javascript' : 'text/html' });
    response.end(script ? 'self.answer = 42; self.onmessage = event => console.log("got", event.data);' : '<title>sw</title>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
});
test.afterAll(() => server.close());

const register = page => page.evaluate(async () => {
  await navigator.serviceWorker.register('/sw.js');
  await navigator.serviceWorker.ready;
});

test('a context reports its service workers', async ({ page, context }) => {
  expect(context.serviceWorkers()).toEqual([]);
  await page.goto(origin);
  const [worker] = await Promise.all([context.waitForEvent('serviceworker'), register(page)]);
  expect(context.serviceWorkers()).toEqual([worker]);
  expect(worker.url()).toBe(origin + '/sw.js');
  expect(await worker.evaluate(() => self.answer)).toBe(42);
  expect(await (await worker.evaluateHandle(() => ({ a: 1 }))).jsonValue()).toEqual({ a: 1 });
  const [message] = await Promise.all([
    context.waitForEvent('console'),
    page.evaluate(async () => (await navigator.serviceWorker.ready).active.postMessage('hi')),
  ]);
  expect([message.text(), message.page(), message.worker()]).toEqual(['got hi', null, worker]);
});

test('a service worker does not reach the next test', async ({ page, context }) => {
  await page.goto(origin);
  expect(context.serviceWorkers()).toEqual([]);
  expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)).toBe(0);
});

test('a service worker ends with its context', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(origin);
  const [worker] = await Promise.all([context.waitForEvent('serviceworker'), register(page)]);
  const closed = new Promise(resolve => worker.on('close', resolve));
  await context.close();
  await closed;
});
