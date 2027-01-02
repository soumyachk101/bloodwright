import { chromium, expect, test } from '@playwright/test';
import { createServer } from 'node:http';

// The first script of each popup records what it starts with.
const popup = `<title>popup</title><script>window.seen = [window.early ?? 'late', navigator.userAgent,
  Intl.DateTimeFormat().resolvedOptions().timeZone, navigator.language, matchMedia('(prefers-color-scheme: dark)').matches]</script>`;
let browser, origin, site;
const headers = [];
test.beforeAll(async () => {
  site = createServer((request, response) => {
    if (request.url === '/popup') headers.push(request.headers['x-test']);
    if (request.url === '/download') return response.writeHead(200, { 'content-disposition': 'attachment; filename=a.txt' }).end('file');
    response.writeHead(200, { 'content-type': 'text/html' })
      .end(request.url === '/' ? '<a target=_blank href=/popup>link</a><form target=_blank method=post action=/popup></form>' : popup);
  });
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + site.address().port;
});
test.beforeEach(async () => { browser = await chromium.launch({ executablePath: process.env.PARITY_BROWSER }); });
test.afterEach(() => browser.close());
test.afterAll(() => site.close());

const kinds = {
  'window.open()': () => void window.open('/popup'),
  'window.open() without an opener': () => void window.open('/popup', '', 'noopener'),
  'a link': () => document.querySelector('a').click(),
  'a form': () => document.forms[0].submit(),
};
for (const [kind, open] of Object.entries(kinds)) {
  test('a popup from ' + kind + ' starts with the context options', async () => {
    const context = await browser.newContext({ userAgent: 'popups', timezoneId: 'Asia/Tokyo', locale: 'fr-FR',
      colorScheme: 'dark', extraHTTPHeaders: { 'x-test': 'sent' } });
    await context.addInitScript(() => { window.early = 'early'; });
    const page = await context.newPage();
    await page.goto(origin);
    headers.length = 0;
    for (let i = 0; i < 5; i++) {
      const [opened] = await Promise.all([context.waitForEvent('page'), page.evaluate(open)]);
      expect(opened.url()).toBe(origin + '/popup');
      await opened.waitForLoadState();
      expect(await opened.evaluate(() => window.seen)).toEqual(['early', 'popups', 'Asia/Tokyo', 'fr-FR', true]);
      expect(await opened.title()).toBe('popup');
      await opened.close();
    }
    expect(headers).toEqual(Array(5).fill('sent'));
  });

  test('a popup from ' + kind + ' uses the context routes', async () => {
    const context = await browser.newContext();
    await context.route('**/popup', route => route.fulfill({ contentType: 'text/html', body: '<title>routed</title>' }));
    const page = await context.newPage();
    await page.goto(origin);
    const [opened] = await Promise.all([context.waitForEvent('page'), page.evaluate(open)]);
    await expect(opened).toHaveTitle('routed');
    expect(opened.url()).toBe(origin + '/popup');
  });
}

test('popups that close at once are reported', async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(origin);
  const closing = [() => void window.open('/popup').close(), () => void window.open('/download'), () => void window.open('/download', '', 'noopener')];
  for (const open of closing) {
    for (let i = 0; i < 5; i++) {
      const [opened] = await Promise.all([context.waitForEvent('page'), page.evaluate(open)]);
      expect(opened.url()).toBe('');
    }
  }
});

test('a shared browser reports popups to each client', async () => {
  const server = await chromium.launchServer({ executablePath: process.env.PARITY_BROWSER });
  const clients = await Promise.all([1, 2].map(() => chromium.connect(server.wsEndpoint())));
  const contexts = await Promise.all(clients.map(client => client.newContext()));
  for (const context of contexts) {
    await context.addInitScript(() => { window.early = 'early'; });
    const page = await context.newPage();
    await page.goto(origin);
    for (const open of Object.values(kinds)) {
      const [opened] = await Promise.all([context.waitForEvent('page'), page.evaluate(open)]);
      expect(opened.url()).toBe(origin + '/popup');
      await opened.waitForLoadState();
      expect(await opened.evaluate(() => window.seen[0])).toBe('early');
      await opened.close();
    }
  }
  expect(contexts.map(context => context.pages().length)).toEqual([1, 1]);
  await server.close();
});
