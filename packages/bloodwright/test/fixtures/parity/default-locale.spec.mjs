import assert from 'node:assert/strict';
import { test } from './server.mjs';

test('the default locale is en-US', async ({ page, browser, url }) => {
  const context = await browser.newContext();
  for (const current of [page, await context.newPage()]) {
    await current.goto(url + '/echo');
    assert.equal(JSON.parse(await current.locator('body').textContent())['accept-language'], 'en-US');
    assert.deepEqual(await current.evaluate(() => [navigator.language, navigator.languages, new Date(0).toLocaleDateString(undefined, { timeZone: 'UTC' })]),
      ['en-US', ['en-US'], '1/1/1970']);
  }
  await context.close();
});
