import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { expect, test as base } from '@playwright/test';

const html = {
  '/host': other => `<iframe src="${other}/frame"></iframe>`,
  '/frame': () => '<p></p><script>fetch("/api", { method: "POST", body: "sent" }).then(r => r.text()).then(text => document.querySelector("p").textContent = text)</script>',
  '/worker': () => '<p></p><script>new Worker("/worker.js").onmessage = e => document.querySelector("p").textContent = e.data</script>',
};

const test = base.extend({
  // The same server on two sites, so that a frame of the other one runs in its own process.
  site: async ({}, use) => {
    const server = createServer((request, response) => {
      const { port } = server.address();
      if (html[request.url]) response.setHeader('content-type', 'text/html').end(html[request.url]('http://localhost:' + port));
      else if (request.url === '/worker.js') response.setHeader('content-type', 'text/javascript').end('fetch("/api").then(r => r.text()).then(text => postMessage(text))');
      else response.setHeader('content-type', 'text/plain').end('server ' + request.url);
    });
    server.listen(0);
    await once(server, 'listening');
    await use('http://127.0.0.1:' + server.address().port);
    server.close();
    server.closeAllConnections();
  },
});

async function record(browser, path, options, run) {
  const context = await browser.newContext({ recordHar: { path, ...options } });
  await run(await context.newPage(), context);
  await context.close();
  const { entries, pages } = JSON.parse(readFileSync(path, 'utf8')).log;
  return entries.map(({ request, response, pageref, _wasFulfilled, _wasContinued }) => ({
    url: request.method + ' ' + new URL(request.url).pathname, posted: request.postData?.text, status: response.status,
    size: response.content.size, text: response.content.text, file: response.content._file,
    onPage: pages ? pageref === pages[0].id : undefined, _wasFulfilled, _wasContinued,
  }));
}

test('records a cross-site frame', async ({ browser, site }, testInfo) => {
  const entries = await record(browser, testInfo.outputPath('a.har'), {}, async page => {
    await page.goto(site + '/host');
    await expect(page.frames()[1].locator('p')).toHaveText('server /api');
  });
  expect(entries).toMatchObject([
    { url: 'GET /host', status: 200, onPage: true },
    { url: 'GET /frame', status: 200, text: html['/frame'](), onPage: true },
    { url: 'POST /api', posted: 'sent', status: 200, size: 11, text: 'server /api', onPage: true },
  ]);
});

test('records a worker', async ({ browser, site }, testInfo) => {
  const entries = await record(browser, testInfo.outputPath('a.har'), {}, async page => {
    await page.goto(site + '/worker');
    await expect(page.locator('p')).toHaveText('server /api');
  });
  expect(entries).toMatchObject([
    { url: 'GET /worker', status: 200 },
    { url: 'GET /worker.js', status: 200, text: expect.stringContaining('postMessage'), onPage: true },
    { url: 'GET /api', status: 200, size: 11, text: 'server /api', onPage: true },
  ]);
});

test('attaches the bodies of a cross-site frame', async ({ browser, site }, testInfo) => {
  const entries = await record(browser, testInfo.outputPath('a.har'), { content: 'attach', urlFilter: '**/api' }, async page => {
    await page.goto(site + '/host');
    await expect(page.frames()[1].locator('p')).toHaveText('server /api');
  });
  expect(entries).toHaveLength(1);
  expect(readFileSync(testInfo.outputPath(entries[0].file), 'utf8')).toBe('server /api');
});

for (const [kind, path, frame] of [['cross-site frame', '/host', 1], ['worker', '/worker', 0]]) {
  test('records how a route answered a ' + kind, async ({ browser, site }, testInfo) => {
    const open = async (page, text) => {
      await page.goto(site + path);
      await expect(page.frames()[frame].locator('p')).toHaveText(text);
    };
    const entries = await record(browser, testInfo.outputPath('a.har'), { urlFilter: '**/api' }, async page => {
      await page.route('**/api', route => route.fulfill({ contentType: 'text/plain', body: 'mocked' }));
      await open(page, 'mocked');
      await page.unroute('**/api');
      await page.route('**/api', route => route.continue());
      await open(page, 'server /api');
    });
    expect(entries).toMatchObject([
      { status: 200, text: 'mocked', _wasFulfilled: true },
      { status: 200, text: 'server /api', _wasContinued: true },
    ]);
  });
}
