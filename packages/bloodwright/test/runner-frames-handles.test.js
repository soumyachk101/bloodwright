import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { DocumentState } from '../runner-navigation.js';
import { passesOnBothTools } from './fixtures/both-tools.js';

const fixtures = new URL('fixtures/frames/', import.meta.url);
const chrome = process.env.BLOODWRIGHT_TEST_CHROME;
const live = { skip: !chrome && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 120_000 };

test('frame load state ignores events and commits from a retired loader', () => {
  const document = new DocumentState();
  document.event({ loaderId: 'old', name: 'load' });
  assert.equal(document.has('load'), true);
  document.commit('current');
  document.event({ loaderId: 'old', name: 'load' });
  assert.equal(document.has('load'), false);
  document.event({ loaderId: 'current', name: 'load' });

  document.event({ loaderId: 'old', name: 'init' });
  document.commit('old');
  document.commit(undefined);
  document.commit('current');
  assert.equal(document.loaderId, 'current');
  assert.equal(document.has('load'), true);
});

for (const spec of (await readdir(fixtures)).filter(name => name.endsWith('.spec.mjs'))) {
  test(`${spec} passes on Playwright and Bloodwright`, live, async t => {
    await passesOnBothTools(t, await readFile(new URL(spec, fixtures), 'utf8'), chrome);
  });
}
