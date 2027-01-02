import { expect, test } from '@playwright/test';
import { basename } from 'node:path';

const paused = async context => {
  await expect.poll(() => context.debugger.pausedDetails()).not.toBeNull();
  const { title, location } = context.debugger.pausedDetails();
  return [title, basename(location.file), typeof location.line];
};

test('pauses before the next call and steps through calls', async ({ page, context }) => {
  const { debugger: debug } = context;
  let changes = 0;
  debug.on('pausedstatechanged', () => changes++);
  expect(debug.pausedDetails()).toBeNull();
  for (const method of ['resume', 'next']) await expect(debug[method]()).rejects.toThrow('Debugger is not paused');
  await expect(debug.runTo({ file: 'x' })).rejects.toThrow('Debugger is not paused');
  await debug.requestPause();
  const seen = [];
  const calls = (async () => {
    await page.setContent('<button onclick="this.textContent += 1">b</button><input>');
    await page.evaluate(() => 1);
    await page.fill('input', 'x');
    await page.keyboard.press('a');
    await page.mouse.move(1, 1);
    await page.goto('about:blank');
  })();
  for (let index = 0; index < 6; index++) {
    seen.push(await paused(context));
    if (index === 0) await expect(debug.requestPause()).rejects.toThrow('Debugger is already paused');
    await (index < 5 ? debug.next() : debug.resume());
  }
  await calls;
  expect(seen.map(([title]) => title.replace(/ locator.*/, ''))).toEqual([
    'Set content', 'Evaluate', 'Fill "x"', 'Press "a"', 'Mouse move', 'Navigate about:blank',
  ]);
  for (const [, file, line] of seen) expect([file, line]).toEqual(['debugger.spec.mjs', 'number']);
  expect(changes).toBe(12);
  expect(debug.pausedDetails()).toBeNull();
});

test('runs to a location', async ({ page, context }) => {
  await context.debugger.requestPause();
  const first = page.setContent('<p>1');
  await paused(context);
  const { location } = context.debugger.pausedDetails();
  await context.debugger.runTo({ file: 'debugger.spec.mjs', line: location.line + 7 });
  await first;
  const calls = (async () => {
    await page.content();
    return page.evaluate(() => 7);
  })();
  await paused(context);
  expect(context.debugger.pausedDetails().title).toBe('Evaluate');
  await context.debugger.resume();
  expect(await calls).toBe(7);
});

test('page.pause() returns at once unless the debugger is in use', async ({ page, context }) => {
  await page.pause();
  await context.debugger.requestPause();
  const content = page.content();
  await paused(context);
  await context.debugger.resume();
  await content;
  const pause = page.pause();
  expect((await paused(context))[0]).toBe('Pause');
  await context.debugger.resume();
  await pause;
});
