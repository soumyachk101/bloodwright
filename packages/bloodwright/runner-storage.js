import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fromProtocolCookie, toProtocolCookie } from './runner-cookies.js';

// Runs in the page. Reads one origin's storage in Playwright's storage state format.
async function collectStorage({ indexedDB: withDatabases, opfs: withFiles }) {
  const typedArrays = { i8: Int8Array, ui8: Uint8Array, ui8c: Uint8ClampedArray, i16: Int16Array, ui16: Uint16Array,
    i32: Int32Array, ui32: Uint32Array, f32: Float32Array, f64: Float64Array, bi64: BigInt64Array, bui64: BigUint64Array };
  const base64 = view => {
    let binary = '';
    for (const byte of new Uint8Array(view.buffer, view.byteOffset, view.byteLength)) binary += String.fromCharCode(byte);
    return btoa(binary);
  };
  const settled = request => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  function encode(root) {
    const visited = new Map();
    let plain = true;
    const reference = (value, encoded) => {
      visited.set(value, visited.size + 1);
      return encoded;
    };
    const visit = value => {
      if (typeof value === 'string' || typeof value === 'boolean') return value;
      if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) return value;
      if (value === null) return { v: 'null' };
      if (Object.is(value, -0)) return { v: '-0' };
      if (Array.isArray(value) || value?.constructor === Object) {
        if (visited.has(value)) {
          plain = false;
          return { ref: visited.get(value) };
        }
        const encoded = reference(value, [Array.isArray(value) ? 'a' : 'o']);
        if (Array.isArray(value)) for (const item of value) encoded.push(visit(item));
        else for (const key of Object.keys(value)) encoded.push(key, visit(value[key]));
        return encoded;
      }
      plain = false;
      if (typeof value === 'number') return { v: String(value) };
      if (typeof value === 'bigint') return { bi: String(value) };
      if (!value || typeof value !== 'object') return { v: 'undefined' };
      if (value instanceof Error) return { e: { n: value.name, m: value.message, s: value.stack } };
      if (value instanceof Date) return { d: value.toJSON() };
      if (value instanceof RegExp) return { r: { p: value.source, f: value.flags } };
      if (value instanceof ArrayBuffer) return { ab: { b: base64(new Uint8Array(value)) } };
      const kind = Object.keys(typedArrays).find(kind => value instanceof typedArrays[kind]);
      if (kind) return { ta: { b: base64(value), k: kind } };
      if (visited.has(value)) return { ref: visited.get(value) };
      if (value instanceof Map) {
        const encoded = reference(value, ['m']);
        for (const [key, item] of value) encoded.push(visit(key), visit(item));
        return encoded;
      }
      if (value instanceof Set) {
        const encoded = reference(value, ['s']);
        for (const item of value) encoded.push(visit(item));
        return encoded;
      }
      const encoded = reference(value, ['o']);
      for (const key of Object.keys(value)) encoded.push(key, visit(value[key]));
      return encoded;
    };
    const encoded = visit(root);
    return plain ? { plain: root } : { encoded };
  }
  const field = (name, value) => {
    const { plain, encoded } = encode(value);
    return encoded === undefined ? { [name]: plain } : { [name + 'Encoded']: encoded };
  };
  const keyPath = path => Array.isArray(path) ? { keyPathArray: path } : typeof path === 'string' ? { keyPath: path } : {};

  async function database({ name, version }) {
    if (!name) throw new Error('Database name is empty');
    if (!version) throw new Error('Database version is unset');
    const db = await settled(indexedDB.open(name));
    try {
      const names = [...db.objectStoreNames];
      if (!names.length) return { name, version, stores: [] };
      const transaction = db.transaction(names, 'readonly');
      const stores = await Promise.all(names.map(async storeName => {
        const store = transaction.objectStore(storeName);
        const keys = await settled(store.getAllKeys());
        const records = await Promise.all(keys.map(async key => ({
          ...(store.keyPath === null && field('key', key)), ...field('value', await settled(store.get(key))),
        })));
        const indexes = [...store.indexNames].map(indexName => {
          const index = store.index(indexName);
          return { name: index.name, ...keyPath(index.keyPath), multiEntry: index.multiEntry, unique: index.unique };
        });
        return { name: storeName, records, indexes, autoIncrement: store.autoIncrement, ...keyPath(store.keyPath) };
      }));
      return { name, version, stores };
    } finally { db.close(); }
  }

  async function files(directory, parent = '') {
    const entries = (await Array.fromAsync(directory.entries())).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return (await Promise.all(entries.map(async ([name, handle]) => {
      const path = parent + name;
      if (handle.kind === 'directory') return [{ path, type: 'directory' }, ...await files(handle, path + '/')];
      return [{ path, type: 'file', base64: base64(new Uint8Array(await (await handle.getFile()).arrayBuffer())) }];
    }))).flat();
  }

  const state = { localStorage: Object.keys(localStorage).map(name => ({ name, value: localStorage.getItem(name) })) };
  if (withDatabases) {
    try { state.indexedDB = await Promise.all((await indexedDB.databases()).map(database)); }
    catch (error) { throw new Error('Unable to serialize IndexedDB: ' + error.message); }
  }
  if (withFiles) {
    try { state.opfs = await files(await navigator.storage.getDirectory()); }
    catch (error) { throw new Error('Unable to serialize OPFS: ' + error.message); }
  }
  return state;
}

// Runs in the page. Replaces or adds to one origin's storage.
async function restoreStorage({ state, clear }) {
  const typedArrays = { i8: Int8Array, ui8: Uint8Array, ui8c: Uint8ClampedArray, i16: Int16Array, ui16: Uint16Array,
    i32: Int32Array, ui32: Uint32Array, f32: Float32Array, f64: Float64Array, bi64: BigInt64Array, bui64: BigUint64Array };
  const bytes = text => Uint8Array.from(atob(text), char => char.charCodeAt(0));
  const settled = request => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  function decode(root) {
    const refs = [];
    const visit = value => {
      if (Array.isArray(value)) {
        const [tag, ...items] = value;
        const result = tag === 'a' ? [] : tag === 'm' ? new Map() : tag === 's' ? new Set() : {};
        refs.push(result);
        if (tag === 'a') for (const item of items) result.push(visit(item));
        else if (tag === 's') for (const item of items) result.add(visit(item));
        else for (let i = 0; i < items.length; i += 2) {
          if (tag === 'm') {
            const key = visit(items[i]);
            result.set(key, visit(items[i + 1]));
          } else {
            const item = visit(items[i + 1]);
            if (items[i] !== '__proto__') result[items[i]] = item;
          }
        }
        return result;
      }
      if (!value || typeof value !== 'object') return value;
      if ('ref' in value) return refs[value.ref - 1];
      if ('v' in value) return value.v === 'undefined' ? undefined : value.v === 'null' ? null : Number(value.v);
      if ('d' in value) return new Date(value.d);
      if ('bi' in value) return BigInt(value.bi);
      if ('e' in value) return Object.assign(new Error(value.e.m), { name: value.e.n, stack: value.e.s });
      if ('r' in value) return new RegExp(value.r.p, value.r.f);
      if ('ta' in value) return new typedArrays[value.ta.k](bytes(value.ta.b).buffer);
      if ('ab' in value) return bytes(value.ab.b).buffer;
      // Older Playwright versions numbered each object: `{ a: [], id }`, `{ o: [{ k, v }], id }`.
      const tag = ['a', 'o', 'm', 's'].find(tag => tag in value);
      if (!tag) return value;
      const result = tag === 'a' ? [] : tag === 'm' ? new Map() : tag === 's' ? new Set() : {};
      refs[value.id - 1] = result;
      for (const item of value[tag]) {
        if (tag === 'a') result.push(visit(item));
        else if (tag === 's') result.add(visit(item));
        else if (tag === 'm') result.set(visit(item.k), visit(item.v));
        else if (item.k !== '__proto__') result[item.k] = visit(item.v);
      }
      return result;
    };
    return visit(root);
  }

  async function database({ name, version, stores }) {
    const request = indexedDB.open(name, version);
    request.onupgradeneeded = () => {
      for (const store of stores) {
        const created = request.result.createObjectStore(store.name, {
          autoIncrement: store.autoIncrement, keyPath: store.keyPathArray ?? store.keyPath,
        });
        for (const index of store.indexes) {
          created.createIndex(index.name, index.keyPathArray ?? index.keyPath, { unique: index.unique, multiEntry: index.multiEntry });
        }
      }
    };
    const db = await settled(request);
    try {
      if (!db.objectStoreNames.length) return;
      const transaction = db.transaction(db.objectStoreNames, 'readwrite');
      await Promise.all(stores.flatMap(store => store.records.map(record => settled(transaction.objectStore(store.name).add(
        'value' in record ? record.value : decode(record.valueEncoded),
        'key' in record ? record.key : decode(record.keyEncoded),
      )))));
    } finally { db.close(); }
  }

  async function files(entries) {
    const root = await navigator.storage.getDirectory();
    for (const name of await Array.fromAsync(root.keys())) await root.removeEntry(name, { recursive: true });
    for (const { path, type, base64 } of entries) {
      const parts = path.split('/');
      const name = parts.pop();
      let directory = root;
      for (const part of parts) directory = await directory.getDirectoryHandle(part, { create: true });
      if (type === 'directory') await directory.getDirectoryHandle(name, { create: true });
      else {
        const writable = await (await directory.getFileHandle(name, { create: true })).createWritable();
        await writable.write(bytes(base64));
        await writable.close();
      }
    }
  }

  if (clear) {
    const registrations = await navigator.serviceWorker?.getRegistrations() ?? [];
    await Promise.all(registrations.map(registration => registration.unregister().catch(() => {})));
  }
  try {
    if (clear) for (const { name } of await indexedDB.databases()) indexedDB.deleteDatabase(name);
    await Promise.all((state?.indexedDB ?? []).map(database));
  } catch (error) { throw new Error('Unable to restore IndexedDB: ' + error.message); }
  if (clear) {
    sessionStorage.clear();
    localStorage.clear();
  }
  for (const { name, value } of state?.localStorage ?? []) localStorage.setItem(name, value);
  try { if (state?.opfs !== undefined) await files(state.opfs); }
  catch (error) { throw new Error('Unable to restore OPFS: ' + error.message); }
}

// Opens each origin in a page of its own that serves empty documents, so no test page reloads.
async function visitOrigins(createPage, origins, visit) {
  if (!origins.length) return;
  const page = await createPage();
  try {
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<html></html>' }));
    for (const origin of origins) {
      await page.goto(origin);
      await visit(page, origin);
    }
  } finally {
    await page.close();
  }
}

export async function saveStorageState(client, browserContextId, { pages, origins, createPage },
  { path, indexedDB = false, opfs = false, credentials = false } = {}) {
  if (credentials) throw new Error('storageState() does not support the credentials option');
  const { cookies } = await client.send('Storage.getCookies', { browserContextId });
  const remaining = new Set(origins);
  const saved = [];
  const save = (origin, storage) => {
    remaining.delete(origin);
    if (storage.localStorage.length || storage.indexedDB?.length || storage.opfs?.length) saved.push({ origin, ...storage });
  };
  for (const page of pages) {
    const origin = URL.canParse(page.url()) ? new URL(page.url()).origin : undefined;
    if (!remaining.has(origin)) continue;
    // A page that is navigating or blocked is read through a page of its own below.
    try { save(origin, await page.evaluateIsolated(collectStorage, { indexedDB, opfs })); } catch {}
  }
  await visitOrigins(createPage, [...remaining], async (page, origin) => {
    save(origin, await page.evaluateIsolated(collectStorage, { indexedDB, opfs }));
  });
  return writeStorageState({ cookies: cookies.map(fromProtocolCookie), origins: saved }, { path });
}

export async function writeStorageState(state, { path } = {}) {
  if (path !== undefined) {
    await mkdir(dirname(resolve(path)), { recursive: true });
    await writeFile(path, JSON.stringify(state, null, 2), { mode: 0o600 });
    if (process.platform !== 'win32') await chmod(path, 0o600);
  }
  return state;
}

/** Adds a saved state to a new context, or replaces everything stored for `replace`d origins. Returns the restored origins. */
export async function applyStorageState(client, browserContextId, createPage, state, { replace } = {}) {
  if (typeof state === 'string') state = JSON.parse(await readFile(state, 'utf8'));
  if (!state || typeof state !== 'object' || Array.isArray(state)
      || state.cookies !== undefined && !Array.isArray(state.cookies)
      || state.origins !== undefined && !Array.isArray(state.origins)) {
    throw new TypeError('Expected storageState with cookies and origins arrays');
  }
  if (state.credentials?.length) throw new Error('storageState does not support credentials');
  const restored = new Map((state.origins ?? []).map(({ origin, ...storage }) => {
    const url = new URL(origin);
    if (!['http:', 'https:'].includes(url.protocol) || !Array.isArray(storage.localStorage)) {
      throw new TypeError('Expected an HTTP(S) origin and localStorage array in storageState');
    }
    return [url.origin, storage];
  }));
  if (replace) await client.send('Storage.clearCookies', { browserContextId });
  if (state.cookies?.length) {
    await client.send('Storage.setCookies', { browserContextId, cookies: state.cookies.map(toProtocolCookie) });
  }
  await visitOrigins(createPage, [...new Set([...replace ?? [], ...restored.keys()])],
    (page, origin) => page.evaluateIsolated(restoreStorage, { state: restored.get(origin), clear: Boolean(replace) }));
  return [...restored.keys()];
}
