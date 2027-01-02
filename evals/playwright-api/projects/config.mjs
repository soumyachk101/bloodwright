import assert from 'node:assert/strict';
import fs from 'node:fs';
import { C, H, T, bad, gitIgnored, notwo, ok, projectChecks, two } from '../lib/project.mjs';

const F = (k, v, spec, check, o = {}) => C('TestConfig.' + k, spec, check, { cfg: { [k]: v }, ...o });
F('grep', '/@x/', two, notwo, { raw: 1 });
F('grepInvert', '/two/', two, notwo, { raw: 1 });
F('timeout', 300, T(`log('k'); await new Promise(r => setTimeout(r, 3000))`), bad('k'));
F('retries', 1, T(`log('r' + testInfo.retry); if (!testInfo.retry) throw 1`), ok('r0', 'r1'));
F('repeatEach', 3, T(`log('i' + testInfo.repeatEachIndex)`), ok('i0', 'i2'));
F('workers', 1, two, ok('one', 'two'));
F('workers#percent', '50%', two, ok('one'));
projectChecks.at(-1).cfg = { workers: '50%' };
F('fullyParallel', true, two, ok('one', 'two'));
F('forbidOnly', true, `test.only('x', () => log('k'))`, (r) => assert.notEqual(r.code, 0));
F('maxFailures', 1, `test('a', () => { log('a'); throw 1 }); test('b', () => log('bb'));`, (r) => {
  bad('a')(r);
  assert(!r.log.includes('bb'));
});
F(
  'globalTimeout',
  1500,
  `test('a', async () => { log('k'); await new Promise(r => setTimeout(r, 6000)); log('no') })`,
  (r) => {
    bad('k')(r);
    assert(!r.log.includes('no'));
  },
);
F(
  'expect',
  { timeout: 200 },
  `test('x', async ({ page }) => { const t = Date.now(); await expect(page.locator('z')).toBeVisible().catch(() => {}); log('q' + (Date.now() - t < 2500)); });`,
  ok('qtrue'),
);
F('testMatch', '**/*.zz.ts', T('log("no")'), ok('k'), { pre: { 'b.zz.ts': H + T('log("k")') } });
F(
  'testIgnore',
  '**/b.spec.ts',
  T('log("k")'),
  (r) => {
    ok('k')(r);
    assert(!r.log.includes('no'));
  },
  { pre: { 'b.spec.ts': H + T('log("no")') } },
);
F('testDir', './e', '', ok('k'), { pre: { 'e/b.spec.ts': H + T('log("k")') } });
F('globalSetup', './gs.ts', T('log("env" + process.env.GS)'), ok('gs', 'env7', 'gone'), {
  pre: {
    'gs.ts': `import fs from 'node:fs'; export default async () => { fs.appendFileSync(process.env.LOG, 'gs\\n'); process.env.GS = '7'; return () => fs.appendFileSync(process.env.LOG, 'gone\\n'); };`,
  },
});
F('globalTeardown', './gt.ts', T('log("k")'), ok('gtd'), {
  pre: {
    'gt.ts': `import fs from 'node:fs'; export default async () => fs.appendFileSync(process.env.LOG, 'gtd\\n');`,
  },
});
F(
  'webServer',
  { command: 'node srv.cjs', url: 'http://localhost:45871', reuseExistingServer: false },
  `test('x', async ({ page }) => { await page.goto('http://localhost:45871'); log('k'); });`,
  ok('k'),
  { pre: { 'srv.cjs': `require('http').createServer((q, r) => r.end('ok')).listen(45871)` } },
);
F(
  'webServer#port-array',
  0,
  `test('x', async ({ page }) => { await page.goto('http://localhost:45872'); log('k'); });`,
  ok('k'),
  { pre: { 'srv.cjs': `require('http').createServer((q, r) => r.end('ok')).listen(+process.env.PORT)` } },
);
projectChecks.at(-1).cfg = {
  webServer: [{ command: 'node srv.cjs', port: 45872, env: { PORT: '45872' }, stdout: 'pipe', timeout: 9000 }],
};
const shot = T(`expect('a').toMatchSnapshot('s.txt'); log('k')`);
F('metadata', { a: 7 }, T('log("m" + testInfo.config.metadata.a)'), ok('m7'));
F('name', 'nm', T('log("n:" + testInfo.project.name)'), ok('n:nm'));
F('outputDir', './out', T('log(testInfo.outputDir)'), ok('/out/'));
F('preserveOutput', 'never', T(`fs.writeFileSync(testInfo.outputPath('kept.txt'), 'x'); log('k')`), (r) => {
  ok('k')(r);
  assert(!fs.readdirSync(r.dir, { recursive: true }).some((file) => file.endsWith('kept.txt')));
});
F('quiet', true, T(`console.log('NOISE'); log('k')`), (r) => {
  ok('k')(r);
  assert(!r.out.includes('NOISE'));
});
F('reportSlowTests', { max: 1, threshold: 1 }, T(`await new Promise(r => setTimeout(r, 50)); log('k')`), (r) => {
  ok('k')(r);
  assert.match(r.out, /slow test file/i);
});
F('respectGitIgnore', true, T('log("k")'), gitIgnored, {
  cfg: { respectGitIgnore: true, testDir: '.' },
  pre: { '.gitignore': 'ignored/\n', 'ignored/b.spec.ts': H + T('log("ignored")') },
});
F(
  'retryStrategy',
  'deferred',
  T(`log('a' + testInfo.retry); if (!testInfo.retry) throw 1`, 'a') + T('log("b")', 'b'),
  (r) => {
    ok('a0', 'a1', 'b')(r);
    assert(r.log.indexOf('b') < r.log.indexOf('a1'), 'the retry ran before the other test');
  },
  { cfg: { retryStrategy: 'deferred', retries: 1 } },
);
F('snapshotDir', './shots', T(`log(testInfo.snapshotPath('s.txt'))`), ok('/shots/'));
F('snapshotPathTemplate', '{testDir}/tpl/{arg}{ext}', T(`log(testInfo.snapshotPath('s.txt'))`), ok('/tpl/s.txt'));
F('tag', '@g', T('log(testInfo.tags)'), ok('@g'));
F('updateSnapshots', 'all', shot, ok('k'));
F('updateSourceMethod', 'overwrite', T('log(testInfo.config.updateSourceMethod)'), ok('overwrite'));
F('ignoreSnapshots', true, shot, ok('k'), {
  pre: { 'a.spec.ts-snapshots/s-linux.txt': 'b', 'a.spec.ts-snapshots/s.txt': 'b' },
});
F('failOnFlakyTests', true, T(`log('k'); if (!testInfo.retry) throw 1`), bad('k'), {
  cfg: { failOnFlakyTests: true, retries: 1 },
});
F(
  'captureGitInfo',
  { commit: true },
  T('log("hash " + testInfo.config.metadata.gitCommit.hash.length)'),
  ok('hash 40'),
  {
    git: true,
  },
);
F(
  'build',
  { external: ['**/plain.ts'] },
  `import { v } from './plain'; test('x', () => log('v' + v));`,
  (r) => {
    assert.notEqual(r.code, 0, 'an external file was transpiled');
    assert.match(r.out, /SyntaxError/);
  },
  { pre: { 'plain.ts': 'enum E { A } export const v = E.A;' } },
);
F('reporter', 'json', T('log("k")'), (r) => {
  ok('k')(r);
  assert(JSON.parse(r.stdout).suites.length);
});
F(
  'shard',
  { current: 1, total: 2 },
  two,
  (r) => {
    assert.equal(r.code, 0, r.out.slice(-200));
    assert.equal(r.log.trim().split('\n').length, 1);
  },
  { cfg: { shard: { current: 1, total: 2 }, fullyParallel: true } },
);
F('tsconfig', './other.json', `import { v } from '@lib/v'; test('x', () => log('v' + v));`, ok('v6'), {
  pre: {
    'other.json': '{"compilerOptions":{"baseUrl":".","paths":{"@lib/*":["lib/*"]}}}',
    'lib/v.ts': 'export const v = 6;',
  },
});
F('tsconfig#paths', 0, `import { v } from '@lib/v'; test('x', () => log('v' + v));`, ok('v6'), {
  pre: {
    'tsconfig.json': '{"compilerOptions":{"baseUrl":".","paths":{"@lib/*":["lib/*"]}}}',
    'lib/v.ts': 'export const v = 6;',
  },
});
projectChecks.at(-1).cfg = {};
