import { expect } from '@playwright/test';
import { test } from './server.mjs';

// Opens /ws in the page and logs what happens to it.
const open = (page, { protocols, binaryType = 'blob', path = '/ws' } = {}) => page.evaluate(({ protocols, binaryType, path }) => {
  window.log = [];
  const socket = window.socket = new WebSocket(path, protocols);
  socket.binaryType = binaryType;
  socket.addEventListener('open', () => window.log.push('open ' + socket.protocol));
  socket.onmessage = async ({ data, origin }) => window.log.push([typeof data === 'string' ? data : data.constructor.name + ' ' + [...new Uint8Array(data instanceof Blob ? await data.arrayBuffer() : data)], origin.startsWith('ws:')].join(' '));
  socket.onerror = () => window.log.push('error');
  socket.onclose = ({ code, reason, wasClean }) => window.log.push(['close', code, reason, wasClean].join(' '));
}, { protocols, binaryType, path });
const log = page => expect.poll(() => page.evaluate(() => window.log));

test('answers a socket without a server', async ({ page, url }) => {
  let route;
  const received = [], closed = [];
  await page.routeWebSocket(/\/ws$/, socket => {
    route = socket;
    socket.onMessage(message => { received.push(message); socket.send('re:' + message); });
    socket.onClose((code, reason) => closed.push([code, reason]));
  });
  await page.goto(url + '/a');
  await open(page, { protocols: ['p1', 'p2'] });
  await log(page).toEqual(['open p1']);
  expect([route.url(), route.protocols()]).toEqual([url.replace('http', 'ws') + '/ws', ['p1', 'p2']]);
  await page.evaluate(() => { window.socket.send('one'); window.socket.send('two'); });
  await log(page).toEqual(['open p1', 're:one true', 're:two true']);
  await page.evaluate(() => window.socket.send(new Uint8Array([1, 2, 255])));
  await expect.poll(() => received.length).toBe(3);
  expect(received[2].equals(Buffer.from([1, 2, 255]))).toBe(true);
  route.send(Buffer.from([7, 8]));
  await expect.poll(() => page.evaluate(() => window.log.at(-1))).toBe('Blob 7,8 true');
  await route.close({ code: 3008, reason: 'done' });
  await expect.poll(() => page.evaluate(() => window.log.at(-1))).toBe('close 3008 done true');
  expect(await page.evaluate(() => [window.socket.readyState, WebSocket.CLOSED, window.socket.OPEN, window.socket instanceof WebSocket])).toEqual([3, 3, 1, true]);
  await expect.poll(() => closed).toEqual([[3008, 'done']]);
});

test('closes from the page', async ({ page, url }) => {
  const closed = [];
  await page.routeWebSocket('**/ws', socket => socket.onClose((code, reason) => { closed.push([code, reason]); return socket.close({ code, reason }); }));
  await page.goto(url + '/a');
  await open(page);
  await log(page).toEqual(['open ']);
  expect(await page.evaluate(() => { try { window.socket.close(1001); } catch (error) { return error.message; } })).toContain('The close code must be either 1000, or between 3000 and 4999');
  await page.evaluate(() => window.socket.close(3002, 'bye'));
  await log(page).toEqual(['open ', 'close 3002 bye true']);
  expect(closed[0]).toEqual([3002, 'bye']);
});

test('sends before open wait for the handler', async ({ page, url }) => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.routeWebSocket('**/ws', async socket => { await gate; socket.send('first'); });
  await page.goto(url + '/a');
  await open(page, { binaryType: 'arraybuffer' });
  expect(await page.evaluate(() => { try { window.socket.send('x'); } catch (error) { return error.message; } })).toContain('Still in CONNECTING state');
  expect(await page.evaluate(() => window.log)).toEqual([]);
  release();
  await log(page).toEqual(['open ', 'first true']);
});

test('sits between the page and the server', async ({ page, url }) => {
  const seen = [];
  await page.routeWebSocket('**/ws', socket => {
    const server = socket.connectToServer();
    expect(() => socket.connectToServer()).toThrow('Already connected to the server');
    expect(() => server.connectToServer()).toThrow('connectToServer must be called on the page-side WebSocketRoute');
    socket.onMessage(message => { seen.push('page ' + message); server.send(message); });
    server.onMessage(message => { seen.push('server ' + message); socket.send(message + '!'); });
    server.onClose(code => { seen.push('server closed ' + code); return socket.close({ code: 3001 }); });
  });
  await page.goto(url + '/a');
  await open(page);
  await log(page).toEqual(['open ']);
  await page.evaluate(() => window.socket.send('ping'));
  await log(page).toEqual(['open ', 'hi! true']);
  expect(seen).toEqual(['page ping', 'server hi']);
});

test('forwards by default, and lets other sockets through', async ({ page, url }) => {
  let routed = 0;
  await page.routeWebSocket('**/ws', socket => { routed++; socket.connectToServer(); });
  await page.goto(url + '/a');
  for (const path of ['/ws', '/other']) {
    await open(page, { path });
    await log(page).toEqual(['open ']);
    await page.evaluate(() => window.socket.send('ping'));
    await log(page).toEqual(['open ', 'hi true']);
    await page.evaluate(() => window.socket.close());
    await expect.poll(() => page.evaluate(() => window.log.at(-1))).toMatch(/^close 1005/);
    expect(await page.evaluate(() => window.socket.readyState)).toBe(3);
  }
  expect(routed).toBe(1);
});

test('page routes come before context routes, newest first', async ({ page, context, url }) => {
  const names = [];
  const route = (target, pattern, name) => target.routeWebSocket(pattern, () => { names.push(name); });
  await page.goto(url + '/a'); // Routes also apply to a page that is already open.
  await route(context, /./, 'context old');
  await route(context, address => address.pathname === '/context', 'context new');
  await route(page, '**/ws', 'page old');
  await route(page, '**/ws', 'page new');
  for (const path of ['/ws', '/context', '/rest']) {
    await open(page, { path });
    await log(page).toEqual(['open ']);
  }
  const second = await context.newPage();
  await second.goto(url + '/a');
  await open(second);
  await log(second).toEqual(['open ']);
  expect(names).toEqual(['page new', 'context new', 'context old', 'context old']);
});

test('works in frames and closes with the document', async ({ page, url }) => {
  const closed = [];
  await page.routeWebSocket('**/ws', socket => { socket.onMessage(message => socket.send('frame ' + message)); socket.onClose(code => closed.push(code)); });
  await page.goto(url + '/frame');
  const frame = page.frames()[1];
  expect(await frame.evaluate(() => new Promise(resolve => {
    const socket = new WebSocket('/ws');
    socket.onopen = () => socket.send('a');
    socket.onmessage = ({ data }) => resolve(data);
  }))).toBe('frame a');
  await page.goto(url + '/a');
  await expect.poll(() => closed).toEqual([undefined]);
});
