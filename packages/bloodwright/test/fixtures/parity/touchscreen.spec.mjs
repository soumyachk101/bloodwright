import { expect, test } from '@playwright/test';

const record = () => {
  window.seen = [];
  for (const type of ['touchstart', 'touchend', 'mousedown', 'mouseup', 'click']) {
    document.addEventListener(type, event => {
      const { clientX, clientY } = event.changedTouches?.[0] ?? event;
      window.seen.push([type, clientX, clientY, event.shiftKey]);
    });
  }
};

test.describe('with touch', () => {
  test.use({ hasTouch: true });

  test('touchscreen.tap() sends touch and click events to the point', async ({ page }) => {
    await page.setContent('<body style="height: 500px">');
    await page.evaluate(record);
    await page.touchscreen.tap(40, 30);
    await expect.poll(() => page.evaluate(() => window.seen)).toEqual(['touchstart', 'touchend', 'mousedown', 'mouseup', 'click'].map(type => [type, 40, 30, false]));
  });

  test('touchscreen.tap() keeps fractions and held modifiers', async ({ page }) => {
    await page.setContent('<body style="height: 500px">');
    await page.evaluate(record);
    await page.keyboard.down('Shift');
    await page.touchscreen.tap(40.5, 30.25);
    await page.keyboard.up('Shift');
    await expect.poll(() => page.evaluate(() => window.seen.slice(0, 2))).toEqual([['touchstart', 40.5, 30.25, true], ['touchend', 40.5, 30.25, true]]);
  });

  test('touchscreen.tap() needs two numbers', async ({ page }) => {
    await expect(page.touchscreen.tap('1', 2)).rejects.toThrow('touchscreen.tap: x: expected float, got string');
    await expect(page.touchscreen.tap(1)).rejects.toThrow('touchscreen.tap: y: expected float, got undefined');
  });
});

test('touchscreen.tap() needs a context with touch', async ({ page }) => {
  await expect(page.touchscreen.tap(1, 2)).rejects.toThrow('touchscreen.tap: hasTouch must be enabled on the browser context before using the touchscreen.');
});
