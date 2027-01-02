import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import nodeModule, { createRequire } from 'node:module';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { version } = require('./package.json');
const nodeMajor = Number(process.versions.node.split('.')[0]);
const isTypeScript = path => /\.[cm]?tsx?$/.test(path);

/** The code without its comments and strings. It is approximate, because a regular expression can look like either. */
const withoutText = source => source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|'(?:\\[\s\S]|[^'\\\n])*'|"(?:\\[\s\S]|[^"\\\n])*"|`(?:\\[\s\S]|[^`\\])*`/g,
  text => text[0] === '/' ? ' ' : '""');

/** Whether V8 cannot run the code once its types are gone. */
function hasUnsupportedSyntax(source, path) {
  if (/\.[jt]sx$/.test(path)) return true;
  const mayHaveJsx = !isTypeScript(path) && /<\/|\/>/.test(source);
  const mayHaveUsing = nodeMajor < 24 && /\busing\b/.test(source);
  if (!mayHaveJsx && !mayHaveUsing && !source.includes('@')) return false;
  const code = withoutText(source);
  return /@[\w$(]/.test(code) || mayHaveJsx && /<[\w$>][^<]*(?:<\/|\/>)|<>/.test(code)
    || mayHaveUsing && /\busing\s+[\w$]+\s*=/.test(code);
}

const importClause = /^([ \t]*import\s+)((?:[\w$]+\s*,?\s*)?(?:\{[^{}]*\})?)(\s*from\s*(?:'[^'\n]*'|"[^"\n]*"))/gm;
const blank = text => text.replace(/[^\n]/g, ' ');

/**
 * Removes the imports that only types used, as TypeScript does, without moving the code.
 * Returns undefined when it takes a parser to tell.
 */
function withoutUnusedImports(source) {
  const rest = source.replace(importClause, '');
  let code;
  let isUnsure = false;
  const isUnused = name => {
    const use = new RegExp('(?<![\\w$])' + name.replaceAll('$', '\\$') + '(?![\\w$])');
    if (!use.test(rest)) return true;
    isUnsure ||= !use.test(code ??= withoutText(rest));
    return false;
  };
  const result = source.replace(importClause, (statement, start, clause, from) => {
    if (!/[\w$]/.test(clause)) return statement;
    const kept = clause.replace(/([\w$]+(?:\s+as\s+([\w$]+))?)(\s*,)?/g, (specifier, imported, alias) => isUnused(alias ?? imported) ? blank(specifier) : specifier);
    if (kept === clause) return statement;
    if (!/[\w$]/.test(kept)) return blank(statement);
    return start + kept.replace(/,(\s*)\{[\s]*\}/, match => blank(match)).replace(/,\s*$/, match => blank(match)) + from;
  });
  return isUnsure ? undefined : result;
}

function stripTypes(source, url) {
  try { return nodeModule.stripTypeScriptTypes(source); }
  catch (error) {
    if (error.code !== 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX') return undefined;
    try { return nodeModule.stripTypeScriptTypes(source, { mode: 'transform', sourceMap: true, sourceUrl: url }); }
    catch { return undefined; }
  }
}

/** Whether the code uses what only ES modules can, so that it cannot become CommonJS. */
export const needsModule = source => /\bimport\.meta\b|^(?:(?:const|let|var)\s[^=\n]*=\s*)?await\b/m.test(source);

const moduleSyntax = /^\s*(?:import\b(?!\s*\()|export\b)|[;}]\s*(?:import\b(?!\s*\()|export\b)|\bimport\.meta\b/m;

/**
 * The JavaScript that Node can run for a spec or a file that it imports, or undefined when it can run `source` itself.
 * Files that are not ES modules by their name or package become CommonJS, as in Playwright.
 */
export function transform({ source, path, url, isModule, tsconfigs }) {
  const isTyped = isTypeScript(path);
  const useDefineForClassFields = tsconfigs.find(config => config.useDefineForClassFields !== undefined)?.useDefineForClassFields ?? true;
  const needsBabel = hasUnsupportedSyntax(source, path) || !isModule && moduleSyntax.test(source)
    || isTyped && !useDefineForClassFields && /\bclass\b/.test(source);
  if (!needsBabel) {
    if (!isTyped) return undefined;
    if (nodeModule.stripTypeScriptTypes) {
      const stripped = stripTypes(source, url);
      const code = stripped && (isModule ? withoutUnusedImports(stripped) : stripped);
      if (code) return code;
    }
  }
  return withBabel(source, path, { isModule, isTyped, useDefineForClassFields, jsx: tsconfigs.find(config => config.jsx)?.jsx });
}

const cacheFolder = process.env.PWTEST_CACHE_DIR || join(tmpdir(), 'transform-cache-bloodwright-' + (process.getuid?.() ?? userInfo().username));

function withBabel(source, path, options) {
  const key = createHash('sha1').update(JSON.stringify([version, nodeMajor, path, options, source])).digest('hex');
  const file = join(cacheFolder, key.slice(0, 2), key.slice(2) + '.js');
  try { return readFileSync(file, 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const babel = require('./babel-bundle.cjs');
  const { code } = babel.transformSync(source, babelOptions(babel, path, options));
  mkdirSync(join(cacheFolder, key.slice(0, 2)), { recursive: true, mode: 0o700 });
  const temporary = file + '.' + process.pid;
  writeFileSync(temporary, code);
  renameSync(temporary, file);
  return code;
}

// The plugins below follow Playwright 1.66.1 (Apache-2.0), except for syntax that every supported Node can run. See NOTICE.

/** Removes `declare` fields, and fields without a value that TypeScript omits without `useDefineForClassFields`. */
const stripTypeOnlyFields = useDefineForClassFields => () => ({
  name: 'strip-type-only-class-fields',
  visitor: { Program(program) {
    program.traverse({ Class(path) {
      for (const member of path.get('body.body')) {
        if (member.isClassProperty() || member.isClassPrivateProperty()) member.node.definite = false;
        if (!member.isClassProperty()) continue;
        const { declare, value, decorators } = member.node;
        if (declare || !useDefineForClassFields && !value && !decorators?.length) member.remove();
      }
    } });
  } },
});

const replaceExportAssignment = ({ template }) => ({
  name: 'replace-ts-export-assignment',
  visitor: { TSExportAssignment(path) { path.replaceWith(template('module.exports = ASSIGNMENT;')({ ASSIGNMENT: path.node.expression })); } },
});

/** Makes a call of an import start at the name of the function, which Node then reports as its location. */
const mapImportedCallsToStart = () => ({
  name: 'map-interop-calls-to-callee-start',
  visitor: {},
  post(file) {
    file.path.traverse({ CallExpression({ node: { callee } }) {
      if (callee.type === 'SequenceExpression' && !callee.loc) callee.expressions.at(-1).loc = null;
    } });
  },
});

function jsxPlugin(babel, jsx) {
  if (jsx?.jsx === 'react') {
    return [babel.reactJsx, { throwIfNamespace: false, runtime: 'classic', pragma: jsx.jsxFactory, pragmaFrag: jsx.jsxFragmentFactory }];
  }
  const plugin = jsx?.jsx === 'react-jsxdev' ? babel.reactJsxDevelopment : babel.reactJsx;
  return [plugin, { throwIfNamespace: false, runtime: 'automatic', importSource: jsx?.jsxImportSource }];
}

function babelOptions(babel, filename, { isModule, isTyped, useDefineForClassFields, jsx }) {
  return {
    filename,
    browserslistConfigFile: false,
    babelrc: false,
    configFile: false,
    assumptions: { setPublicClassFields: true },
    presets: isTyped ? [[babel.typescript, { onlyRemoveTypeImports: false, allowDeclareFields: useDefineForClassFields }]] : [],
    plugins: [
      [babel.importAttributes, { deprecatedAssertSyntax: true }],
      ...isTyped ? [
        stripTypeOnlyFields(useDefineForClassFields),
        [babel.decorators, { version: '2023-05' }],
        ...useDefineForClassFields ? [] : [babel.classProperties, babel.classStaticBlock, babel.privateMethods],
        replaceExportAssignment,
        ...nodeMajor < 24 ? [babel.explicitResourceManagement] : [],
      ] : [],
      jsxPlugin(babel, jsx),
      ...isModule ? [] : [babel.commonjs, mapImportedCallsToStart],
    ],
    compact: false,
    sourceMaps: 'inline',
  };
}
