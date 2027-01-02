import { expect, test } from '@playwright/test';

const panes = page => page.evaluate(() => document.querySelectorAll('x-pw-glass').length);
// Highlights are in a closed shadow root, so compare what they paint over a white page.
const painted = async page => !(await page.screenshot()).equals(page.blank);
const open = async (page, html) => {
  await page.setContent('<style>body{margin:0;background:white}</style>');
  page.blank = await page.screenshot();
  await page.setContent('<style>body{margin:0;background:white}div{height:40px;width:200px}</style>' + html);
  expect(await painted(page)).toBe(false);
};

test('locator.highlight() draws until it is hidden', async ({ page }) => {
  await open(page, '<div data-testid="a" title="b"></div>');
  for (const locator of [page.locator('div'), page.getByTestId('a'), page.locator('div').nth(0), page.locator('p').or(page.locator('div')),
    page.getByTitle('b').filter({ hasNot: page.locator('p'), hasNotText: 'x' }).and(page.locator('div')), page.locator('body').locator(page.locator('div'))]) {
    const highlight = await locator.highlight();
    await expect.poll(() => painted(page)).toBe(true);
    await highlight.dispose();
    await expect.poll(() => painted(page)).toBe(false);
  }
  await page.locator('div').highlight({ style: { outlineColor: 'red', outline: '3px solid' } });
  await expect.poll(() => painted(page)).toBe(true);
  await page.locator('div').hideHighlight();
  await expect.poll(() => painted(page)).toBe(false);
});

test('a highlight finds elements that appear later, also in a new document', async ({ page }) => {
  await open(page, '');
  await page.locator('div').highlight();
  await page.evaluate(() => { document.body.innerHTML = '<div></div>'; });
  await expect.poll(() => painted(page)).toBe(true);
  await page.goto('data:text/html,<style>body{margin:0}div{height:40px}</style><div></div>');
  await expect.poll(() => painted(page)).toBe(true);
  await page.hideHighlight();
  await expect.poll(() => painted(page)).toBe(false);
  expect(await panes(page)).toBe(0);
});

test('a highlight reaches into frames', async ({ page }) => {
  await open(page, '<iframe frameborder="0" srcdoc="<style>body{margin:0}div{height:40px}</style><div></div>"></iframe>');
  await page.frameLocator('iframe').locator('div').highlight();
  await expect.poll(() => painted(page)).toBe(true);
  await page.hideHighlight();
  await expect.poll(() => painted(page)).toBe(false);
});

const pick = async (page, x, y) => {
  const picked = page.pickLocator();
  for (let move = 0; move < 15; move++) {
    await page.mouse.move(x + move % 2, y);
    await page.waitForTimeout(100);
  }
  await page.mouse.click(x, y);
  return picked;
};

test('pickLocator() resolves with the clicked element, and the page does not see the click', async ({ page }) => {
  await page.setContent('<button style="position:fixed;left:0;top:0;width:100px;height:40px" onclick="window.clicked = true">Save</button>');
  const locator = await pick(page, 20, 20);
  expect(await locator.evaluate(element => element.outerHTML)).toContain('Save');
  expect(await locator.count()).toBe(1);
  expect(await page.evaluate(() => window.clicked)).toBeUndefined();
  await page.mouse.click(20, 20);
  expect(await page.evaluate(() => window.clicked)).toBe(true);
});

test('pickLocator() works inside a frame', async ({ page }) => {
  await page.setContent('<body style="margin:0"><iframe name="inner" frameborder="0" srcdoc="<body style=\'margin:0\'><button style=\'width:100px;height:40px\'>In</button>"></iframe>');
  const locator = await pick(page, 20, 20);
  expect(await locator.textContent()).toBe('In');
});

test('cancelPickLocator() rejects the pick', async ({ page }) => {
  await page.cancelPickLocator();
  const first = page.pickLocator().catch(error => error.message);
  await page.waitForTimeout(300);
  await page.cancelPickLocator();
  expect(await first).toContain('Locator picking was cancelled');
});

test('closing the page rejects the pick', async ({ context }) => {
  const page = await context.newPage();
  const picked = page.pickLocator().catch(error => error.message);
  await page.waitForTimeout(300);
  await page.close();
  expect(await picked).toContain('Target page, context or browser has been closed');
});
