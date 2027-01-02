import assert from 'node:assert/strict';
import { C, H, T, gitIgnored, inOrder, notwo, ok, pn, slowPair, two } from '../lib/project.mjs';

const PJ = (k, projects, spec, check, o = {}) => C('TestProject.' + k, spec, check, { cfg: { projects }, ...o });
PJ('name', [{ name: 'A' }, { name: 'B' }], pn, ok('p:A', 'p:B'));
PJ(
  'use',
  [{ name: 'A', use: { viewport: { width: 350, height: 300 } } }],
  `test('x', async ({ page }) => log('w' + await page.evaluate(() => innerWidth)));`,
  ok('w350'),
);
PJ(
  'dependencies',
  [
    { name: 'B', dependencies: ['setup'], testMatch: '**/a.spec.ts' },
    { name: 'setup', testMatch: '**/*.setup.ts' },
  ],
  T('log("main")'),
  (r) => {
    ok('setup', 'main')(r);
    assert(r.log.indexOf('setup') < r.log.indexOf('main'));
  },
  { pre: { 'a.setup.ts': H + T('log("setup")') } },
);
PJ(
  'teardown',
  [
    { name: 'setup', teardown: 'td', testMatch: '**/*.setup.ts' },
    { name: 'td', testMatch: '**/*.td.ts' },
    { name: 'B', dependencies: ['setup'], testMatch: '**/a.spec.ts' },
  ],
  T('log("main")'),
  (r) => {
    ok('setup', 'main', 'down')(r);
    assert.match(r.log, /setup\nmain\ndown/);
  },
  { pre: { 'a.setup.ts': H + T('log("setup")'), 'a.td.ts': H + T('log("down")') } },
);
for (const [k, v, sp, ch] of [
  ['retries', 1, T(`log('r' + testInfo.retry); if (!testInfo.retry) throw 1`), ok('r1')],
  ['timeout', 6000, T(`log('t' + testInfo.timeout)`), ok('t6000')],
  ['repeatEach', 2, T(`log('i' + testInfo.repeatEachIndex)`), ok('i1')],
  ['fullyParallel', true, two, ok('one')],
  ['testIgnore', '**/b.spec.ts', T('log("k")'), ok('k')],
  ['testMatch', '**/a.spec.ts', T('log("k")'), ok('k')],
  ['testDir', '.', T('log("k")'), ok('k')],
  [
    'expect',
    { timeout: 200 },
    `test('x', async ({ page }) => { const t = Date.now(); await expect(page.locator('z')).toBeVisible().catch(() => {}); log('q' + (Date.now() - t < 2500)); });`,
    ok('qtrue'),
  ],
  ['metadata', { a: 1 }, T('log("m" + testInfo.project.metadata.a)'), ok('m1')],
])
  PJ(k, [{ name: 'A', [k]: v }], sp, ch);

const width = `test('x', async ({ page }) => log('w' + await page.evaluate(() => innerWidth)));`;
const sized = (name, size) => ({ name, use: { viewport: { width: size, height: 300 } } });
PJ('name#every-project', [sized('A', 310), sized('B', 320)], width, ok('w310', 'w320'));
C('CLI.--project', width, (r) => (ok('w320')(r), assert(!r.log.includes('w310'))), {
  cfg: { projects: [sized('A', 310), sized('B', 320)] },
  args: ['--project', 'B'],
});
C('TestProject.grep', two, notwo, { cfg: { projects: `[{ name: 'A', grep: /@x/ }]` }, raw: 1 });
C('TestProject.grepInvert', two, notwo, { cfg: { projects: `[{ name: 'A', grepInvert: /two/ }]` }, raw: 1 });
PJ('outputDir', [{ name: 'A', outputDir: './out' }], T('log(testInfo.outputDir)'), ok('/out/'));
PJ('snapshotDir', [{ name: 'A', snapshotDir: './shots' }], T(`log(testInfo.snapshotPath('s.txt'))`), ok('/shots/'));
PJ(
  'snapshotPathTemplate',
  [{ name: 'A', snapshotPathTemplate: '{testDir}/tpl/{arg}{ext}' }],
  T(`log(testInfo.snapshotPath('s.txt'))`),
  ok('/tpl/s.txt'),
);
PJ(
  'ignoreSnapshots',
  [{ name: 'A', ignoreSnapshots: true }],
  T(`expect('a').toMatchSnapshot('s.txt'); log('k')`),
  ok('k'),
  { pre: { 'a.spec.ts-snapshots/s-A-linux.txt': 'b', 'a.spec.ts-snapshots/s-A.txt': 'b' } },
);
PJ('respectGitIgnore', [{ name: 'A', testDir: '.', respectGitIgnore: true }], T('log("k")'), gitIgnored, {
  pre: { '.gitignore': 'ignored/\n', 'ignored/b.spec.ts': H + T('log("ignored")') },
});
PJ('workers', [{ name: 'A', workers: 1 }], slowPair('a'), inOrder, {
  cfg: { workers: 2, projects: [{ name: 'A', workers: 1 }] },
  pre: { 'b.spec.ts': H + slowPair('b') },
});
PJ(
  'webServer',
  [{ name: 'A', webServer: { command: 'node srv.cjs', url: 'http://localhost:45873', reuseExistingServer: false } }],
  `test('x', async ({ page }) => { await page.goto('http://localhost:45873'); log('k'); });`,
  ok('k'),
  { pre: { 'srv.cjs': `require('http').createServer((q, r) => r.end('ok')).listen(45873)` } },
);
PJ(
  'default',
  [
    { name: 'A', testMatch: '**/a.spec.ts' },
    { name: 'slow', testMatch: '**/b.spec.ts', default: false },
  ],
  two,
  (r) => {
    ok('one')(r);
    assert(!r.log.includes('slow'));
  },
  { pre: { 'b.spec.ts': H + T('log("slow")') } },
);
