import { parity } from './fixtures/parity.js';

const reporter = methods => `export default class { ${methods} }`;
const config = `{ reporter: './reporter.ts' }`;
const steps = `
  print(steps: any[], depth = 1) {
    for (const { category, title, error, attachments, location, steps: inner } of steps) {
      log('-'.repeat(depth), category, title, Boolean(error), attachments.length, location?.line ?? 0);
      this.print(inner, depth + 1);
    }
  }
  onTestEnd(test: any, result: any) { log(test.title, result.status); this.print(result.steps); }`;

parity('a reporter hears about the run in order', {
  'reporter.ts': reporter(`
    constructor(options: any) { log('options', options.key); }
    printsToStdio() { return false; }
    onBegin(config: any, suite: any) { log('begin', suite.allTests().length); }
    onTestBegin(test: any, result: any) { log('test', test.title, result.retry, result.workerIndex); }
    onStepBegin(test: any, result: any, step: any) { if (step.category === 'test.step') log('step', step.titlePath()); }
    onStepEnd(test: any, result: any, step: any) { if (step.category === 'test.step') log('step end', step.title, step.duration >= 0); }
    onStdOut(chunk: any, test: any, result: any) { log('out', String(chunk), test?.title, result?.stdout.length); }
    onStdErr(chunk: any, test: any) { log('err', String(chunk), test?.title); }
    onTestEnd(test: any, result: any) { log('test end', test.title, result.status, test.outcome(), test.ok()); }
    onEnd(result: any) { log('end', result.status, result.duration > 0); }
    onExit() { log('exit'); }`),
  'a.spec.ts': `
    test('prints', async () => {
      console.log('hello');
      console.error('oops');
      await test.step('outer', () => test.step('inner', () => {}));
    });
    test('flaky', ({}, info) => { if (!info.retry) throw new Error('first'); });`,
}, { config: `{ retries: 1, reporter: [['./reporter.ts', { key: 'value' }]] }` });

parity('steps hold hooks, fixtures, nested steps and attachments', {
  'reporter.ts': reporter(steps),
  'a.spec.ts': `
    const extended = test.extend<{ plain: number, titled: number, hidden: number }, { shared: number }>({
      plain: async ({}, use) => { await test.step('in fixture', () => {}); await use(1); },
      titled: [async ({}, use) => use(1), { title: 'my title' }],
      hidden: [async ({}, use) => use(1), { box: true }],
      shared: [async ({}, use) => use(1), { scope: 'worker' }],
    });
    extended.beforeAll(() => {});
    extended.beforeEach('named', () => {});
    extended.afterEach(() => {});
    extended.afterAll(() => {});
    extended('passes', async ({ plain, titled, hidden, shared, page }, info) => {
      await test.step('outer', () => test.step('inner', step => step.attach('a', { body: 'a' })));
      await info.attach('b', { body: 'b' });
    });
    extended('fails', async ({ request }) => { await test.step('bad', () => { throw new Error('no'); }); });`,
}, { config, code: 1 });

parity('onEnd can change the status', {
  'reporter.ts': reporter(`async onEnd() { log('end'); return { status: 'failed' }; }`), 'a.spec.ts': `test('a', () => log('a'));`,
}, { config, code: 1, log: ['a', 'end'] });

parity('an error in a reporter fails the run', {
  'reporter.ts': reporter(`onTestEnd() { throw new Error('broken'); } onError(error: any) { log(error.message); } onEnd({ status }: any) { log(status); }`),
  'a.spec.ts': `test('a', () => log('a'));`,
}, { config, code: 1 });

parity('errors outside of tests reach onError after onBegin', {
  'reporter.ts': reporter(`onBegin() { log('begin'); } onError(error: any) { log(error.message); } onEnd({ status }: any) { log(status); }`),
  'a.spec.ts': `test('a', () => {}); throw new Error('at load');`,
}, { config, code: 1, log: ['begin', 'Error: at load', 'failed'] });

parity('preprocess can change the run', {
  'reporter.ts': reporter(`
    preprocess({ testRun, suite }: any) {
      const [skipped, fixed, excluded, failing] = suite.allTests();
      testRun.skip(skipped, 'why');
      testRun.fixme(fixed);
      testRun.exclude(excluded);
      testRun.fail(failing);
    }
    onTestEnd(test: any, result: any) { log(test.title, result.status, test.outcome(), test.annotations.map(({ type, description }: any) => [type, description])); }`),
  'a.spec.ts': `for (const name of ['skip', 'fixme', 'exclude']) test(name, () => log('ran', name)); test('fail', () => { throw new Error('expected'); });`,
}, { config });

parity('PW_TEST_REPORTER adds a reporter', {
  'reporter.ts': reporter(`onEnd() { log('end'); }`), 'a.spec.ts': `test('a', () => log('a'));`,
}, { env: { PW_TEST_REPORTER: './reporter.ts' }, log: ['a', 'end'] });
