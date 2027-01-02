import { test } from 'node:test';
import { passesOnBothTools } from './fixtures/both-tools.js';

const chrome = process.env.BLOODWRIGHT_TEST_CHROME;
const live = { skip: !chrome && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 90_000 };

test('trial runs the checks of a pointer action without performing it', live, t => passesOnBothTools(t, `
  import { test, expect } from '@playwright/test';
  const html = '<style>button:hover{color:rgb(255,0,0)}</style><button>go</button><input type=checkbox><input type=checkbox checked>'
    + '<button id=off disabled>off</button><div style="position:relative"><button id=under>under</button><div style="position:absolute;inset:0"></div></div>'
    + '<script>window.seen=[];for(const type of ["mousemove","mouseover","mousedown","mouseup","click","dblclick","contextmenu","change","focusin"])'
    + 'addEventListener(type,()=>{if(!seen.includes(type))seen.push(type)})</script>';
  const seen = page => page.evaluate(() => window.seen.splice(0));

  test.beforeEach(({ page }) => page.setContent(html));

  for (const [name, act] of Object.entries({
    click: (button, options) => button.click(options),
    dblclick: (button, options) => button.dblclick(options),
    'right click': (button, options) => button.click({ button: 'right', ...options }),
    'slow click': (button, options) => button.click({ delay: 20, ...options }),
  })) test(name, async ({ page }) => {
    const button = page.getByText('go');
    await act(button, { trial: true });
    expect(await seen(page)).toEqual(['mouseover', 'mousemove']);
    await expect(button).toHaveCSS('color', 'rgb(255, 0, 0)');
    await act(button);
    expect(await seen(page)).toContain('mousedown');
  });

  test('hover', async ({ page }) => {
    const button = page.getByText('go');
    await button.hover({ trial: true });
    expect(await seen(page)).toEqual(['mouseover']);
    await expect(button).toHaveCSS('color', 'rgb(255, 0, 0)');
    await button.hover({ position: { x: 3, y: 3 } });
    expect(await seen(page)).toEqual(['mousemove']);
  });

  test('check and uncheck', async ({ page }) => {
    const boxes = page.locator('input');
    await boxes.nth(0).check({ trial: true });
    await boxes.nth(1).uncheck({ trial: true });
    await expect(boxes.nth(0)).not.toBeChecked();
    await expect(boxes.nth(1)).toBeChecked();
    expect(await seen(page)).not.toContain('click');
  });

  test('page methods', async ({ page }) => {
    await page.click('button', { trial: true });
    await page.dblclick('button', { trial: true });
    await page.check('input', { trial: true });
    await expect(page.locator('input').first()).not.toBeChecked();
    expect(await seen(page)).not.toContain('click');
  });

  test('targets that cannot be used', async ({ page }) => {
    for (const id of ['#off', '#under', '#missing']) {
      await expect(page.locator(id).click({ trial: true, timeout: 300 })).rejects.toThrow();
    }
    await expect(page.locator('#under').hover({ trial: true, timeout: 300 })).rejects.toThrow();
  });
`, chrome));
