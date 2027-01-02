import assert from 'node:assert/strict';
import { test } from './server.mjs';

test.use({ reuseContext: true });
for (const n of [1, 2, 3]) {
  test('a reused context starts clean ' + n, async ({ context, page, url }) => {
    assert.equal(context.pages().length, 1);
    assert.deepEqual(await context.cookies(), []);
    await page.goto(url + '/a');
    assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length, 'left' in window]),
      [0, 0, false]);
    await context.addInitScript(() => { window.left = 1; });
    await context.addCookies([{ name: 'a', value: '1', url }]);
    await page.evaluate(() => { localStorage.setItem('a', 1); sessionStorage.setItem('a', 1); });
    await context.newPage();
  });
}

let target, previous, closeEvents = 0;
const attach = async (context, page) => {
  const session = await context.newCDPSession(page);
  const { targetInfo } = await session.send('Target.getTargetInfo');
  assert.equal(targetInfo.targetId, target ??= targetInfo.targetId);
  return session;
};
const userAgent = page => page.evaluate(() => navigator.userAgent);
test('opens and detaches a CDP session', async ({ context, page }) => {
  const session = await attach(context, page);
  await session.send('Emulation.setUserAgentOverride', { userAgent: 'detached' });
  await session.detach();
  await page.evaluate(() => { window.name = 'kept'; });
});
test('keeps the page after a CDP session', async ({ context, page, url }) => {
  assert.equal(await page.evaluate(() => window.name), 'kept');
  await page.goto(url + '/a');
  assert.notEqual(await userAgent(page), 'detached');
  previous = await attach(context, page);
  previous.on('close', () => { closeEvents += 1; });
  await previous.send('Emulation.setUserAgentOverride', { userAgent: 'left' });
});
test('keeps what an open CDP session changed', async ({ context, page, url }) => {
  await page.goto(url + '/a');
  assert.equal(await userAgent(page), 'left');
  await assert.rejects(previous.send('Target.getTargetInfo'), /cdpSession\.send: Target page, context or browser has been closed/);
  await assert.rejects(previous.detach(), /cdpSession\.detach: Target page, context or browser has been closed/);
  assert.equal(closeEvents, 0);
  await attach(context, page);
});
