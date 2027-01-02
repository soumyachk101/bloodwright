// Adapted from Playwright 1.66.1 (Apache-2.0). See NOTICE.
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

const jsxOptions = ['jsx', 'jsxFactory', 'jsxFragmentFactory', 'jsxImportSource'];
const copied = ['allowJs', ...jsxOptions, 'target', 'useDefineForClassFields'];

/** Parses JSON that may have comments and trailing commas. */
function parseJson(text) {
  const plain = text.replace(/^\uFEFF/, '').replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, part => part[0] === '"' ? part : ' ');
  return JSON.parse(plain.replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g, part => part === ',' ? '' : part));
}

function packageField(path) {
  try {
    const { tsconfig } = JSON.parse(readFileSync(path, 'utf8'));
    return typeof tsconfig === 'string' ? tsconfig : undefined;
  } catch { return undefined; }
}

function referencedFile(from, name) {
  const folder = dirname(from);
  const file = name.endsWith('.json') ? name : name + '.json';
  const direct = resolve(folder, file);
  if (existsSync(direct) || name.startsWith('.') || isAbsolute(name)) return direct;
  const inPackage = join(folder, 'node_modules', name);
  const field = packageField(join(inPackage, 'package.json'));
  return [join(folder, 'node_modules', file), ...field ? [resolve(inPackage, field)] : [], join(inPackage, 'tsconfig.json')].find(existsSync) ?? direct;
}

function readConfig(path, references, visited = new Map()) {
  if (visited.has(path)) return visited.get(path);
  const result = {};
  visited.set(path, result);
  if (!existsSync(path)) return result;
  const parsed = parseJson(readFileSync(path, 'utf8'));
  for (const base of [parsed.extends || []].flat()) Object.assign(result, readConfig(referencedFile(path, base), references, visited));
  const options = parsed.compilerOptions ?? {};
  for (const name of copied) if (options[name] !== undefined) result[name] = options[name];
  if (options.paths !== undefined) result.paths = { mapping: options.paths, base: dirname(path) };
  if (options.baseUrl !== undefined) result.baseUrl = resolve(dirname(path), options.baseUrl);
  for (const { path: reference } of parsed.references || []) references.push(readConfig(referencedFile(path, reference), references, visited));
  if (basename(path) === 'jsconfig.json') result.allowJs ??= true;
  return result;
}

function definesClassFields(target) {
  const year = /^es(\d{4})$/.exec(target.toLowerCase())?.[1];
  return target.toLowerCase() === 'esnext' || Number(year) >= 2022;
}

function normalize(config) {
  return {
    allowJs: Boolean(config.allowJs),
    base: config.baseUrl ?? config.paths?.base,
    paths: [...Object.entries(config.paths?.mapping ?? {}), ...config.baseUrl ? [['*', ['*']]] : []],
    jsx: config.jsx ? Object.fromEntries(jsxOptions.map(name => [name, name === 'jsx' ? config.jsx.toLowerCase() : config[name]])) : undefined,
    useDefineForClassFields: config.useDefineForClassFields ?? (config.target ? definesClassFields(config.target) : undefined),
  };
}

/** The settings in the tsconfig at `path`, followed by those of the projects that it references. */
export function readTsconfig(path) {
  try {
    const references = [];
    return [readConfig(path, references), ...references].map(normalize);
  } catch (error) { throw new Error('Failed to load tsconfig file at ' + path + ':\n' + error.message); }
}

const byFolder = new Map();

/** The settings of the closest tsconfig.json or jsconfig.json to a file in `folder`. */
export function closestTsconfig(folder) {
  let found = byFolder.get(folder);
  if (!found) {
    const path = ['tsconfig.json', 'jsconfig.json'].map(name => join(folder, name)).find(existsSync);
    const parent = dirname(folder);
    found = path ? readTsconfig(path) : parent === folder ? [] : closestTsconfig(parent);
    byFolder.set(folder, found);
  }
  return found;
}
