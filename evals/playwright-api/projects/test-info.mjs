import assert from 'node:assert/strict';
import { C, T, bad, ok } from '../lib/project.mjs';

const I = (n, expr, want, pre = '') =>
  C('TestInfo.' + n, pre + T(`log('v=' + JSON.stringify(${expr}));`), ok('v=' + want));
I('title', 'testInfo.title', '"t"');
I('titlePath', 'testInfo.titlePath.at(-1)', '"t"');
I('file', `testInfo.file.endsWith('a.spec.ts')`, 'true');
I('line', 'testInfo.line', '2');
I('column', 'testInfo.column', '1');
I('fn', 'typeof testInfo.fn', '"function"');
I('retry', 'testInfo.retry', '0');
I('workerIndex', 'testInfo.workerIndex', '0');
I('parallelIndex', 'testInfo.parallelIndex', '0');
I('repeatEachIndex', 'testInfo.repeatEachIndex', '0');
I('status', 'testInfo.status', '"passed"');
I('expectedStatus', 'testInfo.expectedStatus', '"passed"');
I('annotations', 'testInfo.annotations', '[]');
I('attachments', 'testInfo.attachments', '[]');
I('errors', 'testInfo.errors', '[]');
I('tags', 'testInfo.tags', '[]');
I('locks', 'testInfo.locks', '[]');
I('testId', 'typeof testInfo.testId', '"string"');
I('timeout', 'testInfo.timeout', '30000');
I('duration', 'typeof testInfo.duration', '"number"');
I('config', 'typeof testInfo.config.rootDir', '"string"');
I('project', 'typeof testInfo.project.name', '"string"');
I('outputDir', 'typeof testInfo.outputDir', '"string"');
I('snapshotDir', 'typeof testInfo.snapshotDir', '"string"');
I('snapshotSuffix', 'typeof testInfo.snapshotSuffix', '"string"');
I('snapshotPath', `typeof testInfo.snapshotPath('a.png')`, '"string"');
I('outputPath', `testInfo.outputPath('a').endsWith('a')`, 'true');
C(
  'TestInfo.error',
  `test.afterEach(({}, i) => log('e:' + i.error?.message + i.status)); ` + T(`throw new Error('boo')`),
  bad('boofailed'),
);
C(
  'TestInfo.attach',
  T(`await testInfo.attach('n', { body: 'z', contentType: 'text/plain' }); log('n' + testInfo.attachments.length)`),
  ok('n1'),
);
C(
  'TestInfo.setTimeout',
  T(`testInfo.setTimeout(300); log('x'); await new Promise(r => setTimeout(r, 3000));`),
  bad('x'),
);
for (const m of ['skip', 'fixme'])
  C('TestInfo.' + m, T(`log('b'); testInfo.${m}(true, 'x'); log('no');`), (r) => {
    ok('b')(r);
    assert(!r.log.includes('no'));
  });
C('TestInfo.fail', T(`testInfo.fail(); log('b'); throw 1;`), ok('b'));
C('TestInfo.slow', T(`testInfo.slow(); log('t' + testInfo.timeout);`), ok('t90000'));
const SI = (n, b, w) => C('TestStepInfo.' + n, T(`await test.step('s', async s => { ${b} });`), ok(w));
SI('attach', `await s.attach('n', { body: 'z' }); log('k')`, 'k');
SI('skip', `log('k'); s.skip(true, 'z'); throw 1`, 'k');
SI('annotations', 'log("a" + s.annotations.length)', 'a0');
SI('titlePath', 'log(s.titlePath.at(-1))', 's');
for (const k of ['config', 'project', 'workerIndex', 'parallelIndex'])
  C(
    'WorkerInfo.' + k,
    `const t = test.extend({ w: [async ({}, use, i) => { log('t:' + typeof i.${k}); await use(1); }, { scope: 'worker' }] }); t('x', ({ w }) => {});`,
    ok(k.endsWith('Index') ? 't:number' : 't:object'),
  );
C('Expect.soft#continues', T(`expect.soft(1).toBe(2); log('after');`), bad('after'));
C(
  'SnapshotAssertions.toMatchSnapshot',
  T(`expect('abc').toMatchSnapshot('a.txt'); log('k')`),
  (r) => {
    ok('k')(r);
  },
  { pre: { 'a.spec.ts-snapshots/a-linux.txt': 'abc' } },
);
C(
  'SnapshotAssertions.toMatchSnapshot#mismatch',
  T(`log('k'); expect('abX').toMatchSnapshot('a.txt');`),
  (r) => {
    bad('k')(r);
    assert(!/not a function/.test(r.out));
  },
  { pre: { 'a.spec.ts-snapshots/a-linux.txt': 'abc' } },
);
for (const [k, e] of [
  ['PageAssertions', 'page'],
  ['LocatorAssertions', "page.locator('p')"],
]) {
  C(
    k + '.toHaveScreenshot',
    `test('x', async ({ page }) => { await page.setContent('<p>hi'); await expect(${e}).toHaveScreenshot('a.png'); log('k'); });`,
    ok('k'),
    { args: ['--update-snapshots'] },
  );
  C(
    k + '.toMatchAriaSnapshot#name-file',
    `test('x', async ({ page }) => { await page.setContent('<p>hi</p>'); await expect(${e === 'page' ? e : "page.locator('body')"}).toMatchAriaSnapshot({ name: 'a.aria.yml' }); log('k'); });`,
    ok('k'),
    { pre: { 'a.spec.ts-snapshots/a.aria.yml': '- paragraph: hi\n' } },
  );
}
