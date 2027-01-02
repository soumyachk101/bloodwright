import assert from 'node:assert/strict';
import { expect, mergeExpects, test } from '@playwright/test';
import { failure, record } from './record.mjs';

class Point { constructor(x) { this.x = x; } }
class CustomError extends Error {}
const boom = message => () => { throw new CustomError(message); };
const any = { [Symbol.iterator]: function* () { yield 1; yield 2; } };

// Each row: matcher, a value it accepts, a value it rejects, arguments.
const rows = [
  ['toBe', 1, 2, 1],
  ['toBe', NaN, 0, NaN],
  ['toBe', 'a', { a: 1 }, 'a'],
  ['toBeCloseTo', 0.3, 0.4, 0.3001],
  ['toBeCloseTo', 1.005, 1.5, 1, 1],
  ['toBeDefined', 0, undefined],
  ['toBeFalsy', '', 'x'],
  ['toBeGreaterThan', 2n, 1, 1],
  ['toBeGreaterThanOrEqual', 1, 0, 1n],
  ['toBeInstanceOf', new Point(1), { x: 1 }, Point],
  ['toBeLessThan', 0, 1, 1],
  ['toBeLessThanOrEqual', 1, 2, 1],
  ['toBeNaN', NaN, 1],
  ['toBeNull', null, undefined],
  ['toBeTruthy', [], 0],
  ['toBeUndefined', undefined, null],
  ['toContain', new Set([1]), new Set([2]), 1],
  ['toContain', 'abc', 'xyz', 'b'],
  ['toContain', [1, 2], [3], 2],
  ['toContain', any, [], 2],
  ['toContainEqual', [{ a: 1 }], [{ a: 2 }], { a: 1 }],
  ['toContainEqual', new Set([{ a: 1 }]), new Set(), { a: 1 }],
  ['toEqual', { a: 1, b: undefined }, { a: 2 }, { a: 1 }],
  ['toEqual', new Point(1), new Point(2), { x: 1 }],
  ['toEqual', [, 1], [1], [undefined, 1]],
  ['toEqual', new Map([['a', { b: 1 }]]), new Map([['a', { b: 2 }]]), new Map([['a', { b: 1 }]])],
  ['toEqual', new Set([{ a: 1 }]), new Set([{ a: 2 }]), new Set([{ a: 1 }])],
  ['toEqual', new Date(0), new Date(1), new Date(0)],
  ['toEqual', /a/g, /a/i, /a/g],
  ['toEqual', new Error('a'), new Error('b'), new Error('a')],
  ['toEqual', new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([1])],
  ['toEqual', -0, 0, -0],
  ['toEqual', 'one\ntwo\nthree', 'one\n2\nthree', 'one\ntwo\nthree'],
  ['toHaveLength', 'ab', [1], 2],
  ['toHaveProperty', { a: { b: [1] } }, { a: {} }, 'a.b[0]', 1],
  ['toHaveProperty', { 'a.b': 1 }, { a: 1 }, ['a.b']],
  ['toMatch', 'abc', 'xyz', /b/],
  ['toMatch', 'abc', 'xyz', 'b'],
  ['toMatchObject', { a: 1, b: { c: 2, d: 3 } }, { a: 1, b: { c: 3 } }, { b: { c: 2 } }],
  ['toMatchObject', [{ a: 1, b: 2 }], [{ a: 2 }], [{ a: 1 }]],
  ['toStrictEqual', { a: 1 }, { a: 1, b: undefined }, { a: 1 }],
  ['toStrictEqual', new Point(1), { x: 1 }, new Point(1)],
  ['toStrictEqual', [undefined], [,], [undefined]],
];

test('value matchers pass, fail and negate', () => {
  for (const [index, [name, good, bad, ...args]] of rows.entries()) {
    const id = index + ' ' + name;
    expect(good)[name](...args);
    expect(bad).not[name](...args);
    failure(id, () => expect(bad)[name](...args));
    failure(id + ' not', () => expect(good).not[name](...args));
  }
});

test('value matchers reject wrong arguments', () => {
  failure('number received', () => expect('1').toBeGreaterThan(0));
  failure('number expected', () => expect(1).toBeLessThan('2'));
  failure('no argument', () => expect(1).toBeTruthy(1));
  failure('length', () => expect(1).toHaveLength(1));
  failure('length expected', () => expect('a').toHaveLength(-1));
  failure('contain null', () => expect(null).toContain(1));
  failure('contain number in string', () => expect('1').toContain(1));
  failure('match number', () => expect(1).toMatch(/1/));
  failure('match object primitive', () => expect(1).toMatchObject({}));
  failure('property of null', () => expect(null).toHaveProperty('a'));
  failure('empty property path', () => expect({}).toHaveProperty([]));
  failure('instance of value', () => expect({}).toBeInstanceOf(1));
  failure('throw value', () => expect(1).toThrow());
  failure('strict arrays', () => expect([1, undefined]).not.toEqual([1]));
  failure('equal arrays', () => expect([1, undefined]).toEqual([1]));
});

test('toThrow and toThrowError', () => {
  for (const name of ['toThrow', 'toThrowError']) {
    const fail = boom('bad thing');
    for (const [label, good, bad] of [
      ['none', [], undefined], ['text', ['bad'], ['good']], ['pattern', [/bad/], [/good/]],
      ['class', [CustomError], [TypeError]], ['error', [new Error('bad thing')], [new Error('bad')]],
      ['object', [expect.objectContaining({ message: 'bad thing' })], [expect.objectContaining({ message: 'x' })]],
    ]) {
      expect(fail)[name](...good);
      if (bad) {
        expect(fail).not[name](...bad);
        failure(name + ' ' + label, () => expect(fail)[name](...bad), { frames: true });
      }
      failure(name + ' not ' + label, () => expect(fail).not[name](...good), { frames: true });
      failure(name + ' nothing ' + label, () => expect(() => {})[name](...good));
    }
    expect(() => { throw 'text'; })[name]('text');
    failure(name + ' thrown value', () => expect(() => { throw 'text'; })[name]('other'));
  }
});

test('asymmetric matchers', () => {
  const cases = {
    any: [1, 'x', Number], anything: [1, null], arrayContaining: [[1, 2], [3], [1]], arrayOf: [[1, 2], ['a'], expect.any(Number)],
    closeTo: [0.3, 1, 0.3001, 2], objectContaining: [{ a: 1, b: 2 }, { b: 2 }, { a: 1 }], stringContaining: ['abc', 'x', 'b'],
    stringMatching: ['abc', 'x', /b/],
  };
  for (const [name, [good, bad, ...args]] of Object.entries(cases)) {
    expect({ value: good }).toEqual({ value: expect[name](...args) });
    expect([good]).toContainEqual(expect[name](...args));
    failure('asymmetric ' + name, () => expect({ value: bad }).toEqual({ value: expect[name](...args) }));
    if (!expect.not[name]) continue;
    expect({ value: bad }).toEqual({ value: expect.not[name](...args) });
    failure('asymmetric not ' + name, () => expect({ value: good }).toEqual({ value: expect.not[name](...args) }));
  }
  record('not keys', Object.keys(expect.not).sort());
  for (const [good, type] of [['a', String], [() => {}, Function], [{}, Object], [true, Boolean], [1n, BigInt], [Symbol('a'), Symbol],
    [[], Array], [new Point(1), Point]]) expect(good).toEqual(expect.any(type));
  expect({ id: 1, tags: ['a', 'b'] }).toMatchObject({ id: expect.any(Number), tags: expect.arrayContaining(['a']) });
  expect([[1, 2]]).toEqual([expect.arrayContaining([expect.any(Number)])]);
  failure('any without a type', () => expect.any());
  failure('stringContaining with a number', () => expect.stringContaining(1));
  failure('arrayContaining with text', () => expect([]).toEqual(expect.arrayContaining('a')));
});

test('resolves and rejects', async () => {
  await expect(Promise.resolve(1)).resolves.toBe(1);
  await expect(Promise.resolve(1)).resolves.not.toBe(2);
  await expect(async () => ({ a: 1 })).resolves.toMatchObject({ a: 1 });
  await expect(Promise.reject(new CustomError('bad'))).rejects.toThrow('bad');
  await expect(Promise.reject(new CustomError('bad'))).rejects.toThrowError(CustomError);
  await expect(Promise.reject(new Error('bad'))).rejects.not.toThrow('good');
  await expect(Promise.reject(3)).rejects.toBe(3);
  await expect(Promise.reject({ code: 1 })).rejects.toMatchObject({ code: 1 });
  await failure('resolves value', () => expect(Promise.resolve(1)).resolves.toBe(2));
  await failure('resolves rejected', () => expect(Promise.reject('no')).resolves.toBe(2));
  await failure('resolves not rejected', () => expect(Promise.reject('no')).resolves.not.toBe(2));
  await failure('rejects resolved', () => expect(Promise.resolve(1)).rejects.toBe(2));
  await failure('rejects message', () => expect(Promise.reject(new Error('bad'))).rejects.toThrow('good'), { frames: true });
  await failure('resolves without a promise', () => expect(1).resolves.toBe(1));
});

test('messages', async () => {
  failure('text message', () => expect(1, 'the count').toBe(2));
  failure('object message', () => expect(1, { message: 'the count' }).toBe(2));
  failure('not message', () => expect(1, 'the count').not.toBe(1));
  failure('configured message', () => expect.configure({ message: 'always' })(1).toBe(2));
  await failure('promise message', () => expect(Promise.resolve(1), 'the count').resolves.toBe(2));
  await failure('poll message', () => expect.poll(() => 1, { timeout: 60, intervals: [20], message: 'the count' }).toBe(2));
  await failure('poll text message', () => expect.configure({ timeout: 60 }).poll(() => 1, 'the count').toBe(2));
  const error = failure('matcher result', () => expect({ a: 1 }).toEqual({ a: 2 }));
  assert.equal(error.matcherResult.name, 'toEqual');
  assert.equal(error.matcherResult.pass, false);
  assert.deepEqual(error.matcherResult.actual, { a: 1 });
  assert.deepEqual(error.matcherResult.expected, { a: 2 });
  assert.match(error.stack, /values\.spec\.mjs/);
});

test('poll', async () => {
  let calls = 0;
  await expect.poll(() => ++calls, { intervals: [5] }).toBe(4);
  calls = 0;
  await expect.poll(async () => ({ calls: ++calls }), { intervals: [5] }).toMatchObject({ calls: 3 });
  await expect.poll(() => ++calls, { intervals: [5] }).not.toBeLessThan(6);
  const began = Date.now();
  calls = 0;
  await expect.poll(() => ++calls, { intervals: [150, 200] }).toBe(4);
  assert(Date.now() - began >= 540);
  let timeouts = 0;
  await failure('poll never answers', () => expect.poll(() => new Promise(() => { timeouts++; }), { timeout: 50 }).toBe(1));
  assert.equal(timeouts, 1);
  await failure('poll value', () => expect.poll(() => 0, { timeout: 60, intervals: [20] }).toBe(1));
  await failure('poll not', () => expect.poll(() => 1, { timeout: 60, intervals: [20] }).not.toBe(1));
  await failure('poll throws', () => expect.poll(() => { throw new Error('probe failed'); }).toBe(1));
  await failure('poll without a function', () => expect.poll(1).toBe(1));
  await failure('poll with an async matcher', () => expect.poll(() => 1).toBeVisible());
  await failure('poll resolves', () => expect.poll(() => 1).resolves.toBe(1));
});

test('toPass', async () => {
  let calls = 0;
  await expect(() => { expect(++calls).toBe(3); }).toPass({ intervals: [5] });
  await expect(() => { throw new Error('no'); }).not.toPass();
  await failure('toPass', () => expect(() => { throw new Error('no'); }).toPass({ timeout: 60, intervals: [20] }));
  await failure('not toPass', () => expect(() => {}).not.toPass({ timeout: 60, intervals: [20] }));
  await failure('toPass never answers', () => expect(() => new Promise(() => {})).toPass({ timeout: 50 }));
});

test('extend, configure and mergeExpects', async () => {
  const contexts = [];
  const extended = expect.extend({
    toBeTen(actual, unit = '') {
      contexts.push({ isNot: this.isNot, promise: this.promise, timeout: this.timeout });
      return { pass: actual === 10, message: () => 'expected ten' + unit, name: 'toBeTen', expected: 10, actual };
    },
    async toBeTenSoon(actual) { return { pass: await actual === 10, message: () => 'expected ten soon' }; },
  });
  extended(10).toBeTen();
  extended(9).not.toBeTen();
  await extended(Promise.resolve(10)).toBeTenSoon();
  await extended(Promise.resolve(10)).resolves.toBeTen();
  await extended.poll(() => 10).toBeTen();
  extended({ a: 10 }).toEqual({ a: extended.toBeTen() });
  extended({ a: 9 }).toEqual({ a: extended.not.toBeTen() });
  expect(10).toBeTen();
  record('matcher contexts', contexts.slice(0, 5));
  failure('extended', () => extended(9).toBeTen(' apples'));
  failure('extended not', () => extended(10).not.toBeTen());
  await failure('extended async', () => extended(Promise.resolve(9)).toBeTenSoon());
  failure('extended asymmetric', () => extended({ a: 9 }).toEqual({ a: extended.toBeTen() }));
  failure('extend with a value', () => expect.extend({ toBeBad: 1 }));
  failure('matcher without a result', () => expect.extend({ toBeEmptyResult() { return 1; } })(1).toBeEmptyResult());
  failure('matcher without a message', () => expect.extend({ toBeSilent() { return { pass: false }; } })(1).toBeSilent());
  const replaced = expect.extend({ toBe: () => ({ pass: true, message: () => '' }) });
  replaced(1).toBe(2);
  failure('built-in matcher stays', () => expect(1).toBe(2));
  const merged = mergeExpects(extended, expect.extend({ toBeOne: actual => ({ pass: actual === 1, message: () => 'expected one' }) }));
  merged(10).toBeTen();
  merged(1).toBeOne();
  failure('merged', () => merged(2).toBeOne());
  expect.configure({ timeout: 123 }).extend({ toRead() {
    record('configured timeout', this.timeout);
    return { pass: true, message: () => '' };
  } })(1).toRead();
});

test('matcher utils', () => {
  expect.extend({ toUse(actual, expected) {
    const { utils } = this;
    record('utils', {
      hint: utils.matcherHint('toUse', undefined, undefined, { isNot: this.isNot }),
      hintWithOptions: utils.matcherHint('toUse', 'page', 'name', { comment: 'why', promise: 'resolves' }),
      diffOrStringify: utils.printDiffOrStringify(expected, actual, 'Expected', 'Received', false),
      expected: utils.printExpected(expected), received: utils.printReceived(actual),
      type: utils.printWithType('Expected', expected, utils.printExpected),
      diff: utils.diff(expected, actual), stringify: utils.stringify({ b: 1, a: [undefined, 1n] }),
      names: Object.keys(utils).sort(),
    });
    return { pass: true, message: () => '' };
  } })({ a: 1, b: 'x' }).toUse({ a: 2, b: 'x' });
});
