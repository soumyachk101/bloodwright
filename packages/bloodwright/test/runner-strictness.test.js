import { test } from 'node:test';
import { passesOnBothTools } from './fixtures/both-tools.js';

const chrome = process.env.BLOODWRIGHT_TEST_CHROME;
const live = { skip: !chrome && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 90_000 };

test('page methods use the first match unless strict, as in Playwright', live, t => passesOnBothTools(t, `
  import assert from 'node:assert/strict';
  import { test, expect } from '@playwright/test';
  const html = '<button data-n=1>one</button><button data-n=2>two</button>'
    + '<input class=text value=a><input class=text value=b>'
    + '<input type=checkbox><input type=checkbox><input type=file><input type=file>'
    + '<select><option>x</option><option>y</option></select><select><option>x</option><option>y</option></select>'
    + '<script>window.log=[];for(const type of ["click","dblclick","mouseover","focusin","custom"])'
    + 'document.addEventListener(type,e=>log.push(type+":"+[...document.querySelectorAll(e.target.localName)].indexOf(e.target)),true)</script>';
  const calls = {
    click: ['button'], dblclick: ['button'], hover: ['button'], focus: ['.text'], fill: ['.text', 'new'],
    type: ['.text', 'z'], press: ['.text', 'q'], check: ['[type=checkbox]'], uncheck: ['[type=checkbox]'],
    selectOption: ['select', 'y'], setInputFiles: ['[type=file]', { name: 'f', mimeType: 'text/plain', buffer: Buffer.from('f') }],
    dispatchEvent: ['button', 'custom', {}], getAttribute: ['button', 'data-n'], innerText: ['button'], textContent: ['button'],
    inputValue: ['.text'], isVisible: ['button'],
  };
  const violation = /strict mode violation/;
  for (const [method, args] of Object.entries(calls)) {
    test(method, async ({ page, browser }) => {
      await page.setContent(html);
      await page[method](...args);
      await assert.rejects(page[method](...args, { strict: true }), violation);
      const [selector, ...rest] = args;
      await assert.rejects(page.locator(selector)[method](...rest), violation);
      const context = await browser.newContext({ strictSelectors: true });
      const strictPage = await context.newPage();
      await strictPage.setContent(html);
      await assert.rejects(strictPage[method](...args), violation);
      await strictPage[method](...args, { strict: false });
      await context.close();
    });
  }
  test('results come from the first match', async ({ page }) => {
    await page.setContent(html);
    expect(await page.getAttribute('button', 'data-n')).toBe('1');
    expect(await page.innerText('button')).toBe('one');
    expect(await page.textContent('button')).toBe('one');
    expect(await page.inputValue('.text')).toBe('a');
    await page.fill('.text', 'first');
    await page.check('[type=checkbox]');
    await page.selectOption('select', 'y');
    await page.click('button');
    await page.dispatchEvent('button', 'custom', {});
    expect(await page.evaluate(() => ({
      text: [...document.querySelectorAll('.text')].map(el => el.value),
      checks: [...document.querySelectorAll('[type=checkbox]')].map(el => el.checked),
      selects: [...document.querySelectorAll('select')].map(el => el.value),
      events: log.filter(entry => /^(click|custom)/.test(entry)),
    }))).toEqual({ text: ['first', 'b'], checks: [true, false], selects: ['y', 'x'], events: ['click:2', 'click:0', 'custom:0'] });
  });
  test('a hidden first match is used even when a later one is visible', async ({ page }) => {
    await page.setContent('<button hidden>one</button><button>two</button>');
    expect(await page.isVisible('button')).toBe(false);
    await assert.rejects(page.click('button', { timeout: 300 }));
  });
  test('locators stay strict', async ({ page }) => {
    await page.setContent('<p>1</p><p>2</p>');
    await assert.rejects(page.locator('p').textContent(), violation);
    await assert.rejects(page.locator('p').isVisible(), violation);
    expect(await page.locator('p').count()).toBe(2);
  });
`, chrome));
