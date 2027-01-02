import assert from 'node:assert/strict';
import { test } from './server.mjs';

const names = cookies => cookies.map(({ name }) => name).sort();

test('cookies are added, filtered by URL and cleared', async ({ context, page, url }) => {
  await context.addCookies([
    { name: 'site', value: '1', url },
    { name: 'deep', value: '2', url: url + '/dir/page' },
    { name: 'sub', value: '3', domain: '.example.test', path: '/', secure: true, httpOnly: true, sameSite: 'None' },
    { name: 'kept', value: '4', domain: 'other.test', path: '/', expires: Math.floor(Date.now() / 1000) + 3600 },
  ]);
  const all = await context.cookies();
  assert.deepEqual(names(all), ['deep', 'kept', 'site', 'sub']);
  assert.deepEqual(all.find(({ name }) => name === 'site'), {
    name: 'site', value: '1', domain: 'localhost', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax',
  });
  assert.equal(all.find(({ name }) => name === 'deep').path, '/dir');
  assert.deepEqual(names(await context.cookies(url)), ['site']);
  assert.deepEqual(names(await context.cookies([url + '/dir/x', 'https://a.example.test/'])), ['deep', 'site', 'sub']);
  assert.deepEqual(names(await context.cookies('http://a.example.test/')), []);
  assert.deepEqual(names(await context.cookies('https://example.test/')), ['sub']);
  await page.goto(url + '/a');
  assert.equal(await page.evaluate(() => document.cookie), 'site=1');
  await context.clearCookies({ name: /^s/ });
  assert.deepEqual(names(await context.cookies()), ['deep', 'kept']);
  await context.clearCookies({ domain: 'other.test' });
  assert.deepEqual(names(await context.cookies()), ['deep']);
  await context.clearCookies();
  assert.deepEqual(await context.cookies(), []);
});

test('invalid cookies are refused', async ({ context, url }) => {
  await assert.rejects(context.addCookies([{ name: 'a', value: 'b' }]), /Cookie should have a url or a domain\/path pair/);
  await assert.rejects(context.addCookies([{ name: 'a', value: 'b', url, path: '/' }]), /Cookie should have either url or path/);
  await assert.rejects(context.addCookies([{ name: 'a', value: 'b', url, domain: 'x' }]), /Cookie should have either url or domain/);
  await assert.rejects(context.addCookies([{ name: 'a', value: 'b', url, expires: -5 }]), /Cookie should have a valid expires/);
  await assert.rejects(context.addCookies([{ name: 'a', value: 'b', url: 'about:blank' }]), /Blank page can not have cookie "a"/);
});

const fill = async () => {
  localStorage.setItem('theme', 'dark');
  const request = indexedDB.open('app', 2);
  request.onupgradeneeded = () => {
    request.result.createObjectStore('items', { keyPath: 'id' }).createIndex('byTag', ['tag', 'id'], { unique: true });
    request.result.createObjectStore('loose', { autoIncrement: true });
  };
  const db = await new Promise(resolve => { request.onsuccess = () => resolve(request.result); });
  const write = db.transaction(['items', 'loose'], 'readwrite');
  write.objectStore('items').add({ id: 1, tag: 'x', list: [1, null, 'two'] });
  const cyclic = { when: new Date(5), map: new Map([['k', new Set([1n])]]), bytes: new Uint8Array([1, 2]), nothing: undefined };
  cyclic.self = cyclic;
  write.objectStore('loose').add(cyclic, 'odd');
  await new Promise(resolve => { write.oncomplete = resolve; });
  db.close();
  const file = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('dir', { create: true }))
    .getFileHandle('note.txt', { create: true });
  const writable = await file.createWritable();
  await writable.write('hello');
  await writable.close();
};

const read = async () => {
  const request = indexedDB.open('app');
  const db = await new Promise(resolve => { request.onsuccess = () => resolve(request.result); });
  const get = (store, key) => new Promise(resolve => {
    const found = db.transaction(store).objectStore(store).get(key);
    found.onsuccess = () => resolve(found.result);
  });
  const item = await get('items', 1), odd = await get('loose', 'odd');
  const index = db.transaction('items').objectStore('items').index('byTag');
  const result = {
    version: db.version, item, unique: index.unique, when: odd.when.getTime(), big: odd.map.get('k').has(1n),
    bytes: [...odd.bytes], cyclic: odd.self === odd, nothing: 'nothing' in odd && odd.nothing === undefined,
    theme: localStorage.getItem('theme'),
  };
  db.close();
  const directory = await (await navigator.storage.getDirectory()).getDirectoryHandle('dir');
  return { ...result, note: await (await (await directory.getFileHandle('note.txt')).getFile()).text() };
};

test('storage state carries IndexedDB and files to another context', async ({ context, page, browser, url }) => {
  await page.goto(url + '/a');
  await page.evaluate(fill);
  assert.deepEqual(Object.keys((await context.storageState()).origins[0]).sort(), ['localStorage', 'origin']);
  const state = await context.storageState({ indexedDB: true, opfs: true });
  assert.deepEqual(state.origins[0], {
    origin: url,
    localStorage: [{ name: 'theme', value: 'dark' }],
    indexedDB: [{ name: 'app', version: 2, stores: [
      { name: 'items', keyPath: 'id', autoIncrement: false,
        indexes: [{ name: 'byTag', keyPathArray: ['tag', 'id'], multiEntry: false, unique: true }],
        records: [{ value: { id: 1, tag: 'x', list: [1, null, 'two'] } }] },
      { name: 'loose', autoIncrement: true, indexes: [], records: [{ key: 'odd', valueEncoded: ['o',
        'when', { d: new Date(5).toJSON() }, 'map', ['m', 'k', ['s', { bi: '1' }]],
        'bytes', { ta: { b: 'AQI=', k: 'ui8' } }, 'nothing', { v: 'undefined' }, 'self', { ref: 1 }] }] },
    ] }],
    opfs: [{ path: 'dir', type: 'directory' }, { path: 'dir/note.txt', type: 'file', base64: 'aGVsbG8=' }],
  });
  const other = await browser.newContext({ storageState: state });
  const restored = await other.newPage();
  await restored.goto(url + '/a');
  assert.deepEqual(await restored.evaluate(read), {
    version: 2, item: { id: 1, tag: 'x', list: [1, null, 'two'] }, unique: true, when: 5, big: true, bytes: [1, 2],
    cyclic: true, nothing: true, theme: 'dark', note: 'hello',
  });
  await other.close();
});

test('storage state keeps origins whose pages moved on or closed', async ({ context, page, url }) => {
  await page.goto(url + '/a');
  await page.evaluate(() => localStorage.setItem('first', '1'));
  await page.goto('about:blank');
  const second = url.replace('localhost', '127.0.0.1');
  const other = await context.newPage();
  await other.goto(second + '/a');
  await other.evaluate(() => localStorage.setItem('second', '2'));
  await other.close();
  const { origins } = await context.storageState();
  assert.deepEqual(origins.map(({ origin }) => origin).sort(), [second, url].sort());
  assert.equal(context.pages().length, 1);
});

test('setStorageState replaces cookies and storage', async ({ context, page, url }) => {
  await context.addCookies([{ name: 'old', value: '1', url }]);
  await page.goto(url + '/a');
  await page.evaluate(fill);
  await context.setStorageState({
    cookies: [{ name: 'new', value: '2', domain: 'localhost', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }],
    origins: [{ origin: url, localStorage: [{ name: 'fresh', value: 'yes' }] }],
  });
  await page.goto(url + '/a');
  assert.equal(await page.evaluate(() => document.cookie), 'new=2');
  assert.deepEqual(await page.evaluate(async () => [{ ...localStorage }, (await indexedDB.databases()).length]), [{ fresh: 'yes' }, 0]);
  await context.setStorageState({ cookies: [], origins: [] });
  assert.deepEqual(await context.storageState({ indexedDB: true }), { cookies: [], origins: [] });
});

test('clearPermissions resets what was granted', async ({ context, page, url }) => {
  const state = () => page.evaluate(async () => (await navigator.permissions.query({ name: 'geolocation' })).state);
  await page.goto(url + '/a');
  const initial = await state();
  await context.grantPermissions(['geolocation']);
  assert.equal(await state(), 'granted');
  await context.clearPermissions();
  assert.equal(await state(), initial);
});

test('extra headers come from the context and the page', async ({ context, page, url }) => {
  const headers = async target => JSON.parse(await (await target.goto(url + '/echo')).text());
  await context.setExtraHTTPHeaders({ 'X-Shared': 'context', 'X-Only': '1' });
  await page.setExtraHTTPHeaders({ 'x-shared': 'page' });
  const first = await headers(page);
  assert.deepEqual([first['x-shared'], first['x-only']], ['page', '1']);
  const other = await context.newPage();
  assert.equal((await headers(other))['x-shared'], 'context');
  assert.equal((await (await context.request.get(url + '/echo')).json())['x-only'], '1');
  await context.setExtraHTTPHeaders({});
  const last = await headers(page);
  assert.deepEqual([last['x-shared'], last['x-only']], ['page', undefined]);
  await assert.rejects(context.setExtraHTTPHeaders({ count: 1 }), /Expected value of header "count" to be String, but "number" is found/);
  await assert.rejects(page.setExtraHTTPHeaders({ count: 1 }), /Expected value of header "count" to be String/);
});

test('HTTP credentials answer basic authentication', async ({ context, page, url }) => {
  await assert.rejects(page.goto(url + '/auth'), /ERR_INVALID_AUTH_CREDENTIALS/);
  await context.setHTTPCredentials({ username: 'user', password: 'pass' });
  assert.equal((await page.goto(url + '/auth')).status(), 200);
  assert.equal(await page.title(), 'In');
  assert.equal((await context.request.get(url + '/auth')).status(), 200);
  const other = await context.newPage();
  assert.equal((await other.goto(url + '/auth')).status(), 200);
});

test('wrong, missing and foreign HTTP credentials are not accepted', async ({ browser, url }) => {
  const refused = /ERR_INVALID_AUTH_CREDENTIALS/;
  for (const [credentials, expected] of [
    [{ username: 'user', password: 'bad' }, 401], [null, refused], [{ username: 'user', password: 'pass', origin: 'http://other.test' }, refused],
  ]) {
    const context = await browser.newContext();
    await context.setHTTPCredentials(credentials);
    const page = await context.newPage();
    const outcome = await page.goto(url + '/auth').then(response => response.status(), error => error.message);
    if (expected === refused) assert.match(String(outcome), refused);
    else assert.equal(outcome, expected);
    assert.equal((await context.request.get(url + '/auth')).status(), 401);
    await context.close();
  }
});

const timesOut = async (action, limit = 1_500) => {
  const started = performance.now();
  await assert.rejects(action, error => error.name === 'TimeoutError');
  assert.ok(performance.now() - started < limit, 'took ' + (performance.now() - started) + ' ms');
};

test('default timeouts apply to actions, waits and navigations', async ({ context, page, url }) => {
  context.setDefaultTimeout(150);
  await timesOut(page.locator('#missing').click());
  await timesOut(page.waitForEvent('console'));
  await timesOut(context.waitForEvent('page'));
  // Playwright Test sets its own navigation default, which the context's general one leaves alone.
  assert.equal((await page.goto(url + '/slow?ms=400')).status(), 200);
  page.setDefaultTimeout(150);
  await timesOut(page.goto(url + '/slow'));
  const third = await context.newPage();
  third.setDefaultTimeout(0);
  third.setDefaultNavigationTimeout(150);
  await timesOut(third.goto(url + '/slow'));
  const other = await context.newPage();
  context.setDefaultNavigationTimeout(200);
  await timesOut(other.goto(url + '/slow'));
  await timesOut(other.locator('#missing').click());
});

test('a context reports its pages and its own end', async ({ browser }) => {
  const context = await browser.newContext();
  const events = [];
  context.on('close', value => events.push(value === context));
  const first = await context.newPage();
  const second = await context.newPage();
  assert.deepEqual(context.pages(), [first, second]);
  await first.close();
  assert.deepEqual(context.pages(), [second]);
  assert.equal(context.isClosed(), false);
  const waiting = context.waitForEvent('page');
  const pageWaiting = second.waitForEvent('console');
  const closed = context.waitForEvent('close');
  const failures = Promise.all([assert.rejects(waiting, /bye/), assert.rejects(pageWaiting, /bye/)]);
  await context.close({ reason: 'bye' });
  await failures;
  assert.equal(await closed, context);
  assert.deepEqual(events, [true]);
  assert.equal(context.isClosed(), true);
  assert.equal(second.isClosed(), true);
  await context.close();
  assert.deepEqual(events, [true]);
});

test('await using closes pages and contexts', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page[Symbol.asyncDispose]();
  assert.equal(page.isClosed(), true);
  await context[Symbol.asyncDispose]();
  assert.equal(context.isClosed(), true);
});

test('listeners can be counted and removed', async ({ context }) => {
  let calls = 0;
  const listener = () => { calls++; };
  const count = context.listenerCount('page');
  context.on('page', listener);
  context.once('page', listener);
  assert.equal(context.listenerCount('page'), count + 2);
  context.off('page', listener);
  assert.equal(context.listenerCount('page'), count + 1);
  await context.removeAllListeners('page');
  await context.newPage();
  assert.equal(calls, 0);
});

test('waitForEvent takes a predicate and a signal', async ({ page, context }) => {
  const waiting = page.waitForEvent('console', message => message.text() === 'two');
  await page.evaluate(() => { console.log('one'); console.log('two'); });
  assert.equal((await waiting).text(), 'two');
  await assert.rejects(Promise.all([
    page.waitForEvent('console', { predicate: () => { throw new Error('from predicate'); } }), page.evaluate(() => console.log('x')),
  ]), /from predicate/);
  await assert.rejects(context.waitForEvent('page', { signal: AbortSignal.abort() }), error => error.name === 'AbortError');
});
