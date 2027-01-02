import { existsSync, readFileSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import nodeModule from 'node:module';
import { dirname, extname, isAbsolute, join, resolve as resolvePath, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import { once } from 'node:events';
import { fileMatcher } from './runner-glob.js';
import { needsModule, transform } from './runner-transform.js';
import { closestTsconfig, readTsconfig } from './runner-tsconfig.js';

const runner = new URL('./runner.js', import.meta.url).href;
const packageRoot = fileURLToPath(new URL('.', import.meta.url));
const testPackages = new Set(['@playwright/test', 'bloodwright-core/test']);
const builtins = new Set(nodeModule.builtinModules);
const styles = new Set(['.css', '.less', '.scss']);
const scripts = new Set(['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.mts', '.cjs', '.cts']);
const nodeModules = sep + 'node_modules' + sep;

let active = false;
let required;
let isExternal = () => false;
let singleTsconfig;
const importedBy = new Map();

const belongsToNodeModules = path => path.includes(nodeModules) || path.startsWith(packageRoot) && /\.[cm]?js$/.test(path);
const isProjectFile = path => !belongsToNodeModules(path) && !isExternal(path);
const tsconfigsOf = path => singleTsconfig ?? closestTsconfig(dirname(path));

/** Sets what `require('@playwright/test')` returns, which then needs no support for ES modules in `require()`. */
export function provideTestPackage(exported) { required = { ...exported, __esModule: true }; }

/** Applies settings that `configureLoader` sent. */
export function setUpLoader(settings) {
  if ('active' in settings) active = settings.active;
  if ('external' in settings) isExternal = fileMatcher(settings.external);
  if ('tsconfig' in settings) singleTsconfig = settings.tsconfig && readTsconfig(settings.tsconfig);
}

const isFile = path => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
const isFolder = path => statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;

// The path resolution follows Playwright 1.66.1 (Apache-2.0). See NOTICE.
const replacements = [
  ['.js', ['.jsx', '.ts', '.tsx']], ['.jsx', ['.tsx']], ['.cjs', ['.cts']], ['.mjs', ['.mts']],
  ['', ['.js', '.ts', '.jsx', '.tsx', '.cjs', '.mjs', '.cts', '.mts']],
];
function findFile(path) {
  if (isFile(path)) return path;
  const [extension, others] = replacements.find(([extension]) => path.endsWith(extension));
  return others.map(other => path.slice(0, path.length - extension.length) + other).find(isFile);
}

function mainField(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')).main; }
  catch { return undefined; }
}

function findModule(path, isMapped = false) {
  const file = findFile(path);
  if (file || !isFolder(path)) return file;
  const manifest = join(path, 'package.json');
  if (isMapped) {
    const main = mainField(manifest);
    return main && findFile(resolvePath(path, main)) || findFile(join(path, 'index'));
  }
  return existsSync(manifest) ? path : findFile(join(path, 'index'));
}

function matchPattern(pattern, specifier) {
  const [prefix, suffix] = pattern.split('*');
  if (suffix === undefined) return pattern === specifier ? { prefix, part: specifier } : undefined;
  if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) return undefined;
  return { prefix, part: specifier.slice(prefix.length, specifier.length - suffix.length) };
}

function findMapped({ base, paths }, specifier) {
  let longest = -1;
  let found;
  for (const [pattern, values] of paths) {
    const match = matchPattern(pattern, specifier);
    if (!match || match.prefix.length <= longest) continue;
    for (const value of values) {
      const file = findModule(resolvePath(base, value.replace('*', () => match.part)), true);
      if (!file) continue;
      longest = match.prefix.length;
      found = file;
      break;
    }
  }
  return found;
}

/** The file that an import in a project file names, when Node alone may not find it. */
function findImport(specifier, parent) {
  if (specifier.startsWith('node:') || builtins.has(specifier) || !isProjectFile(parent)) return undefined;
  if (/^\.\.?(?:\/|$)/.test(specifier)) return findModule(resolvePath(dirname(parent), specifier));
  if (specifier.startsWith('file:')) return findModule(fileURLToPath(specifier));
  const isTyped = /\.tsx?$/.test(parent);
  for (const tsconfig of tsconfigsOf(parent)) {
    const file = (isTyped || tsconfig.allowJs) && findMapped(tsconfig, specifier);
    if (file) return file;
  }
  return isAbsolute(specifier) ? findModule(specifier) : undefined;
}

/** The URL to resolve instead of `specifier`, if any. */
export function redirect(specifier, parentURL) {
  if (!active) return undefined;
  if (testPackages.has(specifier)) return runner;
  if (!parentURL?.startsWith('file:')) return undefined;
  const file = findImport(specifier, fileURLToPath(parentURL));
  return file && pathToFileURL(file).href;
}

/** Remembers which project file imports which, for `--only-changed`. */
export function recordImport(url, parentURL) {
  if (!active || !url?.startsWith('file:') || !parentURL?.startsWith('file:')) return;
  const [child, parent] = [url, parentURL].map(value => fileURLToPath(value));
  if (belongsToNodeModules(child) || belongsToNodeModules(parent)) return;
  if (!importedBy.has(child)) importedBy.set(child, new Set());
  importedBy.get(child).add(parent);
}
export const importEdges = () => [...importedBy].map(([child, parents]) => [child, [...parents]]);

const moduleFolders = new Map();
function isModuleFolder(folder) {
  let isModule = moduleFolders.get(folder);
  if (isModule === undefined) {
    const manifest = join(folder, 'package.json');
    const parent = dirname(folder);
    if (existsSync(manifest)) {
      try { isModule = JSON.parse(readFileSync(manifest, 'utf8')).type === 'module'; }
      catch { isModule = false; }
    } else isModule = parent !== folder && isModuleFolder(parent);
    moduleFolders.set(folder, isModule);
  }
  return isModule;
}
const isModuleFile = path => /\.m[jt]s$/.test(path) || !/\.c[jt]s$/.test(path) && isModuleFolder(dirname(path));

/** The module to run for a project file, or undefined when Node should load it. */
export function loadModule(url, mayBeModule = true) {
  if (!active || !url.startsWith('file:')) return undefined;
  const path = fileURLToPath(url);
  const extension = extname(path);
  if (styles.has(extension) && isProjectFile(path)) return { format: 'commonjs', source: '', shortCircuit: true };
  if (!scripts.has(extension) || !isProjectFile(path)) return undefined;
  const original = readFileSync(path, 'utf8');
  const isModule = needsModule(original) ? !/\.c[jt]s$/.test(path) : mayBeModule && isModuleFile(path);
  const source = transform({ source: original, path, url, isModule, tsconfigs: tsconfigsOf(path) });
  if (source === undefined && isModule === isModuleFile(path)) return undefined;
  return { format: isModule ? 'module' : 'commonjs', source: source ?? original, shortCircuit: true };
}

function resolve(specifier, context, nextResolve) {
  if (!context.conditions.includes('import')) return nextResolve(specifier, context);
  const result = nextResolve(redirect(specifier, context.parentURL) ?? specifier, context);
  recordImport(result.url, context.parentURL);
  return result;
}

/**
 * Gets an imported CommonJS file through `require()`, which `hookRequire` covers in every Node version. Node may have
 * cached the importing module for it.
 */
const requireImported = `const { _cache, createRequire } = require('node:module');
if (_cache[__filename] === module) delete _cache[__filename];
return module.exports = createRequire(__filename)(__filename);
`;

/** The module to import. Node finds the named exports of CommonJS in the source, so that follows the `require()` call. */
export function loadImport(url) {
  const loaded = loadModule(url);
  return loaded?.format === 'commonjs' ? { ...loaded, source: requireImported + loaded.source } : loaded;
}
const load = (url, context, nextLoad) => context.conditions.includes('import') && loadImport(url) || nextLoad(url, context);

/** Hooks `require()`. What `module.registerHooks()` does for it differs between Node versions. */
function hookRequire() {
  const resolved = new Map();
  const resolveFilename = nodeModule._resolveFilename;
  nodeModule._resolveFilename = function (specifier, parent, ...rest) {
    const parentURL = parent?.filename && pathToFileURL(parent.filename).href;
    const url = redirect(specifier, parentURL);
    const path = resolveFilename.call(this, url ? fileURLToPath(url) : specifier, parent, ...rest);
    if (isAbsolute(path) && parentURL) resolved.set(dirname(parent.filename) + '\0' + specifier, pathToFileURL(path).href);
    return path;
  };
  // Node resolves a specifier once for all files of a folder, but each of them imports it.
  const loadRequired = nodeModule._load;
  nodeModule._load = function (specifier, parent, ...rest) {
    if (active && testPackages.has(specifier)) return required;
    const exported = loadRequired.call(this, specifier, parent, ...rest);
    if (parent?.filename) recordImport(resolved.get(dirname(parent.filename) + '\0' + specifier), pathToFileURL(parent.filename).href);
    return exported;
  };
  const extensions = nodeModule._extensions;
  const original = extensions['.js'];
  for (const extension of [...scripts, ...styles].filter(Boolean)) {
    const next = extensions[extension] ?? original;
    extensions[extension] = (module, path) => {
      // Without `module.registerHooks()`, the imports of a required ES module would skip this loader.
      const loaded = loadModule(pathToFileURL(path).href, Boolean(nodeModule.registerHooks));
      return loaded ? module._compile(loaded.source, path, loaded.format) : next(module, path);
    };
  }
}

let port;
let isInstalled = false;
async function callThread(message) {
  const answer = once(port, 'message');
  port.ref();
  try {
    port.postMessage(message);
    return (await answer)[0];
  } finally { port.unref(); }
}

/**
 * Changes how the specs, config and reporters are loaded: `active` turns the loader on, `tsconfig` is the path of the only
 * tsconfig to use, and `external` has the globs of the files that are not transformed.
 */
export async function configureLoader(settings) {
  if (!isInstalled) {
    isInstalled = true;
    // Transformed code moves lines, so locations need its source map.
    if (nodeModule.setSourceMapsSupport) nodeModule.setSourceMapsSupport(true, { nodeModules: false, generatedCode: false });
    else process.setSourceMapsEnabled(true);
    hookRequire();
    if (nodeModule.registerHooks) nodeModule.registerHooks({ resolve, load });
    else {
      const channel = new MessageChannel();
      port = channel.port1;
      nodeModule.register('./runner-loader-thread.js', import.meta.url, { data: { port: channel.port2 }, transferList: [channel.port2] });
    }
  }
  setUpLoader(settings);
  if (port) await callThread({ settings });
}

async function collectImports() {
  if (port) for (const [child, parents] of await callThread({ edges: true })) {
    importedBy.set(child, new Set([...importedBy.get(child) ?? [], ...parents]));
  }
}

/** The `files` that import one of `changed`, directly or not, or are among them. */
export async function filesAffectedBy(changed, files) {
  await collectImports();
  const affected = new Set(changed);
  for (const file of affected) for (const parent of importedBy.get(file) ?? []) affected.add(parent);
  return new Set(files.filter(file => affected.has(file)));
}

/** The `files` with a source that matches `pattern`, their own or that of a project file they import. */
export async function filesMatching(pattern, files) {
  await collectImports();
  const sources = [...new Set([...files, ...importedBy.keys()])].filter(path => scripts.has(extname(path)) && isProjectFile(path));
  const matches = await Promise.all(sources.map(async path => pattern.test(await readFile(path, 'utf8'))));
  return filesAffectedBy(sources.filter((_, index) => matches[index]), files);
}
