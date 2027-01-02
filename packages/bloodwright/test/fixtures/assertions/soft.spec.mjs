import { expect, test } from '@playwright/test';
import { record } from './record.mjs';

test('soft passes', async () => {
  expect.soft(1).toBe(1);
  expect.soft(1).not.toBe(2);
  await expect.soft(Promise.resolve(1)).resolves.toBe(1);
});

test('soft failures let the test continue and then fail it', async () => {
  record('returns', expect.soft(1, 'first').toBe(2) === undefined);
  await expect.soft(Promise.resolve(1)).resolves.toBe(3);
  await expect.soft.poll(() => 1, { timeout: 50 }).toBe(4);
  expect.configure({ soft: true })(1).toBe(5);
  expect.configure({ soft: true }).configure({ soft: false })(1).toBe(1);
  expect.soft.extend({ toBeTen: actual => ({ pass: actual === 10, message: () => 'expected ten' }) })(1).toBeTen();
  record('reached the end', true);
});

test('soft failures are reported with a later hard failure', () => {
  expect.soft(1).toBe(2);
  expect(1).toBe(3);
  record('after a hard failure', true);
});

test('a hard failure inside poll stays hard', async () => {
  let calls = 0;
  await expect.poll(() => { calls++; return calls; }, { intervals: [5] }).toBe(3);
  record('poll calls', calls);
});

test.describe('hooks', () => {
  test.beforeEach(() => { expect.soft('before').toBe('hook'); });
  test.afterEach(() => { record('afterEach ran', true); });
  test('soft failure in beforeEach still runs the test', () => { record('body ran', true); });
});

test.describe('after hooks', () => {
  test.afterEach(() => { expect.soft('after').toBe('hook'); });
  test('soft failure in afterEach fails the test', () => {});
});
