import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeTests, test as runnerTest } from 'bloodwright-core/runner';
import { parity } from './fixtures/parity.js';

test('mergeTests rejects fixtures and non-TestType functions', () => {
  for (const value of [{ answer: 42 }, () => {}, null]) {
    assert.throws(() => mergeTests(runnerTest, value), /mergeTests\(\) accepts "test" functions as parameters/);
  }
  assert.throws(() => runnerTest.extend(runnerTest), /Did you mean to call mergeTests\(\)/);
});

parity('mergeTests preserves order, shared ancestors, nested merges, and suite hooks', {
  'left.ts': `
    import { parent } from './parent';
    export const left = parent.extend({
      value: async ({ value }, use) => { await use(value + 'L'); },
      leftValue: async ({ rightValue }, use) => { await use(rightValue + '!'); },
    });
  `,
  'right.ts': `
    import { parent } from './parent';
    export const right = parent.extend({
      value: async ({ value }, use) => { await use(value + 'R'); },
      rightValue: 'right',
    });
  `,
  'parent.ts': `
    const fixtures = {
      value: [async ({}, use) => { await use('P'); }, { scope: 'worker' }],
      option: ['default', { option: true }],
    };
    export const parent = test.extend(fixtures);
    export const duplicate = test.extend(fixtures);
  `,
  'a.spec.ts': `
    import { mergeTests } from '@playwright/test';
    import { left } from './left';
    import { right } from './right';
    import { duplicate } from './parent';
    const combined = mergeTests(mergeTests(left, test), right, duplicate, left).extend({
      value: async ({ value }, use) => { await use(value + 'X'); },
    });
    combined.describe('merged suite', () => {
      combined.use({ option: 'set' });
      left.beforeAll(({ value }) => log('beforeAll', value));
      combined.beforeEach(({ option, leftValue }) => log('beforeEach', option, leftValue));
      combined('merged test', ({ value, rightValue }) => log('body', value, rightValue));
      right.afterEach(({ leftValue }) => log('afterEach', leftValue));
      combined.afterAll(({ value }) => log('afterAll', value));
    });
  `,
}, { log: ['beforeAll PLRX', 'beforeEach set right!', 'body PLRX right', 'afterEach right!', 'afterAll PLRX'] });

parity('mergeTests with zero and one source works via CommonJS', {
  'a.spec.cjs': `
    const { mergeTests, test } = require('@playwright/test');
    const assert = require('node:assert/strict');
    const source = test.extend({ answer: 42 });
    const empty = mergeTests();
    assert.notEqual(empty, test);
    assert.equal(empty, mergeTests());
    empty('empty', ({}) => assert.ok(true));
    mergeTests(source)('single', ({ answer }) =>
      require('node:fs').appendFileSync(process.env.LOG, answer + '\\n'));
  `,
}, { log: ['42'] });

parity('mergeTests does not share workers for different inherited worker fixtures', `
  import { mergeTests } from '@playwright/test';
  const left = test.extend({ value: ['L', { scope: 'worker', option: true }] });
  const right = test.extend({ value: ['R', { scope: 'worker', option: true }] });
  const override = test.extend({
    value: [async ({ value }, use) => { await use(value + 'X'); }, { scope: 'worker' }],
  });
  mergeTests(left, override)('left', ({ value }, info) => log(value, info.workerIndex));
  mergeTests(right, override)('right', ({ value }, info) => log(value, info.workerIndex));
`, { log: ['LX 0', 'RX 1'] });
