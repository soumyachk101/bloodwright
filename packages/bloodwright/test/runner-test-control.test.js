import { parity } from './fixtures/parity.js';

parity('fixme, fail, slow and abort decide what runs and what passes', `
  test.fixme('never', () => log('no'));
  test.skip('details', { tag: '@x' }, () => log('no'));
  test('fixme inside', () => { test.fixme(true, 'why'); log('no'); });
  test('skip without arguments', () => { test.skip(); log('no'); });
  test('false conditions', () => { test.skip(false); test.fixme(false, 'x'); test.fail(false); test.slow(false); log(test.info().timeout); });
  test('fail inside', () => { test.fail(); log('failing'); throw new Error('expected'); });
  test.fail('fail declared', () => { throw new Error('expected'); });
  test('slow once', () => { test.slow(); test.slow(); log(test.info().timeout); });
  test.describe('slow group', () => {
    test.slow();
    test('slow declared', () => log(test.info().timeout, test.info().annotations.map(({ type }) => type)));
  });
  test.describe('failing group', () => {
    test.fail(({ browserName }) => browserName === 'chromium', 'known');
    test('one', () => { log(test.info().annotations.map(({ type, description }) => [type, description])); throw 1; });
    test('two', ({}, info) => { log(info.expectedStatus); throw 1; });
  });
  test.describe.fixme('fixme group', () => { test('x', () => log('no')); });
  test('info', () => { test.info().annotations.push({ type: 'issue', description: '1' }); log(test.info().annotations); test.expect(1).toBe(1); });
`, { log: ['30000', 'failing', '90000', '90000 ["slow"]', '[["fail","known"]]', 'failed', '[{"type":"issue","description":"1"}]'] });

parity('a test that should fail but passes is a failure', `test('a', () => { test.fail(); log('ran'); });`, { code: 1, log: ['ran'] });
parity('abort fails the test', `
  test.afterEach(({}, info) => log(info.status, info.error?.message, info.annotations.map(({ type, description }) => [type, description])));
  test('a', () => { test.abort('stop'); log('no'); });
`, { code: 1, log: ['failed Error: Test aborted: stop [["abort","stop"]]'] });
parity('a timeout is not an expected failure', `
  test.afterEach(({}, info) => log(info.status, info.expectedStatus));
  test('a', async () => { test.fail(); test.setTimeout(200); await new Promise(() => {}); });
`, { code: 1, log: ['timedOut failed'] });

parity('details set tags, annotations and locks, and grep reads the tags', `
  const details = { tag: ['@a', '@b'], annotation: { type: 'issue', description: 'd' }, lock: 'db' };
  test.describe('group @title', { tag: '@group', annotation: [{ type: 'g' }], lock: ['x', 'db'] }, () => {
    test('one', details, ({}, info) => log(info.tags, info.annotations.map(({ type, description }) => [type, description]), info.locks));
  });
  test('two @group', ({}, info) => log(info.tags, info.titlePath, info.locks));
  test('three', () => log('no'));
  test.describe(() => { test('anonymous', { tag: '@group' }, ({}, info) => log(info.titlePath)); });
`, { args: ['--grep', '@group'], log: [
  '["@title","@group","@a","@b"] [["g",null],["issue","d"]] ["db","x"]',
  '["@group"] ["a.spec.ts","two @group"] []', '["a.spec.ts","anonymous"]',
] });

parity('only follows the innermost declaration', `
  test.describe.only('outer', () => {
    test('a', () => log('no'));
    test.only('b', () => log('b'));
    test.describe('inner', () => { test.fail.only('c', () => { log('c'); throw 1; }); });
  });
  test.describe.serial.only('serial', () => { test('d', ({}, info) => log('d', info.annotations.map(({ type }) => type))); });
  test.describe.parallel.only('parallel', () => { test('e', () => log('e')); });
  test('f', () => log('no'));
`, { log: ['b', 'c', 'd ["serial"]', 'e'] });

parity('hooks see the outcome, and conditional annotations run with them', `
  let evaluated = 0;
  test.beforeEach(() => log('outer before'));
  test.afterEach(({}, info) => log('outer after', info.title, info.status, info.expectedStatus, info.errors.length));
  test.describe('once', () => {
    test.slow(({ browserName }) => { log('evaluated', ++evaluated); return !!browserName; });
    test('a', ({}, info) => log(info.timeout));
    test('b', ({}, info) => log(info.timeout));
  });
  test.describe('each', () => {
    test.skip(({ baseURL }) => { log('each'); return !baseURL; }, 'no url');
    test.beforeEach(() => log('no'));
    test('c', () => log('no'));
  });
  test.describe('skipped in beforeAll', () => {
    test.beforeAll(() => { log('all'); test.skip(true, 'x'); });
    test('d', () => log('no'));
    test('e', () => log('no'));
  });
  test.describe('broken', () => {
    test.beforeEach(() => { throw new TypeError('first'); });
    test.beforeEach(() => log('second before'));
    test.afterEach(({}, info) => { log(info.errors.map(({ message }) => message)); throw new Error('after'); });
    test('f', () => log('no'));
  });
`, { code: 1, log: [
  'evaluated 1', 'outer before', '30000', 'outer after a passed passed 0', 'outer before', '90000', 'outer after b passed passed 0',
  'outer before', 'each', 'outer after c skipped skipped 0', 'all',
  'outer before', 'second before', '["TypeError: first"]', 'outer after f failed passed 2',
] });

parity('testInfo describes the test, its project and its paths', {
  'e2e/nested/a.spec.ts': `
    enum Kind { A = 'a' }
    const report = (info: any) => {
      log(info.title, info.titlePath, info.file, info.line, info.column, info.testId, Kind.A);
      log(info.outputDir, info.snapshotDir, info.snapshotSuffix, info.repeatEachIndex, info.workerIndex, info.parallelIndex);
      log(info.outputPath('x', 'y.txt'), info.snapshotPath('a b.png'), info.snapshotPath(), info.snapshotPath('d', 'e.txt'),
        info.snapshotPath('a.yml', { kind: 'aria' }), info.snapshotPath('s.png', { kind: 'screenshot' }));
      try { info.outputPath('../out'); } catch (error: any) { log(error.message.split('\\n')[0]); }
      const { grep, grepInvert, outputDir, repeatEach, retries, metadata, name, testDir, snapshotDir, testIgnore, testMatch, timeout, dependencies } = info.project;
      log({ grep: String(grep), grepInvert, outputDir, repeatEach, retries, metadata, name, testDir, snapshotDir, testIgnore, testMatch: String(testMatch), timeout, dependencies });
      const { configFile, rootDir, forbidOnly, fullyParallel, maxFailures, version, workers, projects } = info.config;
      log({ configFile, rootDir, forbidOnly, fullyParallel, maxFailures, version, workers, projects: projects.map((project: any) => project.name) });
      log(typeof info.fn, info.duration, info.status, info.expectedStatus, info.errors, info.attachments, info.retry, info.timeout);
      expect(info.project.use.pattern).toBe(undefined);
    };
    test.describe('group', () => {
      test('a title / with a very long name that does not fit into the sixty characters of a folder', ({}, info) => report(info));
        test.only('short', ({}, info) => report(info));
    });
  `,
}, {
  config: `{ testDir: './e2e', metadata: { a: 1 }, projects: [{ name: 'my project', grep: /short|title/, retries: 2, timeout: 9000 }, { name: 'other', testMatch: /none/ }] }`,
});

parity('steps nest, skip, time out and attach', `
  test('a', async ({}, info) => {
    log(await test.step('outer', step => test.step('inner', async inner => {
      log(step.titlePath, inner.titlePath, inner.annotations);
      await inner.attach('from step', { body: 'x' });
      return 5;
    })));
    log(await test.step('skipped', async step => { step.skip(false); step.skip(true, 'why'); log('no'); }));
    log(await test.step.skip('never', async () => log('no')));
    try { await test.step('slow', () => new Promise(() => {}), { timeout: 100 }); }
    catch (error: any) { log(error.name, error.message, error.constructor.name); }
    try { await test.step('boxed', () => { throw new TypeError('inside'); }, { box: true }); }
    catch (error: any) { log(error.message, error.stack.includes('a.spec.ts:17:')); }
    log(info.attachments);
  });
`, {});

parity('testInfo.attach copies files and records bodies', { 'note.PNG': 'hello', 'a.spec.ts': `
  import { readFileSync } from 'node:fs';
  test('a', async ({}, info) => {
    await info.attach('text', { body: 'hi' });
    await info.attach('bytes', { body: Buffer.from('hi') });
    await info.attach('typed', { body: '{}', contentType: 'application/json' });
    await info.attach('a file!', { path: 'note.PNG' });
    await info.attach('nothing');
    log(info.attachments);
    log(readFileSync(info.attachments[3].path!, 'utf8'));
    await info.attach('both', { body: 'a', path: 'note.PNG' }).catch(error => log(error.message));
  });
` }, {});

parity('worker fixtures get workerInfo, and fixtures have their own timeout', `
  const t = test.extend<any, any>({
    w: [async ({}, use, info) => { log(Object.keys(info).sort(), info.project.name, typeof info.config.rootDir, info.workerIndex); await use(1); log('w down'); }, { scope: 'worker' }],
    slow: [async ({}, use) => { await new Promise(done => setTimeout(done, 400)); await use('slow'); await new Promise(done => setTimeout(done, 400)); log('slow down'); }, { timeout: 2000, title: 'my slow', box: true }],
    stuck: [async ({}, use) => { await new Promise(() => {}); await use(1); }, { timeout: 100, title: 'my stuck' }],
  });
  t.afterEach(({}, info) => log(info.title, info.status, info.error?.message));
  t('a', ({ w, slow }, info) => { info.setTimeout(300); log(w, slow); });
  t('b', ({ stuck }) => log('no', stuck));
`, { code: 1, args: ['--timeout', '350'] });

parity('built-in fixtures and options can be overridden and injected', `
  const t = test.extend<any>({
    baseURL: 'http://override.test',
    viewport: async ({ viewport }, use) => use({ width: 400, height: viewport.height }),
    storageState: async ({}, use) => use({ cookies: [], origins: [{ origin: 'http://storage.test', localStorage: [{ name: 'k', value: 'v' }] }] }),
  });
  t('a', async ({ page, baseURL, viewport, context, browser, playwright, colorScheme, headless }) => {
    log(baseURL, viewport, colorScheme, headless, context.pages().length, context.pages()[0] === page, /^\\d+(\\.\\d+){3}$/.test(browser.version()));
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<p>' }));
    await page.goto('http://storage.test/');
    log(await page.evaluate(() => [innerWidth, innerHeight, localStorage.getItem('k')]));
    log(playwright.chromium.name(), typeof playwright.chromium.launch, playwright.devices['Pixel 5'].isMobile, typeof playwright.request.newContext);
    playwright.selectors.setTestIdAttribute('data-other');
    await page.setContent('<p data-other="x">other</p>');
    log(await page.getByTestId('x').textContent());
  });
  test.extend<any>({ testIdAttribute: 'data-qa' })('test id', async ({ page, testIdAttribute }) => {
    await page.setContent('<p data-qa="x">qa</p>');
    log(testIdAttribute, await page.getByTestId('x').textContent());
  });
  test.extend<any>({ contextOptions: { reducedMotion: 'reduce' } })('context options', async ({ page, contextOptions }) => {
    log(contextOptions, await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches));
  });
  test('option defaults', async ({ actionTimeout, navigationTimeout, acceptDownloads, bypassCSP, serviceWorkers, contextOptions }) => {
    log(actionTimeout, navigationTimeout, acceptDownloads, bypassCSP, serviceWorkers, contextOptions);
  });
  test('default test id', async ({ page, testIdAttribute }) => {
    await page.setContent('<p data-testid="x">default</p>');
    log(testIdAttribute, await page.getByTestId('x').textContent());
  });
  test('launch', async ({ playwright }) => {
    const browser = await playwright.chromium.launch({ executablePath: process.env.BLOODWRIGHT_TEST_EXECUTABLE });
    const page = await browser.newPage();
    log(await page.evaluate(() => 1 + 1), browser.version().split('.').length);
    await browser.close();
  });
`, {});

for (const workers of ['1', '2']) parity('a serial suite skips after a failure and retries as a whole with ' + workers + ' worker', `
  test.describe.serial('serial', () => {
    test.beforeAll(() => log('beforeAll'));
    test.afterAll(() => log('afterAll'));
    test('a', ({}, info) => log('a', info.retry));
    test.describe('nested', () => {
      test.beforeAll(() => log('nested beforeAll'));
      test.afterAll(() => log('nested afterAll'));
      test('b', ({}, info) => { log('b', info.retry); if (!info.retry) throw new Error('first'); });
    });
    test('c', ({}, info) => { log('c', info.retry); });
  });
`, { config: '{ retries: 1 }', args: ['--workers', workers] });

parity('a serial suite without retries skips only its own tests', `
  test.describe('configured', () => {
    test.describe.configure({ mode: 'serial' });
    test.afterAll(() => log('afterAll'));
    test('a', () => { log('a'); throw new Error('always'); });
    test('b', () => log('no'));
  });
  test('c', () => log('c'));
`, { code: 1, log: ['a', 'afterAll', 'c'] });

parity('a soft assertion fails the test at once without stopping it', `
  test.afterEach(({}, info) => log(info.status, info.errors.length));
  test('a', ({}, info) => { expect.soft(1).toBe(2); log(info.status, info.errors.length); });
  test('b', ({}, info) => { test.fail(); expect.soft(1).toBe(2); log(info.status, info.expectedStatus); });
`, { code: 1, log: ['failed 1', 'failed 1', 'failed failed', 'failed 1'] });
