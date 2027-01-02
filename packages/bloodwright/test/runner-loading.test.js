import { parity as compare } from './fixtures/parity.js';

const parity = (title, files, options) => compare(title, files, { ...options, isBare: true });

const base = `import { test, expect } from '@playwright/test';\nimport { appendFileSync } from 'node:fs';
const log = value => appendFileSync(process.env.LOG, value + '\\n');\n`;
const modulePackage = JSON.stringify({ type: 'module' });
const commonPackage = JSON.stringify({ name: 'suite' });
const tsconfig = (compilerOptions, rest) => JSON.stringify({ compilerOptions, ...rest });

for (const [kind, manifest] of [['an ES module package', modulePackage], ['a CommonJS package', commonPackage]]) {
  parity('path aliases, baseUrl and extended tsconfigs in ' + kind, {
    'package.json': manifest,
    'base.json': tsconfig({ paths: { '@lib/*': ['./lib/*'], '@lib/exact': ['./other/exact.ts'] } }),
    'tsconfig.json': `{ // a comment\n "extends": "./base.json", "compilerOptions": { "baseUrl": ".", /* "x" */ }, }`,
    'lib/a.ts': `export const a = 'aliased';`, 'lib/folder/index.ts': `export const f = 'folder';`, 'other/exact.ts': `export const e = 'exact';`,
    'a.spec.ts': base + `import { a } from '@lib/a'; import { f } from '@lib/folder'; import { e } from '@lib/exact'; import { a as b } from 'lib/a';
      test('x', () => log([a, f, e, b].join()));`,
  });
  parity('types that are imported as values in ' + kind, {
    'package.json': manifest,
    'types.ts': `export interface Shape { a: number } export type Name = string; export const value = 4; log: console.log; export default interface Main {}`,
    'effect.ts': `(globalThis as any).effect = 'ran'; export type Only = 1;`,
    'a.spec.ts': base + `import Main, { Shape, value, type Name } from './types'; import { Only } from './effect';
      // Shape is mentioned here
      const shape: Shape = { a: value }; const name: Name = 'n'; let only: Only | Main;
      test('x', () => log(shape.a + name + (globalThis as any).effect));`,
  });
  parity('accessor decorators, enums, and field semantics in ' + kind, {
    'package.json': manifest, 'tsconfig.json': tsconfig({ target: 'ES2020' }),
    'a.spec.ts': base + `class Parent { value = 1; constructor() { (this as any).init(); } } class Child extends Parent { value!: number; extra: string; init() { this.extra = 'kept'; } }
      function named(target: any, context: any) { return function (...args: any[]) { return context.name + args[0]; }; } class D { @named run(x: number) { return x; } }
      enum E { A = 1, B } test('x', { tag: '@fast' }, () => { const c = new Child(); log([c.value, c.extra, new D().run(2 as any), E.B].join()); });`,
  });
  parity('lines of errors and steps in ' + kind, {
    'package.json': manifest,
    'reporter.js': (manifest === modulePackage ? 'export default' : 'module.exports =') + ` class { onTestEnd(test, { errors }) { require; } }`.replace('require;', `
      const line = test.title + ':' + test.location.line + ':' + errors[0]?.location?.line; process.getBuiltinModule('fs').appendFileSync(process.env.LOG, line + '\\n');`),
    'a.spec.ts': base + `enum E { A = 'a' }\ninterface I {\n  a: 1;\n}\nfunction d(t: any, c: any) { return t; }\nclass A {\n  @d\n  run() {}\n}\n
test('fails', () => {\n  const a: I = { a: 1 };\n  expect(E.A).toBe('b');\n});`,
  }, { code: 1, config: `{ reporter: './reporter.js' }` });
}

parity('CommonJS specs and helpers that mix module styles', {
  'package.json': commonPackage,
  'helper.ts': `import path = require('path'); const value = path.basename(__filename) + require('./data.json').a; export = { value };`,
  'esm.mjs': `export const fromModule = 'module'; export default 'main';`, 'data.json': '{ "a": 1 }',
  'legacy.js': `Object.defineProperty(exports, '__esModule', { value: true }); exports.default = 'interop'; exports.named = 'named';`,
  'mixed.js': `import { named } from './legacy'; export const both = named + typeof require;`,
  'node_modules/dynamic/index.js': `const all = {}; for (const name of ['one', 'two']) all[name] = name; module.exports = all;`,
  'a.spec.ts': base + `import helper from './helper'; import legacy, { named } from './legacy'; import { both } from './mixed'; import { one } from 'dynamic'; import data from './data.json';
    const { fromModule } = require('./esm.mjs');
    test('x', async () => { log([helper.value, legacy, named, both, one, data.a, fromModule, typeof __dirname, (await import('./later')).later].join()); });`,
  'later.ts': `export const later: string = 'later';`,
  'b.spec.js': `const { test } = require('@playwright/test'); const { later } = require('./later'); test('b', () => { require('fs').appendFileSync(process.env.LOG, later + require('./helper').value + '\\n'); });`,
  'c.spec.cts': `import { test } from '@playwright/test'; test('c', () => { require('fs').appendFileSync(process.env.LOG, 'cts\\n'); });`,
});

parity('JSX, style imports and a config in CommonJS', {
  'package.json': commonPackage, 'style.css': 'p { color: red }',
  'tsconfig.json': tsconfig({ jsx: 'react', jsxFactory: 'h' }),
  'view.tsx': `import './style.css'; export const h = (type: string, props: any, ...children: any[]) => type + (props?.id ?? '') + children.join(); export const view = <p id="a">{'b'}</p>;`,
  'a.spec.tsx': base + `import { view } from './view'; test('x', () => log(view));`,
});

const aliased = { 'package.json': modulePackage, 'tsconfig.json': tsconfig({ paths: { v: ['./wrong.ts'] } }), 'wrong.ts': `export const v = 'wrong';`, 'right.ts': `export const v = 'right';`,
  'custom/tsconfig.e2e.json': tsconfig({ paths: { v: ['../right.ts'] } }), 'a.spec.ts': base + `import { v } from 'v'; test('x', () => log(v));` };
parity('the tsconfig of the config', aliased, { config: `{ tsconfig: './custom/tsconfig.e2e.json' }`, log: ['right'] });
parity('--tsconfig', aliased, { config: `{ tsconfig: './tsconfig.json' }`, args: ['--tsconfig', 'custom/tsconfig.e2e.json'], log: ['right'] });
parity('a tsconfig that does not exist', aliased, { config: `{ tsconfig: './missing.json' }`, code: 1, mayBeEmpty: true });
parity('files that build.external leaves alone', {
  'package.json': commonPackage, 'plain.js': `exports.kind = typeof exports;`, 'vendor/lib.js': `exports.source = (() => 1).toString(); // <p/>`,
  'a.spec.ts': base + `import { source } from './vendor/lib'; import { kind } from './plain'; test('x', () => log(source + kind));`,
}, { config: `{ build: { external: ['**/vendor/**'] } }` });


// The config makes a commit, then changes files, so that each tool runs in its own repository.
const repository = `import { execFileSync } from 'node:child_process'; import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@example.com', ...args], { stdio: 'pipe' });
if (!existsSync('.git')) {
  writeFileSync('.gitignore', 'node_modules\\nlog.txt\\ntest-results\\n'); git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'first');
  for (const file of CHANGED) appendFileSync(file, '\\n');
}
export default { workers: 1, projects: [{ name: 'setup', testMatch: 'setup.ts' }, { name: 'main', dependencies: ['setup'] }] };`;
const logging = (name, imports = '') => base + imports + `test('${name}', () => log('${name}'));`;
for (const [title, changed, args, options] of [
  ['through the files that they import', ['deep.ts'], ['--only-changed'], { log: ['setup', 'a', 'c'] }],
  ['that are new or changed themselves', ['b.spec.ts', 'new.spec.ts'], ['--only-changed=HEAD'], {}],
  ['when nothing changed', [], ['--only-changed'], { code: undefined, mayBeEmpty: true }],
  ['against an unknown commit', [], ['--only-changed=missing'], { code: 1, mayBeEmpty: true }],
]) for (const [kind, manifest] of [['ES module', modulePackage], ['CommonJS', commonPackage]]) {
  parity('--only-changed runs the tests ' + title + ' in ' + kind + ' files', {
    'package.json': manifest, 'playwright.config.ts': repository.replace('CHANGED', JSON.stringify(changed)), 'setup.ts': logging('setup'),
    'deep.ts': 'export const deep = 1;', 'helper.ts': `export { deep } from './deep';`,
    'a.spec.ts': logging('a', `import { deep } from './helper'; log.length + deep;\n`), 'b.spec.ts': logging('b'),
    'c.spec.ts': logging('c', `import * as all from './deep'; all.deep;\n`),
  }, { args, ...options });
}

parity('a playwright.config.cts', {
  'package.json': modulePackage, 'playwright.config.ts': undefined, 'playwright.config.cts': `module.exports = { testMatch: 'only.ts' as string };`,
  'only.ts': logging('only'), 'a.spec.ts': logging('a'),
});
