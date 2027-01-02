import { parity } from './fixtures/parity.js';

const reporter = `
  const show = (steps: any[], indent: string) => {
    for (const step of steps) {
      log(indent + step.category, '|', step.title, '|', step.subtitle ?? '', '|', step.location?.line ?? '', '|', step.error ? 'failed' : '', '|', step.params ?? '');
      show(step.steps, indent + '  ');
    }
  };
  export default class { onTestEnd(test: any, result: any) { log('#', test.title); show(result.steps, ''); } }
`;

parity('a test that reuses the context has no steps for creating or closing it', { 'reporter.ts': reporter, 'a.spec.ts': `
test.use({ reuseContext: true });
test('first', async ({ page }) => { await page.setContent('hi'); });
test('second', async ({ page }) => { await page.title(); });
` }, { config: `{ reporter: './reporter.ts' }` });

parity('API calls and assertions reach reporters as steps', { 'reporter.ts': reporter, 'a.spec.ts': `
import { chromium, request as requests } from '@playwright/test';
const html = '<button id=b onclick="this.textContent=1">Go</button><input id=i><select id=s><option>a</option></select><input type=checkbox id=c><input type=file id=f>';
test('page', async ({ page }) => {
  await page.goto('data:text/html,' + html);
  await page.setContent(html);
  await page.locator('#b').click();
  await page.getByRole('button').first().hover();
  await page.click('#b');
  await page.fill('#i', 'x');
  await page.locator('#i').fill('abc');
  await page.locator('#i').press('Enter');
  await page.locator('#i').pressSequentially('zz');
  await page.locator('#i').inputValue();
  await page.locator('#c').check();
  await page.locator('#c').setChecked(false);
  await page.locator('#s').selectOption('a');
  await page.locator('#f').setInputFiles([]);
  await page.locator('#b').textContent();
  await page.locator('#b').isVisible();
  await page.locator('#b').count();
  await page.locator('#b').waitFor();
  await page.locator('#b').evaluate(e => e.id);
  await page.locator('#b').getAttribute('id');
  await page.locator('#b').boundingBox();
  await page.locator('#b').allTextContents();
  await page.locator('#b').screenshot();
  await page.evaluate(() => 1);
  await page.evaluateHandle(() => 1);
  await page.waitForTimeout(1);
  await page.waitForSelector('#b');
  await page.waitForFunction(() => true);
  await page.waitForLoadState();
  await page.waitForURL(/./);
  await Promise.all([page.waitForEvent('console'), page.evaluate(() => console.log(1))]);
  await page.route('**/x', r => r.fulfill({ body: 'y' }));
  await page.unroute('**/x');
  await page.title(); await page.content(); await page.screenshot();
  await page.setViewportSize({ width: 300, height: 300 });
  await page.keyboard.press('a'); await page.keyboard.type('b'); await page.mouse.click(1, 1); await page.mouse.move(2, 2);
  await page.addInitScript(() => {}); await page.addScriptTag({ content: '1' }); await page.addStyleTag({ content: 'a{}' });
  await page.emulateMedia({ media: 'print' }); await page.bringToFront();
  await page.exposeFunction('q', () => 1);
  await page.reload(); await page.goBack();
  await page.context().cookies(); await page.context().addCookies([]); await page.context().storageState();
  const p = await page.context().newPage(); await p.close();
  await page.mainFrame().evaluate(() => 1);
});
test('expect', async ({ page, request, browser }) => {
  await page.setContent(html);
  expect(1).toBe(1);
  expect([1], 'named').toEqual([1]);
  expect.soft(1).not.toBe(2);
  await expect(page.locator('#b')).toBeVisible();
  await expect(page.locator('#b'), 'msg').not.toHaveText('x');
  await expect(page).toHaveURL(/./);
  await expect.poll(() => 1).toBe(1);
  await expect(async () => { expect(2).toBe(2); await page.title(); }).toPass();
  await expect(Promise.resolve(1)).resolves.toBe(1);
  const c = await browser.newContext(); await c.newPage(); await c.close();
  await request.get('http://127.0.0.1:1/x').catch(() => {});
  await test.step('s', async () => { await page.title(); expect(1).toBe(1); });
  expect.soft(1).toBe(2);
});
test('snapshots', async ({ page }) => {
  await page.setContent('<b>hi</b>');
  expect('a').toMatchSnapshot('a.txt'); expect('a').toMatchSnapshot('a.txt');
  await expect(page.locator('b')).toHaveScreenshot('b.png'); await expect(page).toHaveScreenshot(['d', 'p.png']); await expect(page).toHaveScreenshot({ name: 'q.png' }); await expect(page).toHaveScreenshot();
  await expect(page.locator('b')).toMatchAriaSnapshot('- text: hi');
});
test('values that are not JSON', async ({ page }) => {
  const circular: any = {}; circular.self = circular;
  expect(circular).toBe(circular);
  expect(10n).toBe(10n);
  expect({ a: new Date(0), b: /x/, c: () => 1 }).toEqual({ a: new Date(0), b: /x/, c: expect.any(Function) });
});
test('fails', async ({ page }) => { await page.setContent(html); await page.locator('#nope').click({ timeout: 50 }); });
test('library', async () => {
  const browser = await chromium.launch({ executablePath: process.env.BLOODWRIGHT_TEST_EXECUTABLE });
  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:1/' + 'x'.repeat(300)).catch(() => {});
  await browser.close();
  const api = await requests.newContext();
  await api.post('http://127.0.0.1:1/').catch(() => {});
  await api.dispose();
});
` }, { code: 1, config: `{ reporter: './reporter.ts' }` });
