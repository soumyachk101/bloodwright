import { C, bad, ok } from '../lib/project.mjs';

C('Loader.cjs-require', null, ok('k'), {
  pre: {
    'c.spec.js': `const { test, expect } = require('@playwright/test'); test('x', () => require('fs').appendFileSync(process.env.LOG, 'k'));`,
  },
});
C('Loader.ts-extensionless', `import { v } from './v'; test('x', () => log('v' + v));`, ok('v3'), {
  pre: { 'v.ts': 'export const v = 3;' },
});
C('Loader.ts-index-dir', `import { v } from './po'; test('x', () => log('v' + v));`, ok('v3'), {
  pre: { 'po/index.ts': 'export const v = 3;' },
});
C(
  'Loader.ts-param-props',
  `class A { constructor(private readonly p: number) {} get() { return this.p; } } test('x', () => log('v' + new A(3).get()));`,
  ok('v3'),
);
C(
  'Loader.ts-decorators',
  `function d(t: any, c: any) { return function (this: any, ...a: any[]) { return 'd' + t.call(this, ...a); }; } class A { @d m() { return 1; } } test('x', () => log(new A().m()));`,
  ok('d1'),
);
C('Loader.json-import', `import j from './d.json'; test('x', () => log('v' + j.a));`, ok('v1'), {
  pre: { 'd.json': '{"a":1}' },
});
C('Loader.jsx-type-module-js', `import { v } from './v.js'; test('x', () => log('v' + v));`, ok('v3'), {
  pre: { 'v.ts': 'export const v = 3;' },
});
C(
  'Loader.type-import',
  `import { Page, Locator } from '@playwright/test'; class PO { readonly l: Locator; constructor(p: Page) { this.l = p.locator('p'); } } test('x', ({ page }) => { new PO(page); log('k'); });`,
  ok('k'),
);
C(
  'Loader.namespace-enum',
  `enum E { A = 'q' } namespace N { export const z = 1; } test('x', () => log(E.A + N.z));`,
  ok('q1'),
);
C(
  'Loader.import-playwright',
  `import { chromium } from 'playwright'; test('x', () => log(chromium.name()));`,
  ok('chromium'),
);
C(
  'Isolation.unhandled-rejection',
  `test('a', async () => { log('a'); Promise.reject(new Error('stray')); await new Promise(r => setTimeout(r, 50)); }); test('b', () => log('bb'));`,
  bad('a', 'bb'),
);
C(
  'Isolation.timeout-pending-action',
  `test('a', async ({ page }) => { test.setTimeout(500); page.waitForEvent('popup'); page.waitForResponse('**/x'); await page.locator('z').click(); }); test('b', () => log('bb'));`,
  bad('bb'),
);
C(
  'Isolation.worker-restart-after-failure',
  `let n = 0; test('a', () => { n++; throw 1; }); test('b', () => log('n' + n));`,
  bad('n0'),
);
C('Isolation.exit', `test('a', () => process.exit(3)); test('b', () => log('bb'));`, bad('bb'));
C(
  'Isolation.leaked-context',
  `test('a', async ({ browser }) => { const c = await browser.newContext(); await c.newPage(); }); test('b', async ({ page }) => { log('p' + page.url()); });`,
  ok('pabout:blank'),
);
