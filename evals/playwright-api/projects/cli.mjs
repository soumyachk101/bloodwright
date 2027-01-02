import assert from 'node:assert/strict';
import { C, H, T, art, bad, has, notwo, ok, two } from '../lib/project.mjs';

const A = (k, args, spec, check, o = {}) => C('CLI.' + k, spec, check, { args, ...o });
A('--grep', ['-g', '@x'], two, notwo);
A('--grep-invert', ['--grep-invert', 'two'], two, notwo);
A('--workers', ['-j', '1'], two, ok('one'));
A('--workers#long', ['--workers=2'], two, ok('one'));
A('--retries', ['--retries=1'], T(`log('r' + testInfo.retry); if (!testInfo.retry) throw 1`), ok('r1'));
A('--timeout', ['--timeout=300'], T(`log('k'); await new Promise(r => setTimeout(r, 3000))`), bad('k'));
A('--list', ['--list'], two, (r) => {
  assert.equal(r.code, 0, r.out.slice(-200));
  assert(!r.log);
  assert.match(r.out, /two/);
});
A(
  '--max-failures',
  ['--max-failures=1'],
  `test('a', () => { log('a'); throw 1 }); test('b', () => log('bb'));`,
  (r) => {
    bad('a')(r);
    assert(!r.log.includes('bb'));
  },
);
A('-x', ['-x'], `test('a', () => { log('a'); throw 1 }); test('b', () => log('bb'));`, (r) => {
  bad('a')(r);
  assert(!r.log.includes('bb'));
});
A('--repeat-each', ['--repeat-each=2'], T('log("i" + testInfo.repeatEachIndex)'), ok('i1'));
A('--forbid-only', ['--forbid-only'], `test.only('x', () => log('k'))`, (r) => {
  assert.notEqual(r.code, 0);
  assert(!/[Uu]nknown option/.test(r.out));
});
A('--pass-with-no-tests', ['--pass-with-no-tests', '-g', 'nothing'], two, (r) =>
  assert.equal(r.code, 0, r.out.slice(-200)),
);
A(
  '--shard',
  ['--shard=1/2'],
  two,
  (r) => {
    assert.equal(r.code, 0, r.out.slice(-200));
    assert.equal(r.log.trim().split('\n').length, 1);
  },
  { cfg: { fullyParallel: true } },
);
A('--browser', ['--browser=chromium'], two, ok('one'), { nocfg: 1 });
A('--shuffle', ['--shuffle'], two, ok('one'));
A('--test-list', ['--test-list=l.txt'], two, notwo, { pre: { 'l.txt': 'a.spec.ts › one @x\n' } });
A('--last-failed', ['--last-failed'], two, (r) => assert(!/[Uu]nknown option/.test(r.out)));
A('file-filter', ['a.spec'], two, ok('one'), { pre: { 'b.spec.ts': H + T('log("no")') } });
A('file:line', ['a.spec.ts:2'], `test('one', () => log('one'));\ntest('two', () => log('two'));`, notwo);
const parallel = [0, 1].map((n) =>
  T(`log('w' + testInfo.parallelIndex); await new Promise(r => setTimeout(r, 1500))`, 't' + n),
);
A('--fully-parallel', ['--fully-parallel', '--workers=2'], parallel.join(''), ok('w0', 'w1'));
A(
  '--global-timeout',
  ['--global-timeout=1500'],
  T(`log('k'); await new Promise(r => setTimeout(r, 6000)); log('no')`),
  (r) => {
    bad('k')(r);
    assert(!r.log.includes('no'));
  },
);
A('--quiet', ['--quiet'], T(`console.log('NOISE'); log('k')`), (r) => {
  ok('k')(r);
  assert(!r.out.includes('NOISE'));
});
A('--output', ['--output=out'], T('log(testInfo.outputDir)'), ok('/out/'));
A(
  '--no-deps',
  ['--no-deps', '--project=B'],
  T('log("main")'),
  (r) => {
    ok('main')(r);
    assert(!r.log.includes('setup'));
  },
  {
    cfg: {
      projects: [
        { name: 'B', dependencies: ['setup'], testMatch: '**/a.spec.ts' },
        { name: 'setup', testMatch: '**/*.setup.ts' },
      ],
    },
    pre: { 'a.setup.ts': H + T('log("setup")') },
  },
);
const shot = T(`expect('a').toMatchSnapshot('s.txt'); log('k')`);
const outdated = { 'a.spec.ts-snapshots/s-linux.txt': 'b', 'a.spec.ts-snapshots/s.txt': 'b' };
A('--update-snapshots', ['-u'], shot, ok('k'), { pre: outdated });
A('--ignore-snapshots', ['--ignore-snapshots'], shot, ok('k'), { pre: outdated });
A('--trace', ['--trace', 'on'], `test('x', async ({ page }) => { await page.setContent('<p>1'); log('k'); });`, (r) => {
  ok('k')(r);
  art('trace.zip')(r);
});
A('--tsconfig', ['--tsconfig=other.json'], `import { v } from '@lib/v'; test('x', () => log('v' + v));`, ok('v6'), {
  pre: {
    'other.json': '{"compilerOptions":{"baseUrl":".","paths":{"@lib/*":["lib/*"]}}}',
    'lib/v.ts': 'export const v = 6;',
  },
});
A(
  '--fail-on-flaky-tests',
  ['--fail-on-flaky-tests', '--retries=1'],
  T(`log('k'); if (!testInfo.retry) throw 1`),
  bad('k'),
);
A(
  '--only-changed',
  ['--only-changed'],
  two,
  (r) => {
    ok('changed')(r);
    assert(!r.log.includes('one'));
  },
  { git: true, changed: { 'b.spec.ts': H + T('log("changed")') } },
);
for (const k of ['list', 'line', 'dot', 'json', 'junit', 'html', 'github', 'blob', 'null', 'failures', 'perfetto'])
  A('--reporter#' + k, ['--reporter=' + k], two, (r) => {
    ok('one')(r);
    if (k === 'json') JSON.parse(r.stdout).suites.length;
    if (k === 'junit') assert.match(r.out, /<testsuite/);
    if (k === 'html') art('index.html')(r);
    if (k === 'blob') art('.zip')(r);
  });
const rep =
  `import fs from 'node:fs'; export default class { ` +
  [
    'onBegin',
    'onTestBegin',
    'onTestEnd',
    'onStepBegin',
    'onStepEnd',
    'onStdOut',
    'onStdErr',
    'onEnd',
    'onExit',
    'onError',
  ]
    .map((m) => `${m}(...a) { fs.appendFileSync(process.env.LOG, '${m};\\n'); }`)
    .join(' ') +
  ` printsToStdio() { fs.appendFileSync(process.env.LOG, 'printsToStdio;\\n'); return true; } preprocess() { fs.appendFileSync(process.env.LOG, 'preprocess;\\n'); } }`;
for (const m of [
  'onBegin',
  'onTestBegin',
  'onTestEnd',
  'onStepBegin',
  'onStepEnd',
  'onStdOut',
  'onStdErr',
  'onEnd',
  'onExit',
  'printsToStdio',
  'preprocess',
  'onError',
])
  C(
    'Reporter.' + m,
    T(`console.log('o'); console.error('e'); await test.step('s', () => {});`) +
      (m === 'onError' ? 'throw new Error("load");' : ''),
    has(m + ';'),
    { cfg: { reporter: [['./rep.ts']] }, pre: { 'rep.ts': rep } },
  );
