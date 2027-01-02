import { C, H, T, has } from '../lib/project.mjs';

/** Runs `spec` with a reporter class whose methods are `methods`; they can call `log`. */
const R = (id, methods, want, spec = T(`await test.step('s', async () => {});`, 'one') + T('log("ran two")', 'two')) =>
  C(id, spec, want, {
    cfg: { reporter: [['./rep.ts']] },
    pre: { 'rep.ts': `${H}export default class { ${methods} }` },
  });

R('Suite.allTests', 'onBegin(config, suite) { log("tests " + suite.allTests().length); }', has('tests 2'));
R(
  'Suite.entries',
  'onBegin(config, suite) { log("entries " + suite.suites[0].suites[0].entries().length); }',
  has('entries 2'),
);
R('Suite.project', 'onBegin(config, suite) { log("retries " + suite.suites[0].project().retries); }', has('retries 0'));
R('Suite.titlePath', 'onBegin(config, suite) { log(suite.suites[0].suites[0].titlePath()); }', has('a.spec.ts'));
R('TestCase.ok', 'onTestEnd(test) { log("ok " + test.ok()); }', has('ok true'));
R('TestCase.outcome', 'onTestEnd(test) { log("outcome " + test.outcome()); }', has('outcome expected'));
R('TestCase.titlePath', 'onTestEnd(test) { log(test.titlePath()); }', has('"a.spec.ts","one"'));
R('TestStep.titlePath', 'onStepEnd(test, result, step) { log(step.titlePath()); }', has('["s"]'));

const preprocess = (body) => `async preprocess({ suite, testRun }) { const [one, two] = suite.allTests(); ${body} }`;
const without =
  (text, ...wanted) =>
  (run) => {
    has(...wanted)(run);
    if (run.log.includes(text)) throw new Error(`${text} should not be in the log`);
  };
const outcome = 'onTestEnd(test, result) { log(test.title + " " + result.status + " " + test.outcome()); }';
const broken = T('log("ran one")', 'one') + T('throw 1', 'two');
for (const method of ['skip', 'fixme'])
  R(`TestRun.${method}`, preprocess(`testRun.${method}(two);`) + outcome, without('ran two', 'two skipped skipped'));
R('TestRun.exclude', preprocess('testRun.exclude(two);') + outcome, without('two', 'one passed'));
R('TestRun.fail', preprocess('testRun.fail(two);') + outcome, has('two failed expected'), broken);
R('TestRun.mode', preprocess('log("mode " + testRun.mode(two.parent));'), has('mode default'));
C('TestRun.skipSharding', T('log("one")', 'one') + T('log("two")', 'two'), has('one', 'two'), {
  cfg: { reporter: [['./rep.ts']], fullyParallel: true },
  args: ['--shard=1/2'],
  pre: { 'rep.ts': `export default class { ${preprocess('testRun.skipSharding();')} }` },
});

for (const [name, expression, want] of [
  ['matcherHint', `this.utils.matcherHint('toBeX', 'a', 'b')`, 'toBeX'],
  ['printDiffOrStringify', `this.utils.printDiffOrStringify('a', 'b', 'Wanted', 'Got', false)`, 'Wanted'],
  ['printExpected', 'this.utils.printExpected(5)', '5'],
  ['printReceived', 'this.utils.printReceived(5)', '5'],
  ['printWithType', `this.utils.printWithType('Wanted', 5, String)`, 'number'],
  ['diff', `this.utils.diff('line 1', 'line 2')`, 'line 2'],
  ['stringify', 'this.utils.stringify({ a: 1 })', '"a"'],
])
  C(
    'ExpectMatcherUtils.' + name,
    `const extended = expect.extend({ toBeX() { log('u:' + ${expression}); return { pass: true, message: () => '' }; } }); test('x', () => extended(1).toBeX());`,
    has('u:', want),
  );
