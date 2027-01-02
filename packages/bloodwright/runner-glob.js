const escape = text => text.replace(/[$()*+.?[\\\]^{|}]/g, '\\$&');
const sep = '[^/]';

/** Splits `{a,b}` and `{1..3}` alternatives into separate patterns. */
function expandBraces(pattern) {
  for (let start = pattern.indexOf('{'); start !== -1; start = pattern.indexOf('{', start + 1)) {
    const cuts = [start];
    let depth = 0, end = -1;
    for (let index = start; index < pattern.length; index++) {
      const char = pattern[index];
      if (char === '\\') index++;
      else if (char === '{') depth++;
      else if (char === '}' && --depth === 0) { end = index; break; }
      else if (char === ',' && depth === 1) cuts.push(index);
    }
    if (end === -1) return [pattern];
    const body = pattern.slice(start + 1, end);
    const range = /^(-?\d+)\.\.(-?\d+)$/.exec(body);
    let parts;
    if (cuts.length > 1) parts = [...cuts, end].slice(0, -1).map((cut, index) => pattern.slice(cut + 1, [...cuts, end][index + 1]));
    else if (range) {
      const [from, to] = [Number(range[1]), Number(range[2])];
      parts = Array.from({ length: Math.abs(to - from) + 1 }, (_, index) => String(from + Math.sign(to - from) * index));
    } else continue;
    return parts.flatMap(part => expandBraces(pattern.slice(0, start) + part + pattern.slice(end + 1)));
  }
  return [pattern];
}

/** The index of the `)` that closes the group opened at `open`, or -1. */
function closing(text, open) {
  for (let index = open, depth = 0; index < text.length; index++) {
    if (text[index] === '\\') index++;
    else if (text[index] === '(') depth++;
    else if (text[index] === ')' && --depth === 0) return index;
  }
  return -1;
}

function alternatives(text) {
  const parts = [''];
  for (let index = 0, depth = 0; index < text.length; index++) {
    const char = text[index];
    if (char === '|' && !depth) { parts.push(''); continue; }
    if (char === '(') depth++;
    else if (char === ')') depth--;
    parts[parts.length - 1] += char === '\\' ? char + text[++index] : char;
  }
  return parts;
}

function segmentSource(segment) {
  let source = '';
  for (let index = 0; index < segment.length; index++) {
    const char = segment[index];
    const end = '!?*+@'.includes(char) && segment[index + 1] === '(' ? closing(segment, index + 1) : -1;
    if (end !== -1) {
      const group = '(?:' + alternatives(segment.slice(index + 2, end)).map(segmentSource).join('|') + ')';
      if (char === '!') source += '(?!' + group + segmentSource(segment.slice(end + 1)) + '$)' + sep + '*?';
      else source += group + (char === '@' ? '' : char);
      index = end;
    } else if (char === '*') {
      while (segment[index + 1] === '*') index++;
      source += sep + '*?';
    } else if (char === '?') source += sep;
    else if (char === '[') {
      const end = segment.indexOf(']', index + 2);
      if (end === -1) source += '\\[';
      else {
        const body = segment.slice(index + 1, end).replace(/\\/g, '\\\\').replace(/^!/, '^');
        source += '(?!/)[' + body + ']';
        index = end;
      }
    } else if (char === '\\' && index + 1 < segment.length) source += escape(segment[++index]);
    else source += escape(char);
  }
  return source;
}

const notDots = '(?!\\.{1,2}(?:/|$))';

/** Compiles a path glob with the minimatch syntax that Playwright configs use. Dot files match like any other. */
export function compileGlob(pattern, { nocase = false } = {}) {
  const sources = expandBraces(pattern).map(glob => {
    const segments = glob.split('/');
    return segments.map((segment, index) => {
      const last = index === segments.length - 1;
      if (segment === '**') return last ? '(?:' + notDots + sep + '*(?:/|$))*' : '(?:' + notDots + sep + '*/)*';
      // A whole `*` needs a name to match.
      const source = /^\*+$/.test(segment) ? notDots + sep + '+?' : segmentSource(segment);
      return source + (last ? '' : '/');
    }).join('');
  });
  return new RegExp('^(?:' + sources.join('|') + ')$', nocase ? 'i' : '');
}

/** A test for paths, from the strings and RegExps of `testMatch` or `testIgnore`. */
export function fileMatcher(patterns) {
  const matchers = [patterns].flat().map(pattern => typeof pattern === 'string'
    ? compileGlob(pattern.startsWith('**/') ? pattern : '**/' + pattern, { nocase: true }) : new RegExp(pattern));
  return file => {
    const paths = [...new Set([file, file.replaceAll('\\', '/')])];
    return matchers.some(matcher => paths.some(path => {
      matcher.lastIndex = 0;
      return matcher.test(path);
    }));
  };
}

/** One line of a .gitignore file in `dir`, or undefined for a comment. */
function ignoreRule(line, dir) {
  const text = line.trim();
  if (!text || text.startsWith('#')) return;
  const negate = text.startsWith('!');
  const pattern = negate ? text.slice(1) : text;
  const glob = compileGlob(pattern);
  const base = !pattern.includes('/');
  const parents = pattern.split('/').slice(0, -1).map((_, index, all) => compileGlob(all.slice(0, index + 1).join('/')));
  return {
    dir, negate,
    matches: path => glob.test(base ? path.split('/').filter(Boolean).at(-1) ?? '' : path),
    mayContain: path => pattern.startsWith('**/') || parents.some(parent => parent.test(path)),
  };
}

export const ignoreRules = (text, dir) => text.split(/\r?\n/).map(line => ignoreRule(line, dir)).filter(Boolean);

/** Whether `path` is 'included', 'ignored', or a folder that is 'searched' only for files that a later rule includes again. */
export function ignoreStatus(path, rules, isDirectory, status, relative) {
  for (const rule of rules) {
    if ((status === 'included') === rule.negate) continue;
    const name = relative(rule.dir, path).replaceAll('\\', '/');
    const names = ['/' + name, name, ...(isDirectory ? ['/' + name + '/', name + '/'] : [])];
    if (names.some(rule.matches)) status = rule.negate ? 'included' : 'ignored';
    else if (isDirectory && rule.negate && (rule.mayContain('/' + name) || rule.mayContain(name))) status = 'searched';
  }
  return status;
}
