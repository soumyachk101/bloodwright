// Copies values between Node and the page. Plain JSON data travels as it is, and everything else
// becomes { $bw: [kind, data] }. `encode` and `decode` also run in the page, so they use no outer names.

function encode(value, replace) {
  const seen = new Map();
  const tag = (kind, data) => ({ $bw: [kind, data] });
  const bytes = view => {
    let text = '';
    for (let i = 0; i < view.length; i += 0x8000) text += String.fromCharCode.apply(null, view.subarray(i, i + 0x8000));
    return btoa(text);
  };
  const is = (item, name) => {
    try { return Object.prototype.toString.call(item) === '[object ' + name + ']'; }
    catch { return false; }
  };
  const path = [];
  const at = (key, item) => {
    path.push(key);
    const copy = visit(item);
    path.pop();
    return copy;
  };
  function visit(item) {
    const replaced = replace?.(item, path);
    if (replaced) return replaced.tag ? tag(...replaced.tag) : replaced.value;
    if (item === null || typeof item === 'boolean' || typeof item === 'string') return item;
    if (typeof item === 'number') return Number.isFinite(item) && !Object.is(item, -0) ? item : tag('n', Object.is(item, -0) ? '-0' : String(item));
    if (typeof item === 'bigint') return tag('i', item.toString());
    if (typeof item !== 'object') return tag('u');
    if (item instanceof Error || is(item, 'Error')) {
      const { name, message, stack = '' } = item;
      return tag('e', [name, message, stack.startsWith(name + ': ' + message) ? stack : name + ': ' + message + '\n' + stack]);
    }
    if (is(item, 'Date')) return tag('d', item.toJSON());
    if (is(item, 'URL')) return tag('l', item.toJSON());
    if (is(item, 'RegExp')) return tag('r', [item.source, item.flags]);
    if (ArrayBuffer.isView(item) && !is(item, 'DataView')) {
      const kind = Object.prototype.toString.call(item).slice(8, -1);
      return tag('t', [kind, bytes(new Uint8Array(item.buffer, item.byteOffset, item.byteLength))]);
    }
    if (seen.has(item)) return tag('s', seen.get(item));
    seen.set(item, seen.size);
    if (Array.isArray(item)) {
      const copy = [];
      for (let i = 0; i < item.length; i++) copy[i] = at(i, item[i]);
      return copy;
    }
    const entries = [];
    for (const key of Object.keys(item)) {
      let child;
      try { child = item[key]; } catch { continue; }
      entries.push([key, key === 'toJSON' && typeof child === 'function' ? {} : at(key, child)]);
    }
    if (!entries.length) {
      let json;
      try { if (typeof item.toJSON === 'function') json = { value: item.toJSON() }; } catch { /* Copied as an empty object. */ }
      if (json) {
        seen.delete(item);
        return visit(json.value);
      }
    }
    // `seen` counts objects in visiting order, so an object that holds the tag name keeps its place in that order.
    const copy = Object.create(null);
    for (const [key, child] of entries) copy[key] = child;
    return '$bw' in copy ? tag('o', copy) : copy;
  }
  return visit(value);
}

function decode(value, handles) {
  const seen = [];
  function object(source) {
    const copy = {};
    seen.push(copy);
    for (const key of Object.keys(source)) if (key !== '__proto__') copy[key] = visit(source[key]);
    return copy;
  }
  function visit(item) {
    if (!item || typeof item !== 'object') return item;
    if (Array.isArray(item)) {
      const copy = [];
      seen.push(copy);
      for (const child of item) copy.push(visit(child));
      return copy;
    }
    if (!item.$bw) return object(item);
    const [kind, data] = item.$bw;
    const bytes = text => Uint8Array.from(atob(text), char => char.charCodeAt(0)).buffer;
    if (kind === 'n') return Number(data);
    if (kind === 'i') return BigInt(data);
    if (kind === 'd') return new Date(data);
    if (kind === 'l') return new URL(data);
    if (kind === 'r') return new RegExp(data[0], data[1]);
    if (kind === 'e') {
      const error = new Error(data[1]);
      error.name = data[0];
      error.stack = data[2];
      return error;
    }
    if (kind === 't') return new globalThis[data[0]](bytes(data[1]));
    if (kind === 's') return seen[data];
    if (kind === 'h') return handles[data];
    if (kind === 'o') return object(data);
  }
  return visit(value);
}

const compact = source => String(source).replace(/\n\s+/g, '\n');
const pageDecode = compact(decode);
/** Source of the page's encoder. */
export const pageEncode = compact(`(value => (${encode})(value, item => {
  if (!item || typeof item !== 'object') return;
  const { Window, Document, Node } = globalThis;
  if (typeof Window === 'function' && item instanceof Window) return { value: 'ref: <Window>' };
  if (typeof Document === 'function' && item instanceof Document) return { value: 'ref: <Document>' };
  if (typeof Node === 'function' && item instanceof Node) return { value: 'ref: <Node>' };
}))`);

const pathText = path => path.map((part, i) => typeof part === 'number' ? '[' + part + ']' : (i ? '.' : '') + part).join('');

/** Encodes an argument. `replace` can return `{ value }` or `{ tag }` to encode an item in its own way. */
export function encodeArgument(value, replace) {
  return encode(value, (item, path) => {
    const replaced = replace?.(item);
    if (replaced) return replaced;
    if (typeof item === 'function') {
      throw new Error('Attempting to serialize unexpected value' + (path.length ? ' at position "' + pathText(path) + '"' : '') + ': ' + item);
    }
  });
}

const isPlain = json => !json.includes('"$bw"') && !json.includes('"__proto__"');

/** Source of an encoded argument in the page, where `handles` names the array of resolved handles. */
export function argumentSource(encoded, handles = '[]') {
  if (encoded?.$bw?.[0] === 'u') return 'undefined';
  const json = JSON.stringify(encoded);
  return isPlain(json) ? json : `(${pageDecode})(${json}, ${handles})`;
}

/** Source of a promise for the encoded result of `expression`. */
export const resultSource = expression => `(async value => ${pageEncode}(await value))(${expression})`;

/** The JSON or primitive value of a remote object. */
export function remoteValue({ value, unserializableValue }) {
  if (unserializableValue === undefined) return value;
  return unserializableValue.endsWith('n') ? BigInt(unserializableValue.slice(0, -1)) : Number(unserializableValue);
}

export const decodeResult = remote => decode(remoteValue(remote));

/** Source of a function expression. A method such as `{ run() {} }.run` needs the `function` keyword first. */
export function functionSource(fn) {
  const source = String(fn).trim();
  if (/^(async\s+)?(function\b|\(|[\w$]+\s*=>)|^class\b/.test(source)) return '(' + source + ')';
  for (const candidate of [source, source.startsWith('async ') ? 'async function ' + source.slice(6) : 'function ' + source]) {
    try {
      new Function('(' + candidate + ')');
      return '(' + candidate + ')';
    } catch { /* Try the next form. */ }
  }
  throw new Error('Passed function is not well-serializable!');
}
