import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

const html = `<style>body{margin:0}</style>
<div id=box><button id=b onclick="this.textContent='clicked'">go</button><input id=i value=v><input id=d disabled><input id=ro readonly>
<input id=c type=checkbox><select id=s><option value=a>A<option value=b>B</select><input id=f type=file><p id=p title=T>hi <b>x</b></p><p id=h hidden>hid</p></div>`;
const gone = /not attached to the DOM/;

test('reads and states', async ({ page }) => {
  await page.setContent(html);
  const at = id => page.$('#' + id);
  const p = await at('p');
  expect(await p.innerText()).toBe('hi x');
  expect(await p.textContent()).toBe('hi x');
  expect(await p.innerHTML()).toBe('hi <b>x</b>');
  expect(await p.getAttribute('title')).toBe('T');
  expect(await (await at('i')).inputValue()).toBe('v');
  await expect(p.inputValue()).rejects.toThrow();
  const states = async id => {
    const el = await at(id);
    return [await el.isVisible(), await el.isHidden(), await el.isEnabled(), await el.isDisabled()];
  };
  expect(await states('b')).toEqual([true, false, true, false]);
  expect(await states('h')).toEqual([false, true, true, false]);
  expect(await states('d')).toEqual([true, false, false, true]);
  for (const [id, editable] of [['i', true], ['d', false], ['ro', false], ['c', true]]) expect(await (await at(id)).isEditable()).toBe(editable);
  await expect(p.isEditable()).rejects.toThrow(/does not have a role allowing/);
  await expect(p.isChecked()).rejects.toThrow(/Not a checkbox or radio button/);
  expect(await page.isChecked('#c')).toBe(false);
  expect(await page.locator('#d').isDisabled()).toBe(true);
  expect(await page.mainFrame().isEditable('#i')).toBe(true);
  expect(await page.locator('#none').isHidden()).toBe(true);
});

test('actions', async ({ page }) => {
  await page.setContent(html);
  const [b, i, c, s, f, p] = await Promise.all(['b', 'i', 'c', 's', 'f', 'p'].map(id => page.$('#' + id)));
  await b.click();
  expect(await b.innerText()).toBe('clicked');
  await i.fill('one');
  await i.press('End');
  await i.type('2');
  expect(await i.inputValue()).toBe('one2');
  await i.selectText();
  await page.keyboard.type('new');
  expect(await i.inputValue()).toBe('new');
  await c.setChecked(true);
  expect(await c.isChecked()).toBe(true);
  await c.uncheck();
  expect(await c.isChecked()).toBe(false);
  await page.setChecked('#c', true);
  expect(await page.locator('#c').isChecked()).toBe(true);
  expect(await s.selectOption('b')).toEqual(['b']);
  const [optionA, optionB] = await s.$$('option');
  expect(await s.selectOption(optionA)).toEqual(['a']);
  expect(await page.locator('#s').selectOption([optionB])).toEqual(['b']);
  await expect(s.selectOption(b, { timeout: 100 })).rejects.toThrow(expect.objectContaining({ name: 'TimeoutError' }));
  await f.setInputFiles({ name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('a') });
  expect(await f.evaluate(el => el.files[0].name)).toBe('a.txt');
  await p.evaluate(el => el.addEventListener('custom', () => { el.id = 'seen'; }));
  await p.dispatchEvent('custom');
  expect(await p.getAttribute('id')).toBe('seen');
  await p.selectText();
  expect(await page.evaluate(() => String(getSelection()))).toBe('hi x');
  await b.tap();
  await expect(page.locator('#b').tap()).rejects.toThrow(/does not support tap/);
});

test.describe('with touch', () => {
  test.use({ hasTouch: true });
  test('tap', async ({ page }) => {
    await page.setContent('<button ontouchstart="this.textContent=\'touched\'">go</button>');
    await (await page.$('button')).tap();
    await expect(page.locator('button')).toHaveText('touched');
    await page.tap('button', { trial: true });
  });
});

test('queries and waits', async ({ page }) => {
  await page.setContent(html);
  const box = await page.$('#box');
  expect(await (await box.$('b')).innerText()).toBe('x');
  expect(await box.$('i')).toBeNull();
  expect(await box.$('#box')).toBeNull();
  expect((await box.$$(':scope > p')).length).toBe(2);
  expect((await box.$$('xpath=./p')).length).toBe(2);
  expect(await box.$eval('b', (el, suffix) => el.textContent + suffix, 1)).toBe('x1');
  expect(await box.$$eval('p', all => all.length)).toBe(2);
  await expect(box.$eval('i', el => el.id)).rejects.toThrow(/Failed to find element matching selector "i"/);
  await page.evaluate(() => setTimeout(() => document.querySelector('#box').insertAdjacentHTML('beforeend', '<i>late</i>'), 50));
  expect(await (await box.waitForSelector('i')).innerText()).toBe('late');
  expect(await box.waitForSelector('u', { state: 'detached' })).toBeNull();
  await expect(box.waitForSelector('u', { timeout: 100 })).rejects.toThrow(expect.objectContaining({ name: 'TimeoutError' }));
  const d = await page.$('#d');
  await page.evaluate(() => setTimeout(() => { document.querySelector('#d').disabled = false; }, 50));
  await d.waitForElementState('enabled');
  for (const state of ['visible', 'stable', 'editable']) await d.waitForElementState(state);
  await expect(d.waitForElementState('hidden', { timeout: 100 })).rejects.toThrow(expect.objectContaining({ name: 'TimeoutError' }));
  await expect(d.waitForElementState('other')).rejects.toThrow(/expected one of/);
});

test('elements that left the page', async ({ page }) => {
  await page.setContent(html);
  const p = await page.$('#p');
  await p.evaluate(el => el.remove());
  for (const action of ['click', 'hover', 'focus', 'selectText', 'scrollIntoViewIfNeeded', 'screenshot', 'isEnabled']) {
    await expect(p[action]()).rejects.toThrow(gone);
  }
  await expect(p.waitForElementState('visible')).rejects.toThrow(gone);
  await expect(p.waitForSelector('b')).rejects.toThrow(gone);
  await p.waitForElementState('hidden');
  expect(await p.innerText()).toBe('hi x');
  expect([await p.isVisible(), await p.boundingBox()]).toEqual([false, null]);
  expect(await (await p.$('b')).textContent()).toBe('x');
  const b = await page.$('#b');
  await b.evaluate(el => { el.disabled = true; setTimeout(() => el.remove(), 50); });
  await expect(b.click()).rejects.toThrow(gone);
  const old = await page.$('#i');
  await page.goto('data:text/html,<input id=i>');
  await expect(old.click()).rejects.toThrow(gone);
  await expect(old.waitForSelector('b')).rejects.toThrow();
  expect(await old.isVisible()).toBe(false);
});

test('text nodes', async ({ page }) => {
  await page.setContent(html);
  const text = (await page.evaluateHandle(() => document.querySelector('#b').firstChild)).asElement();
  await text.scrollIntoViewIfNeeded();
  await text.click();
  await expect(page.locator('#b')).toHaveText('clicked');
  const other = (await page.evaluateHandle(() => document.querySelector('#p').firstChild)).asElement();
  expect((await other.boundingBox()).width).toBeGreaterThan(0);
  await expect(other.innerText()).rejects.toThrow(/Node is not queryable/);
  await expect(other.$('b')).rejects.toThrow(/Node is not queryable/);
});

test('screenshots', async ({ page }) => {
  await page.setContent(`<style>body{margin:0}#t{width:100px;height:40px;background:#fff}@keyframes a{to{opacity:0}}</style>
    <div style="height:3000px"></div><div id=t>hi <b>x</b></div><div id=tall style="width:20px;height:2000px"></div>`);
  const t = await page.$('#t');
  const size = image => [image.readUInt32BE(16), image.readUInt32BE(20)];
  const plain = await t.screenshot();
  expect(size(plain)).toEqual([100, 40]);
  expect(size(await page.locator('#tall').screenshot())).toEqual([20, 2000]);
  const dir = await mkdtemp(join(tmpdir(), 'screenshot-'));
  try {
    const image = await t.screenshot({ path: join(dir, 'made/t.jpg'), quality: 50 });
    expect([...image.subarray(0, 2)]).toEqual([0xff, 0xd8]);
  } finally { await rm(dir, { recursive: true }); }
  await expect(t.screenshot({ quality: 50 })).rejects.toThrow(/quality is unsupported for the png/);
  expect((await t.screenshot({ mask: [page.locator('b')] })).equals(plain)).toBe(false);
  expect((await t.screenshot({ style: '#t{background:red}' })).equals(plain)).toBe(false);
  expect((await t.screenshot()).equals(plain)).toBe(true);
  await t.evaluate(el => { el.style.animation = 'a 1s infinite'; });
  expect((await t.screenshot({ animations: 'disabled' })).equals(plain)).toBe(true);
});

test('elements in same-site and cross-site frames', async ({ page }) => {
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html');
    response.end(request.url === '/child' ? html : `<body style="margin:0"><iframe name=same style="margin-left:50px" src="/child"></iframe>
      <iframe name=cross src="http://localhost:${server.address().port}/child"></iframe>`);
  });
  await new Promise(resolve => server.listen(0, resolve));
  try {
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    expect(page.frame('none')).toBeNull();
    expect(page.frame({ url: /localhost/ }).name()).toBe('cross');
    for (const name of ['same', 'cross']) {
      const owner = await page.$(`iframe[name=${name}]`);
      const frame = await owner.contentFrame();
      const b = await frame.waitForSelector('#b');
      expect(await b.ownerFrame()).toBe(frame);
      expect(page.frame(name)).toBe(frame);
      await b.click();
      expect(await b.innerText()).toBe('clicked');
      expect((await b.boundingBox()).x).toBeGreaterThanOrEqual((await owner.boundingBox()).x);
      expect((await b.screenshot()).length).toBeGreaterThan(0);
      expect(await owner.ownerFrame()).toBe(page.mainFrame());
    }
  } finally { server.close(); }
});
