import { parity } from './fixtures/parity.js';

const named = name => `test('t', ({}, info) => log(info.project.name, '${name}'));`;
const fails = `test('t', ({}, info) => { log(info.project.name); throw new Error('fails'); });`;
const graph = `{ projects: [
  { name: 'app', testMatch: /app/, dependencies: ['setup'] }, { name: 'setup', testMatch: /setup/, teardown: 'cleanup' },
  { name: 'cleanup', testMatch: /cleanup/ }, { name: 'after', testMatch: /after/, dependencies: ['app'] } ] }`;
const files = { 'app.spec.ts': named('app'), 'setup.spec.ts': named('setup'), 'cleanup.spec.ts': named('cleanup'), 'after.spec.ts': named('after') };

parity('dependencies run first and a teardown runs last', files, { config: graph, log: ['setup setup', 'app app', 'after after', 'cleanup cleanup'] });
parity('a selected project brings its dependencies and teardown', files, { config: graph, args: ['--project', 'app'],
  log: ['setup setup', 'app app', 'cleanup cleanup'] });
parity('a file filter does not filter dependencies', files, { config: graph, args: ['app.spec'], log: ['setup setup', 'app app', 'cleanup cleanup'] });
parity('--no-deps leaves dependencies and teardowns out', files, { config: graph, args: ['--project=app', '--no-deps'], log: ['app app'] });
parity('a failed dependency stops the projects after it, but not its teardown', { ...files, 'setup.spec.ts': fails }, { config: graph, code: 1,
  log: ['setup', 'cleanup cleanup'] });
parity('environment variables of a setup reach dependent projects', {
  'setup.spec.ts': `test('t', () => { process.env.TOKEN = 'secret'; log('setup'); });`, 'app.spec.ts': `test('t', () => log(process.env.TOKEN ?? 'none'));`,
}, { config: `{ workers: 2, projects: [{ name: 'setup', testMatch: /setup/ }, { name: 'app', testMatch: /app/, dependencies: ['setup'] }] }`, log: ['setup', 'secret'] });

parity('global setup and teardown run around the tests', {
  'setup.ts': `export default async (config: any) => { log('setup', config.projects.length); process.env.FROM_SETUP = 'yes'; return () => log('returned'); };`,
  'teardown.ts': `export default () => log('teardown');`,
  'a.spec.ts': `test('a', () => log(process.env.FROM_SETUP));`,
}, { config: `{ workers: 2, globalSetup: './setup.ts', globalTeardown: './teardown.ts' }`, log: ['setup 1', 'yes', 'returned', 'teardown'] });
parity('a global setup that fails runs no test but still tears down', {
  'setup.ts': `export default () => { log('setup'); throw new Error('no'); };`, 'teardown.ts': `export default () => log('teardown');`,
  'a.spec.ts': `test('a', () => log('ran'));`,
}, { code: 1, config: `{ globalSetup: './setup.ts', globalTeardown: './teardown.ts' }`, log: ['setup', 'teardown'] });

const three = ['a', 'b', 'c'].map(name => `test('${name}', ({}, info) => { log('${name}', info.retry, info.workerIndex); if (info.retry < 1) throw new Error('first ${name}'); });`).join('\n');
parity('a failure restarts the worker and retries at once', three, { config: '{ retries: 1 }', log: ['a 0 0', 'a 1 1', 'b 0 1', 'b 1 2', 'c 0 2', 'c 1 3'] });
parity('deferred retries run after the other tests', three, { config: `{ retries: 1, retryStrategy: 'deferred' }` });
parity('failOnFlakyTests fails a flaky run', three, { code: 1, config: '{ retries: 1, failOnFlakyTests: true }' });
parity('a retry condition reads the error', `
  test('network', ({}, info) => { log('network', info.retry); if (!info.retry) throw new Error('ECONNRESET'); });
  test('other', ({}, info) => { log('other', info.retry); throw new Error('wrong'); });
`, { code: 1, config: '{ retries: [{ count: 2, condition: /ECONNRESET/ }] }', log: ['network 0', 'network 1', 'other 0'] });
parity('maxFailures stops the run', `
  for (const name of ['a', 'b', 'c', 'd']) test(name, () => { log(name); throw new Error(name); });
`, { code: 1, config: '{ maxFailures: 2 }', log: ['a', 'b'] });
parity('repeatEach repeats each file', `
  test('a', ({}, info) => log('a', info.repeatEachIndex));
  test('b', ({}, info) => log('b', info.repeatEachIndex));
`, { config: '{ repeatEach: 2 }', log: ['a 0', 'b 0', 'a 1', 'b 1'] });
parity('a worker hook failure is retried and does not run the rest', `
  test.beforeAll(({}, info) => { log('beforeAll', info.workerIndex); throw new Error('hook'); });
  test.afterAll(() => log('afterAll'));
  test('a', () => log('a')); test('b', () => log('b'));
`, { code: 1, config: '{ retries: 1 }' });
const list = `for (const name of ['a', 'b', 'c', 'd', 'e']) test(name, () => log(name));`;
for (const current of [1, 2, 3]) parity('shard ' + current + ' of 3', { 'a.spec.ts': list, 'b.spec.ts': list }, { args: ['--shard', current + '/3'], config: '{ fullyParallel: true }' });
parity('an unmatched file is an error', list, { code: 1, args: ['missing.spec'] , mayBeEmpty: true });
parity('file:line picks a test', `
  test('first', () => log('first'));
  test('second', () => log('second'));
`, { args: ['a.spec.ts:8'], log: ['second'] });
parity('grep, inverted grep and tags combine', `
  test('one @smoke', () => log('one'));
  test('two', { tag: '@smoke' }, () => log('two'));
  test('three', () => log('three'));
`, { args: ['-g', '@smoke', '-G', 'two'], config: `{ tag: '@all' }`, log: ['one'] });
parity('a globalTimeout ends the run', `
  test('a', async () => { log('a'); await new Promise(resolve => setTimeout(resolve, 20_000)); });
  test('b', () => log('b'));
`, { code: 1, config: '{ globalTimeout: 1500 }', log: ['a'] });
parity('preserveOutput keeps only the output of failed tests', `
  import { existsSync, writeFileSync } from 'node:fs';
  let first = '';
  test('a', ({}, info) => { first = info.outputPath('a.txt'); writeFileSync(first, ''); });
  test('b', () => log(existsSync(first)));
`, { config: `{ preserveOutput: 'failures-only' }`, log: ['false'] });
parity('a config with functions and classes reaches the workers', `
  test('a', ({}, info) => log(typeof (info.project.metadata as any).read, info.config.metadata.build, info.config.metadata.actualWorkers));
`, { config: `{ workers: 2, metadata: { build: 7 }, projects: [{ metadata: { read: () => 1 } }] }`, log: ['function 7 1'] });

// The config makes the folder a git repository with one commit and an uncommitted change.
const repository = settings => `(() => {
  const { execSync } = process.getBuiltinModule('child_process'), { existsSync, appendFileSync } = process.getBuiltinModule('fs');
  if (!existsSync('.git')) {
    execSync('git init -q && git add a.spec.ts && git commit -qm first', {
      env: { ...process.env, GIT_AUTHOR_NAME: 'Ann', GIT_AUTHOR_EMAIL: 'a@b.c', GIT_COMMITTER_NAME: 'Ann', GIT_COMMITTER_EMAIL: 'a@b.c' } });
    appendFileSync('a.spec.ts', '// changed');
  }
  return ${settings};
})()`;
const metadata = `test('a', ({}, { config }) => {
  const { ci, gitCommit, gitDiff } = config.metadata as any;
  log(ci?.buildHref ?? 'none', gitCommit?.subject ?? 'none', gitCommit?.author.name ?? 'none', gitDiff?.includes('// changed') ?? 'none');
});`;
const noCI = { GITHUB_ACTIONS: '', GITLAB_CI: '', JENKINS_URL: '' };
parity('captureGitInfo is off by default', metadata, { env: noCI, config: repository('{}'), log: ['none none none none'] });
parity('captureGitInfo adds the commit and the diff', metadata, { env: noCI,
  config: repository('{ captureGitInfo: { commit: true, diff: true } }'), log: ['none first Ann true'] });
parity('CI adds its links and the commit', metadata, { env: { ...noCI, GITLAB_CI: '1', CI_JOB_URL: 'https://ci.test/1' },
  config: repository('{}'), log: ['https://ci.test/1 first Ann none'] });
