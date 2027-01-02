import assert from 'node:assert/strict';
import { C, T, bad, ok } from '../lib/project.mjs';

C('TestType.()', T('log("x")'), ok('x'));
C(
  'TestType.()#details',
  `test('t', { tag: '@a', annotation: { type: 'issue', description: 'd' } }, async ({}, i) => { log(i.tags); log(i.annotations); });`,
  ok('["@a"]', 'issue'),
);
C('TestType.only', T('log("no")', 'a') + `test.only('b', () => log('yes'));`, (r) => {
  ok('yes')(r);
  assert(!r.log.includes('no'));
});
C(
  'TestType.skip',
  `test.skip('a', () => log('no')); test('b', () => { test.skip(true, 'w'); log('no'); }); test('c', () => log('yes'));`,
  (r) => {
    ok('yes')(r);
    assert(!r.log.includes('no'));
  },
);
C('TestType.skip#no-args', `test('b', () => { test.skip(); log('no'); });`, (r) => {
  assert.equal(r.code, 0, r.out.slice(-400));
  assert(!r.log.includes('no'));
});
C('TestType.skip#details', `test.skip('a', { tag: '@x' }, () => log('no')); test('c', () => log('yes'));`, ok('yes'));
C(
  'TestType.skip#callback',
  `test.skip(({ browserName }) => browserName === 'chromium', 'r'); test('a', () => log('no'));`,
  (r) => {
    assert.equal(r.code, 0);
    assert(!r.log.includes('no'));
  },
);
C(
  'TestType.fixme',
  `test.fixme('a', () => log('no')); test('b', () => { test.fixme(true, 'w'); log('no'); }); test('c', () => log('yes'));`,
  (r) => {
    ok('yes')(r);
    assert(!r.log.includes('no'));
  },
);
C(
  'TestType.fail',
  `test('a', () => { test.fail(); log('x'); throw new Error('q'); }); test.fail('b', () => { throw new Error('z'); });`,
  ok('x'),
);
C('TestType.fail#unexpected-pass', `test('a', () => { test.fail(); log('x'); });`, bad('x'));
C('TestType.slow', `test('a', () => { test.slow(); log('t=' + test.info().timeout); });`, ok('t=90000'));
C(
  'TestType.setTimeout',
  `test('a', async () => { test.setTimeout(300); log('x'); await new Promise(r => setTimeout(r, 3000)); });`,
  bad('x'),
);
C('TestType.abort', `test('a', () => { test.abort('m'); log('no'); });`, (r) => {
  assert.notEqual(r.code, 0);
  assert(!r.log.includes('no'));
  assert.match(r.out, /\bm\b/);
  assert(!/not a function/.test(r.out));
});
C('TestType.info', `test('my', () => log(test.info().title));`, ok('my'));
C('TestType.step', T(`const v = await test.step('s', async () => 5); log('v' + v);`), ok('v5'));
C(
  'TestType.step#stepInfo-timeout',
  T(
    `await test.step('s', async step => { log(typeof step.skip); }); let e; try { await test.step('z', () => new Promise(r => setTimeout(r, 2000)), { timeout: 100 }); } catch (x) { log('timed'); }`,
  ),
  ok('function', 'timed'),
);
C('TestType.step#skip', T(`await test.step.skip('s', async () => log('no')); log('after')`), (r) => {
  ok('after')(r);
  assert(!r.log.includes('no'));
});
for (const h of ['beforeAll', 'beforeEach', 'afterEach', 'afterAll'])
  C(
    'TestType.' + h,
    `test.${h}(async () => log('${h}')); test.${h}('named', async ({}, i) => log('n${h}')); test('a', () => log('body'));`,
    ok(h, 'n' + h, 'body'),
  );
C(
  'TestType.beforeAll#browser-fixture',
  `test.beforeAll(async ({ browser }) => { const p = await browser.newPage(); log('v' + await p.evaluate(() => 2)); await p.close(); }); test('a', () => {});`,
  ok('v2'),
);
C(
  'TestType.extend',
  `const t = test.extend({ a: async ({}, use) => { log('up'); await use(1); log('down'); }, o: ['def', { option: true }] }); t.use({ o: 'set' }); t('x', ({ a, o }) => log(a + o));`,
  ok('up', '1set', 'down'),
);
C(
  'TestType.extend#worker-auto',
  `const t = test.extend({ w: [async ({}, use, i) => { log('w' + i.workerIndex); await use(1); }, { scope: 'worker', auto: true }], a: [async ({}, use) => { log('auto'); await use(); }, { auto: true }] }); t('x', () => {}); t('y', () => {});`,
  (r) => {
    ok('w0', 'auto')(r);
    assert.equal(r.log.split('w0').length, 2);
  },
);
C(
  'TestType.extend#timeout-box-title',
  `const t = test.extend({ a: [async ({}, use) => { await use(1); }, { timeout: 5000, box: true, title: 'q' }] }); t('x', ({ a }) => log('a' + a));`,
  ok('a1'),
);
C(
  'TestType.extend#override-page',
  `const t = test.extend({ page: async ({ page }, use) => { page.zz = 5; await use(page); } }); t('x', ({ page }) => log('p' + page.zz));`,
  ok('p5'),
);
C(
  'TestType.extend#override-context',
  `const t = test.extend({ context: async ({ browser }, use) => { const c = await browser.newContext({ viewport: { width: 300, height: 300 } }); await use(c); await c.close(); } }); t('x', async ({ page }) => log('w' + await page.evaluate(() => innerWidth)));`,
  ok('w300'),
);
C(
  'TestType.extend#override-storageState',
  `const t = test.extend({ storageState: async ({}, use) => { await use({ cookies: [{ name: 'c', value: '1', domain: 'a.test', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }], origins: [] }); } }); t('x', async ({ context }) => log('n' + (await context.cookies()).length));`,
  ok('n1'),
);
C(
  'TestType.extend#destructure-default',
  `const t = test.extend({ a: async ({}, use) => use({ n: 4 }) }); t('x', async ({ a: renamed, page }, { title }) => log('n' + renamed.n + title));`,
  ok('n4x'),
);
C('TestType.expect', `test('x', () => { test.expect(1).toBe(1); log('k'); });`, ok('k'));
C(
  'TestType.use',
  `test.use({ viewport: { width: 321, height: 200 } }); test('x', async ({ page }) => log('w' + await page.evaluate(() => innerWidth)));`,
  ok('w321'),
);
C(
  'TestType.use#describe-scope',
  `test.describe('group', () => { test.use({ viewport: { width: 444, height: 300 } }); test('x', async ({ page }) => log('w' + await page.evaluate(() => innerWidth))); });`,
  ok('w444'),
);
C(
  '(export).mergeTests',
  `import { mergeTests } from '@playwright/test'; const a = test.extend({ a: async ({}, u) => u(1) }), b = test.extend({ b: async ({}, u) => u(2) }); mergeTests(a, b)('x', ({ a, b }) => log('s' + (a + b)));`,
  ok('s3'),
);
C(
  'TestType.describe',
  `test.describe('g', () => { test('x', ({}, i) => log(i.titlePath.slice(-2).join('/'))); });`,
  ok('g/x'),
);
C('TestType.describe#anonymous', `test.describe(() => { test('x', () => log('k')); });`, ok('k'));
C(
  'TestType.describe#details',
  `test.describe('g', { tag: '@q' }, () => { test('x', ({}, i) => log(i.tags)); });`,
  ok('@q'),
);
C(
  'TestType.describe.skip',
  `test.describe.skip('g', () => { test('x', () => log('no')); }); test('y', () => log('yes'));`,
  (r) => {
    ok('yes')(r);
    assert(!r.log.includes('no'));
  },
);
C(
  'TestType.describe.fixme',
  `test.describe.fixme('g', () => { test('x', () => log('no')); }); test('y', () => log('yes'));`,
  (r) => {
    ok('yes')(r);
    assert(!r.log.includes('no'));
  },
);
C(
  'TestType.describe.only',
  `test.describe.only('g', () => { test('x', () => log('yes')); }); test('y', () => log('no'));`,
  (r) => {
    ok('yes')(r);
    assert(!r.log.includes('no'));
  },
);
C(
  'TestType.describe.serial',
  `test.describe.serial('g', () => { test('x', () => { log('one'); throw 1; }); test('y', () => log('no')); });`,
  (r) => {
    bad('one')(r);
    assert(!r.log.includes('no'), 'serial did not skip');
  },
);
C('TestType.describe.parallel', `test.describe.parallel('g', () => { test('x', () => log('yes')); });`, ok('yes'));
C(
  'TestType.describe.configure',
  `test.describe.configure({ mode: 'serial', retries: 1, timeout: 7000 }); test('x', ({}, i) => { log('r' + i.retry + 't' + i.timeout); if (!i.retry) throw 1; });`,
  ok('r0t7000', 'r1t7000'),
);
