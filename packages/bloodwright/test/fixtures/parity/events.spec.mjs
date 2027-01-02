import { existsSync } from 'node:fs';
import { expect } from '@playwright/test';
import { test } from './server.mjs';

const record = (target, names) => {
  const seen = [];
  for (const name of names) target.on(name, () => seen.push(name));
  return seen;
};

test('request events reach the page and its context in order', async ({ page, context, url }) => {
  const names = ['request', 'response', 'requestfinished'];
  const onPage = record(page, names), onContext = record(context, names);
  const finished = context.waitForEvent('requestfinished');
  const response = await page.goto(url + '/a');
  const request = await finished;
  expect(onPage).toEqual(names);
  expect(onContext).toEqual(names);
  expect([request.url(), request.method(), request.resourceType(), request.isNavigationRequest()]).toEqual([url + '/a', 'GET', 'document', true]);
  expect(request.frame() === page.mainFrame()).toBe(true);
  expect(await request.response() === response).toBe(true);
  expect(response.request() === request).toBe(true);
  expect((await page.requests()).length).toBe(1);
});

test('a failed request reports its error', async ({ page, url }) => {
  const failed = page.waitForEvent('requestfailed');
  await page.goto('http://localhost:1/').catch(() => {});
  const request = await failed;
  expect(request.failure().errorText).toMatch(/^net::ERR_/);
  expect(await request.response()).toBe(null);
});

test('a posted body is readable', async ({ page, url }) => {
  await page.goto(url + '/a');
  const sent = page.waitForEvent('request');
  await page.evaluate(() => { void fetch('/echo', { method: 'POST', body: JSON.stringify({ a: 'é' }) }); });
  const request = await sent;
  expect(request.postData()).toBe('{"a":"é"}');
  expect(request.postDataJSON()).toEqual({ a: 'é' });
  expect(request.resourceType()).toBe('fetch');
});

test('console messages have text, arguments and a location', async ({ page, context, url }) => {
  await page.goto(url + '/a');
  const onContext = context.waitForEvent('console');
  const waiting = page.waitForEvent('console');
  await page.evaluate(() => console.warn('q', { a: 1 }, [1, , 3], null, undefined, NaN, -0, 5n));
  const message = await waiting;
  expect(await onContext === message).toBe(true);
  expect([message.type(), message.text()]).toEqual(['warning', 'q {a: 1} [1, empty, 3] null undefined NaN 0 undefined']);
  expect(await message.args()[1].jsonValue()).toEqual({ a: 1 });
  expect(typeof message.location().lineNumber).toBe('number');
  expect(message.timestamp()).toBeGreaterThan(1e12);
  expect(message.worker()).toBe(null);
  expect(message.page() === page).toBe(true);
});

test('a browser log entry is a console message', async ({ page, url }) => {
  await page.goto(url + '/a');
  const waiting = page.waitForEvent('console', message => message.location().url.endsWith('x.png'));
  await page.evaluate(() => { const image = new Image(); image.src = 'http://localhost:1/x.png'; });
  const message = await waiting;
  expect(message.type()).toBe('error');
  expect(message.text()).toContain('Failed to load resource');
  expect(message.location().url).toBe('http://localhost:1/x.png');
});

test('message and error history restarts at a navigation', async ({ page, url }) => {
  await page.goto(url + '/a');
  await page.evaluate(() => { console.log('one'); setTimeout(() => { throw new TypeError('first'); }); });
  await expect.poll(async () => (await page.pageErrors()).length).toBe(1);
  await page.goto(url + '/b');
  await page.evaluate(() => console.log('two'));
  expect((await page.consoleMessages()).map(m => m.text())).toEqual(['two']);
  expect((await page.consoleMessages({ filter: 'all' })).map(m => m.text())).toEqual(['one', 'two']);
  expect((await page.pageErrors()).length).toBe(0);
  expect((await page.pageErrors({ filter: 'all' })).map(e => e.message)).toEqual(['first']);
  await page.clearConsoleMessages();
  await page.clearPageErrors();
  expect((await page.consoleMessages({ filter: 'all' })).length).toBe(0);
  expect((await page.pageErrors({ filter: 'all' })).length).toBe(0);
});

test('an uncaught error reaches the page and the context', async ({ page, context, url }) => {
  const onPage = page.waitForEvent('pageerror'), onContext = context.waitForEvent('weberror');
  await page.goto(url + '/a');
  await page.evaluate(() => { setTimeout(() => { throw new TypeError('broken: badly'); }); });
  const error = await onPage, webError = await onContext;
  expect([error.name, error.message]).toEqual(['TypeError', 'broken: badly']);
  expect(error.stack).toContain('TypeError: broken: badly');
  expect(webError.error() === error).toBe(true);
  expect(webError.page() === page).toBe(true);
  expect(typeof webError.location().line).toBe('number');
});

test('dialogs are answered by listeners or dismissed', async ({ page, context, url }) => {
  expect(await page.evaluate(() => confirm('x'))).toBe(false);
  const closed = [];
  context.on('dialogclosed', dialog => closed.push(dialog.message()));
  context.once('dialog', async dialog => {
    expect(dialog.page() === page).toBe(true);
    expect([dialog.type(), dialog.defaultValue()]).toEqual(['prompt', 'd']);
    await dialog.accept('zz');
  });
  expect(await page.evaluate(() => prompt('m', 'd'))).toBe('zz');
  await expect.poll(() => closed).toEqual(['m']);
  let error;
  page.once('dialog', async dialog => { await dialog.accept(); error = await dialog.accept().catch(e => e); });
  await page.evaluate(() => alert(1));
  await expect.poll(() => error?.message).toContain('Cannot accept dialog which is already handled!');
});

test('a page reports the dialog that closed', async ({ page }) => {
  let opened;
  page.once('dialog', dialog => { opened = dialog; void dialog.dismiss(); });
  const [closed] = await Promise.all([page.waitForEvent('dialogclosed'), page.evaluate(() => { alert('bye'); })]);
  expect(closed === opened).toBe(true);
});

test('frame and page lifecycle events reach the context', async ({ context, url }) => {
  const names = ['page', 'frameattached', 'framenavigated', 'framedetached', 'pageload', 'pageclose'];
  const seen = record(context, names);
  const page = await context.newPage();
  await page.goto(url + '/a');
  await page.evaluate(() => new Promise(done => {
    const frame = document.createElement('iframe');
    frame.src = '/b';
    frame.onload = () => { frame.remove(); done(); };
    document.body.append(frame);
  }));
  await page.close();
  expect(seen.filter((name, i) => name !== seen[i - 1])).toEqual(['page', 'framenavigated', 'pageload', 'frameattached', 'framenavigated', 'framedetached', 'pageclose']);
});

test('a popup has an opener and the settings of its context', async ({ page, context, url }) => {
  await context.addInitScript(() => { window.marker = 7; });
  await page.goto(url + '/a');
  const onContext = context.waitForEvent('page');
  const [popup] = await Promise.all([page.waitForEvent('popup'), page.evaluate(() => { window.open('/b'); })]);
  await popup.waitForLoadState();
  expect(await onContext === popup).toBe(true);
  expect(popup.url()).toBe(url + '/b');
  expect(await popup.evaluate(() => window.marker)).toBe(7);
  expect(await popup.opener() === page).toBe(true);
  expect(await page.opener()).toBe(null);
  expect(context.pages().length).toBe(2);
  const closed = popup.waitForEvent('close');
  await popup.evaluate(() => { setTimeout(() => window.close()); });
  await closed;
  expect(context.pages().length).toBe(1);
});

test('a worker evaluates, logs and closes', async ({ page, url }) => {
  await page.goto(url + '/a');
  const logged = page.waitForEvent('console');
  const [worker] = await Promise.all([page.waitForEvent('worker'), page.evaluate(() => {
    const source = URL.createObjectURL(new Blob(['self.value = 5; console.log("hi")']));
    window.worker = new Worker(source);
  })]);
  expect(worker.url()).toMatch(/^blob:/);
  expect((await logged).worker() === worker).toBe(true);
  expect(await worker.evaluate(x => self.value + x, 2)).toBe(7);
  expect(await (await worker.evaluateHandle(() => ({ a: 1 }))).jsonValue()).toEqual({ a: 1 });
  expect(page.workers()).toHaveLength(1);
  await Promise.all([worker.waitForEvent('close'), page.evaluate(() => window.worker.terminate())]);
  expect(page.workers()).toHaveLength(0);
});

test('a websocket reports a failed connection', async ({ page, url }) => {
  await page.goto(url + '/a');
  const [socket] = await Promise.all([page.waitForEvent('websocket'), page.evaluate(() => { new WebSocket('ws://localhost:1/x'); })]);
  expect(socket.url()).toBe('ws://localhost:1/x');
  if (!socket.isClosed()) await socket.waitForEvent('close').catch(() => {});
});

test('a websocket reports its frames and close', async ({ page, url }) => {
  await page.goto(url + '/a');
  const [socket] = await Promise.all([page.waitForEvent('websocket'), page.evaluate(() => {
    window.socket = new WebSocket('ws://' + location.host + '/ws');
    window.opened = new Promise(resolve => { window.socket.onopen = resolve; });
  })]);
  expect(socket.isClosed()).toBe(false);
  const sent = socket.waitForEvent('framesent'), received = socket.waitForEvent('framereceived');
  await page.evaluate(() => window.opened.then(() => window.socket.send('x')));
  expect((await sent).payload).toBe('x');
  expect((await received).payload).toBe('hi');
  await Promise.all([socket.waitForEvent('close'), page.evaluate(() => window.socket.close())]);
  expect(socket.isClosed()).toBe(true);
});

test('a redirect links two requests', async ({ page, url }) => {
  const seen = [];
  page.on('request', request => seen.push(request));
  const response = await page.goto(url + '/redirect');
  expect(seen.map(request => request.url())).toEqual([url + '/redirect', url + '/a']);
  expect(seen[1].redirectedFrom() === seen[0] && seen[0].redirectedTo() === seen[1]).toBe(true);
  expect((await seen[0].response()).status()).toBe(302);
  expect(response.request() === seen[1]).toBe(true);
});

test('a cross-origin preflight is reported alike', async ({ page, url }) => {
  await page.goto(url + '/a');
  const seen = [];
  page.on('request', request => seen.push(request.method()));
  await page.evaluate(target => fetch(target, { headers: { 'x-a': '1' } }), url.replace('localhost', '127.0.0.1') + '/cors');
  expect(seen).toEqual(['GET']);
});

test('a download can be read, saved and deleted', async ({ page, context, url }) => {
  const seen = [];
  context.on('download', download => seen.push(download));
  await page.setContent(`<a href="${url}/download">d</a>`);
  const waiting = page.waitForEvent('download');
  await page.locator('a').click();
  const download = await waiting;
  expect(seen.length === 1 && seen[0] === download).toBe(true);
  let text = '';
  for await (const chunk of await download.createReadStream()) text += chunk;
  expect(text).toBe('data');
  const path = await download.path();
  await download.delete();
  expect(existsSync(path)).toBe(false);
  expect((await download.saveAs(path + '-copy').catch(error => error)).message).toContain('has been closed');
});

test('a canceled download fails', async ({ page, url }) => {
  await page.setContent(`<a href="${url}/stream">d</a>`);
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('a').click()]);
  await download.cancel();
  expect(await download.failure()).toBe('canceled');
  expect((await download.path().catch(error => error)).message).toContain('canceled');
});

test('on() receives downloads and file choosers', async ({ page, url }) => {
  const seen = [];
  page.on('download', () => seen.push('download'));
  page.on('filechooser', async chooser => {
    await chooser.setFiles([{ name: 'a', mimeType: 'text/plain', buffer: Buffer.from('1') }]);
    seen.push('filechooser');
  });
  await page.setContent(`<a href="${url}/download">d</a><input type=file>`);
  await page.locator('input').click();
  await expect.poll(() => seen).toEqual(['filechooser']);
  await page.locator('a').click();
  await expect.poll(() => seen).toEqual(['filechooser', 'download']);
  expect(await page.evaluate(() => document.querySelector('input').files.length)).toBe(1);
});

for (const [behavior, finished] of [['wait', 2], ['ignoreErrors', 0]]) {
  test('removeAllListeners with ' + behavior, async ({ page, context }) => {
    let done = 0, calls = 0;
    for (const target of [page, context]) {
      target.on('console', async () => {
        calls++;
        await new Promise(resolve => setTimeout(resolve, 200));
        done++;
        if (behavior === 'ignoreErrors') throw new Error('ignored');
      });
    }
    await page.evaluate(() => console.log(1));
    await expect.poll(() => calls).toBe(2);
    await Promise.all([page, context].map(target => target.removeAllListeners('console', { behavior })));
    expect(done).toBe(finished);
    await page.evaluate(() => console.log(2));
    expect(calls).toBe(2);
    await new Promise(resolve => setTimeout(resolve, 250));
  });
}

test('a cross-site frame reports requests and messages', async ({ page, url }) => {
  await page.goto(url + '/a');
  const requested = page.waitForEvent('request', request => request.url().includes('/b'));
  await page.evaluate(src => {
    const frame = document.createElement('iframe');
    frame.src = src;
    document.body.append(frame);
  }, url.replace('localhost', '127.0.0.1') + '/b');
  const request = await requested;
  const frame = request.frame();
  expect(frame.parentFrame() === page.mainFrame()).toBe(true);
  await frame.waitForLoadState?.();
  const logged = page.waitForEvent('console', message => message.text() === 'inner');
  await frame.evaluate(() => console.log('inner'));
  expect((await logged).page() === page).toBe(true);
});
