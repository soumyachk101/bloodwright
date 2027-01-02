import { C, ok } from '../lib/project.mjs';

for (const [f, e] of [
  ['page', 'page.url()'],
  ['context', 'context.pages().length'],
  ['browser', 'browser.version()'],
  ['browserName', 'browserName'],
  ['request', 'typeof request.get'],
  ['playwright', 'typeof playwright.chromium.launch'],
])
  C('Fixture.' + f, `test('x', async ({ ${f} }) => { log('v' + ${e}); });`, ok('v'));
for (const [fixture, expression] of [
  ['context', 'typeof context.newPage'],
  ['browser', 'typeof browser.newContext'],
])
  C(
    `Fixture.${fixture}#exists`,
    `test('x', async ({ ${fixture} }) => { log('v' + ${expression}); });`,
    ok('vfunction'),
  );
