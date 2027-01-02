import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileGlob, fileMatcher } from '../runner-glob.js';

const matches = (pattern, file) => compileGlob(pattern).test(file);

test('zero-padded brace ranges keep their padding', () => {
  for (const file of ['spec-01.ts', 'spec-02.ts', 'spec-03.ts'])
    assert.equal(matches('spec-{01..03}.ts', file), true, file);
  for (const file of ['spec-1.ts', 'spec-2.ts', 'spec-04.ts'])
    assert.equal(matches('spec-{01..03}.ts', file), false, file);
  // Padding either endpoint pads every value, descending and across zero included.
  assert.equal(matches('spec-{03..1}.ts', 'spec-02.ts'), true);
  assert.equal(matches('spec-{-03..01}.ts', 'spec--01.ts'), true);
  assert.equal(matches('spec-{-03..01}.ts', 'spec-00.ts'), true);
  assert.equal(matches('spec-{-03..01}.ts', 'spec-0.ts'), false);
  // Unpadded ranges stay unpadded.
  assert.equal(matches('spec-{1..3}.ts', 'spec-2.ts'), true);
  assert.equal(matches('spec-{1..3}.ts', 'spec-02.ts'), false);
  assert.equal(fileMatcher('spec-{01..03}.ts')('tests/spec-01.ts'), true);
  assert.equal(fileMatcher('spec-{01..03}.ts')('tests/spec-1.ts'), false);
});

test('brace ranges with a step expand by that step', () => {
  for (const file of ['spec-1.ts', 'spec-3.ts', 'spec-5.ts', 'spec-7.ts', 'spec-9.ts'])
    assert.equal(matches('spec-{1..9..2}.ts', file), true, file);
  for (const file of ['spec-2.ts', 'spec-8.ts', 'spec-{1..9..2}.ts'])
    assert.equal(matches('spec-{1..9..2}.ts', file), false, file);
  assert.equal(matches('spec-{9..1..2}.ts', 'spec-7.ts'), true);
  assert.equal(matches('spec-{9..1..2}.ts', 'spec-8.ts'), false);
  // A step sign never reverses the range, and a zero step counts as one.
  assert.equal(matches('spec-{1..9..-2}.ts', 'spec-3.ts'), true);
  assert.equal(matches('spec-{1..3..0}.ts', 'spec-2.ts'), true);
  // Padding and a step combine.
  assert.equal(matches('spec-{001..009..4}.ts', 'spec-005.ts'), true);
  assert.equal(matches('spec-{001..009..4}.ts', 'spec-003.ts'), false);
});

test('a leading ] in a character class is a literal member', () => {
  assert.equal(matches('[]a].spec.ts', '].spec.ts'), true);
  assert.equal(matches('[]a].spec.ts', 'a.spec.ts'), true);
  assert.equal(matches('[]a].spec.ts', 'b.spec.ts'), false);
  assert.equal(matches('[!]a].spec.ts', 'b.spec.ts'), true);
  assert.equal(matches('[!]a].spec.ts', '].spec.ts'), false);
  assert.equal(matches('[!]a].spec.ts', 'a.spec.ts'), false);
  // The class still never matches a path separator, and ranges still work beside the literal ].
  assert.equal(matches('[!]].ts', 'a.ts'), true);
  assert.equal(matches('[!]].ts', '/.ts'), false);
  assert.equal(matches('[]a-c].ts', 'b.ts'), true);
  assert.equal(matches('[]a-c].ts', 'd.ts'), false);
  // Escaped members stay literal, and an unclosed class stays literal text.
  assert.equal(matches('[\\]].ts', '].ts'), true);
  assert.equal(matches('[a\\-z].ts', '-.ts'), true);
  assert.equal(matches('[a\\-z].ts', 'm.ts'), false);
  assert.equal(matches('[].ts', '[].ts'), true);
  assert.equal(matches('[!].ts', '[!].ts'), true);
});
