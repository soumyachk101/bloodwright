import test from 'node:test';
import { passesOnBothTools } from './fixtures/both-tools.js';

const chrome = process.env.BLOODWRIGHT_TEST_CHROME;
const live = { skip: chrome ? false : 'set BLOODWRIGHT_TEST_CHROME', timeout: 120_000 };

test('force, scroll, signal and delay work as in Playwright', live, t => passesOnBothTools(t, `
  import assert from 'node:assert/strict';
  import { test } from '@playwright/test';
  const html = \`
    <style>body { margin: 0 } button, #cover { position: absolute; left: 10px; top: 10px; width: 80px; height: 30px }</style>
    <button id="button">b</button><div id="cover"></div>
    <p id="hidden" hidden>h</p><p id="empty" style="width: 0; height: 0; margin: 0"></p>
    <input id="disabled" disabled style="position: absolute; top: 60px"><input id="text" style="position: absolute; top: 100px">
    <input id="box" type="checkbox" style="position: absolute; top: 140px">
    <select id="select" disabled style="position: absolute; top: 180px"><option>x<option>y</select>
    <div id="far" style="position: absolute; top: 3000px">far</div>
    <iframe style="position: absolute; top: 2000px; left: 0" srcdoc="<button onclick='parent.log.push(&quot;frame&quot;)'>in</button>"></iframe>
    <script>
      window.log = [];
      for (const type of ['mousedown', 'mouseup', 'click', 'mousemove', 'keydown', 'keyup']) {
        addEventListener(type, event => log.push(type + ':' + (event.key ?? event.target.id)), true);
      }
    </script>\`;
  const log = page => page.evaluate(() => log.splice(0));
  const abortIn = (ms, reason) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(reason), ms);
    return controller.signal;
  };
  test.beforeEach(({ page }) => page.setContent(html));

  test('force skips the checks', async ({ page }) => {
    const clicked = ['mousemove:cover', 'mousedown:cover', 'mouseup:cover', 'click:cover'];
    await page.click('#button', { force: true });
    assert.deepEqual(await log(page), clicked);
    await page.click('#button', { force: true, trial: true });
    assert.deepEqual(await log(page), clicked);
    await page.dblclick('#button', { force: true });
    assert.deepEqual(await log(page), [...clicked, ...clicked.slice(1)]);
    await page.hover('#button', { force: true });
    assert.deepEqual(await log(page), ['mousemove:cover']);
    await page.check('#box', { force: true });
    assert.equal(await page.evaluate(() => document.querySelector('#box').checked), true);
    await page.click('#far', { force: true });
    assert.ok((await log(page)).includes('click:far'));
    assert.deepEqual(await page.selectOption('#select', 'y', { force: true }), ['y']);
    await page.fill('#disabled', 'q', { force: true });
    assert.equal(await page.inputValue('#disabled'), '');
  });

  test('force fails at once without a point', async ({ page }) => {
    await assert.rejects(page.click('#hidden', { force: true }), /Element is not visible/);
    await assert.rejects(page.click('#empty', { force: true }), /Element is outside of the viewport/);
    await assert.rejects(page.click('#far', { force: true, scroll: 'none' }), /Element is outside of the viewport/);
  });

  test('scroll none never scrolls', async ({ page }) => {
    for (const method of ['click', 'dblclick', 'hover']) {
      await assert.rejects(page[method]('#far', { scroll: 'none', timeout: 300 }), { name: 'TimeoutError' });
    }
    await assert.rejects(page.locator('iframe').contentFrame().locator('button').click({ scroll: 'none', timeout: 300 }), { name: 'TimeoutError' });
    assert.equal(await page.evaluate(() => scrollY), 0);
    await assert.rejects(page.click('#button', { scroll: 'smooth' }), /scroll: expected one of \\(auto\\|none\\)/);
    await page.locator('iframe').contentFrame().locator('button').click({ force: true });
    assert.ok((await log(page)).includes('frame'));
  });

  test('signal stops every page action', async ({ page }) => {
    const calls = { click: [], dblclick: [], hover: [], check: [], uncheck: [], fill: ['a'], focus: [], press: ['a'], type: ['a'],
      selectOption: ['a'], setInputFiles: [[]], dispatchEvent: ['click', {}], getAttribute: ['id'], innerText: [],
      textContent: [], inputValue: [] };
    const reason = new Error('stop');
    for (const [method, args] of Object.entries(calls)) {
      await assert.rejects(page[method]('#none', ...args, { signal: abortIn(20, reason) }), error => {
        assert.equal(error.name, 'AbortError', method);
        assert.match(error.message, /stop/);
        assert.equal(error.cause, reason);
        return true;
      });
    }
    await assert.rejects(page.click('#text', { signal: AbortSignal.abort('early') }), { name: 'AbortError', cause: 'early' });
    assert.deepEqual(await log(page), []);
  });

  test('delay holds keys and stops with the signal or the timeout', async ({ page }) => {
    const started = Date.now();
    await page.press('#text', 'Shift+A', { delay: 150 });
    assert.ok(Date.now() - started >= 140);
    assert.deepEqual(await log(page), ['keydown:Shift', 'keydown:A', 'keyup:A', 'keyup:Shift']);
    await page.type('#text', 'bé', { delay: 20 });
    assert.equal(await page.inputValue('#text'), 'Abé');
    await assert.rejects(page.press('#text', 'c', { delay: 5000, timeout: 200 }), { name: 'TimeoutError' });
    await assert.rejects(page.press('#text', 'd', { delay: 5000, signal: abortIn(200) }), { name: 'AbortError' });
    await assert.rejects(page.type('#text', 'efghijklm', { delay: 200, signal: abortIn(300) }), { name: 'AbortError' });
    await page.waitForTimeout(300);
    assert.match(await page.inputValue('#text'), /^Abécde.?$/);
  });
`, chrome));
