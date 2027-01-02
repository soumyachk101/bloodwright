import { test } from 'node:test';
import { passesOnBothTools } from './fixtures/both-tools.js';

const chrome = process.env.BLOODWRIGHT_TEST_CHROME;
const live = { skip: !chrome && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 90_000 };

test('pointer clicks keep their resolved target when hover adds a matching descendant', live, t => passesOnBothTools(t, String.raw`
  import { test, expect } from '@playwright/test';

  test('matching descendant added during pointer movement', async ({ page }) => {
    await page.setContent('<button data-date="end">end</button>');
    await page.evaluate(() => {
      const button = document.querySelector('button');
      button.style.cssText = 'width: 100px; height: 50px;';
      button.addEventListener('mouseover', () => {
        const selection = document.createElement('span');
        selection.dataset.date = 'end';
        button.append(selection);
      }, { once: true });
      button.addEventListener('click', () => { window.clicked = true; });
    });
    const end = page.locator('[data-date="end"]');
    await expect(end).toHaveCount(1);
    await end.click();
    expect(await page.evaluate(() => window.clicked)).toBe(true);
    await expect(end).toHaveCount(2);
    await expect(end.click()).rejects.toThrow(/strict mode violation/);
  });
`, chrome));

test('blur, clear, waitForFunction and drop act as in Playwright', live, t => passesOnBothTools(t, String.raw`
  import { writeFile } from 'node:fs/promises';
  import { test, expect } from '@playwright/test';
  const quick = { timeout: 400 };

  test('blur() and clear()', async ({ page }) => {
    await page.setContent('<input id=a value=text><input id=b value=x readonly><div id=c contenteditable>words</div><input id=d value=off disabled><iframe srcdoc="<input value=in>"></iframe>');
    await page.evaluate(() => {
      window.events = [];
      for (const type of ['focus', 'blur', 'input', 'change']) document.querySelector('#a').addEventListener(type, () => events.push(type));
    });
    await page.locator('#a').focus();
    await page.locator('#a').blur();
    expect(await page.evaluate(() => [events.join(), document.activeElement.tagName])).toEqual(['focus,blur', 'BODY']);
    await page.locator('#d').blur();
    await page.locator('#a').clear();
    await page.locator('#c').clear();
    await page.frameLocator('iframe').locator('input').clear();
    await expect(page.locator('#a')).toHaveValue('');
    await expect(page.locator('#c')).toHaveText('');
    await expect(page.frameLocator('iframe').locator('input')).toHaveValue('');
    expect(await page.evaluate(() => events.includes('input'))).toBe(true);
    await expect(page.locator('#d').clear(quick)).rejects.toThrow();
    await page.locator('#d').evaluate(element => { element.disabled = false; });
    await page.locator('#d').clear();
    await expect(page.locator('input').blur(quick)).rejects.toThrow(/strict mode violation/);
    await expect(page.locator('none').blur(quick)).rejects.toThrow();
  });

  test('waitForFunction()', async ({ page }) => {
    await page.setContent('<p id=a>one</p><p id=b>two</p><iframe srcdoc="<p>in</p>"></iframe>');
    const a = page.locator('#a');
    expect(await a.waitForFunction(element => element)).toBeUndefined();
    await a.waitForFunction((element, { id }) => element.id === id, { id: 'a' });
    await a.waitForFunction(async element => { await Promise.resolve(); return window.ready = element.id === 'a'; });
    expect(await page.evaluate(() => window.ready)).toBe(true);
    await a.waitForFunction('element => element.id === "a"');
    await a.waitForFunction('window.ready');
    await page.frameLocator('iframe').locator('p').waitForFunction(element => element.ownerDocument === document && document.body.textContent === 'in');
    await a.evaluate(element => { setTimeout(() => { element.outerHTML = '<p id=a class=new>later</p>'; }, 200); });
    await a.waitForFunction(element => element.className === 'new');
    await page.evaluate(() => { setTimeout(() => document.body.append(Object.assign(document.createElement('s'), { textContent: 'x' })), 200); });
    await page.locator('s').waitForFunction(() => true);
    await expect(a.waitForFunction(() => false, null, quick)).rejects.toThrow();
    await expect(a.waitForFunction(() => { throw new Error('boo'); })).rejects.toThrow(/boo/);
    await expect(page.locator('p').waitForFunction(() => true)).rejects.toThrow(/strict mode violation/);
  });

  test('drop()', async ({ page }, testInfo) => {
    await page.setContent('<div id=yes style="width:200px;height:100px">drop</div><div id=no>no</div><iframe srcdoc="<div>in</div>"></iframe>');
    const listen = element => {
      window.seen = [];
      for (const type of ['dragenter', 'dragover', 'dragleave', 'drop']) element.addEventListener(type, async event => {
        if (element.id !== 'no') event.preventDefault();
        window.seen.push(type);
        if (type !== 'drop') return;
        const { dataTransfer: data } = event, { left, top } = element.getBoundingClientRect();
        window.at = [event.clientX - left, event.clientY - top];
        window.data = Object.fromEntries([...data.types].filter(type => type !== 'Files').map(type => [type, data.getData(type)]));
        window.files = await Promise.all([...data.files].map(async file => [file.name, file.type, await file.text()]));
      });
    };
    const yes = page.locator('#yes');
    for (const locator of [yes, page.frameLocator('iframe').locator('div')]) await locator.evaluate(listen);
    await yes.drop({ files: { name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('héllo') } });
    await page.waitForFunction(() => window.files);
    expect(await page.evaluate(() => [seen, files, data])).toEqual([['dragenter', 'dragover', 'drop'], [['a.txt', 'text/plain', 'héllo']], {}]);
    const path = testInfo.outputPath('b.json');
    await writeFile(path, '{}');
    await yes.drop({ files: [path, path], data: { 'text/plain': 'words', 'text/uri-list': 'https://example.com/' } }, { position: { x: 5, y: 7 } });
    await page.waitForFunction(() => window.files.length === 2);
    expect(await page.evaluate(() => [files[1], data, at])).toEqual([['b.json', 'application/json', '{}'], { 'text/plain': 'words', 'text/uri-list': 'https://example.com/' }, [5, 7]]);
    await page.frameLocator('iframe').locator('div').drop({ data: { 'text/plain': 'x' } });
    expect(await page.frames()[1].evaluate(() => window.data)).toEqual({ 'text/plain': 'x' });

    const no = page.locator('#no');
    await no.evaluate(listen);
    await expect(no.drop({ data: { 'text/plain': 'x' } })).rejects.toThrow('Drop target did not accept the drop');
    expect(await page.evaluate(() => seen)).toEqual(['dragenter', 'dragover', 'dragleave']);
    for (const payload of [{}, { files: [] }, { data: {} }]) await expect(yes.drop(payload)).rejects.toThrow('At least one of "files" or "data" must be provided.');
    await expect(yes.drop({ files: testInfo.outputPath('') })).rejects.toThrow('Dropping a directory is not supported');
    await yes.evaluate(element => { element.style.display = 'none'; });
    await expect(yes.drop({ data: { 'text/plain': 'x' } }, quick)).rejects.toThrow();
  });
`, chrome));

test('keyboard and locator press emit modifier key events for chords', live, t => passesOnBothTools(t, String.raw`
  import { test, expect } from '@playwright/test';

  test('modifier events surround the primary key', async ({ page }) => {
    await page.setContent('<button>Target</button>');
    await page.evaluate(() => {
      window.events = [];
      for (const type of ['keydown', 'keyup']) {
        document.addEventListener(type, event => {
          events.push([type, event.code, event.shiftKey]);
          event.preventDefault();
        });
      }
    });
    for (const press of [
      key => page.keyboard.press(key),
      key => page.locator('button').press(key),
      key => page.keyboard.press(key, { delay: 10 }),
    ]) {
      await press('Shift+Space');
      expect(await page.evaluate(() => events.splice(0))).toEqual([
        ['keydown', 'ShiftLeft', true],
        ['keydown', 'Space', true],
        ['keyup', 'Space', true],
        ['keyup', 'ShiftLeft', false],
      ]);
    }
    await page.keyboard.press('Space');
    expect(await page.evaluate(() => events.splice(0))).toEqual([
      ['keydown', 'Space', false],
      ['keyup', 'Space', false],
    ]);
  });
`, chrome));

test('dragTo(), dragAndDrop() and mouse drags act as in Playwright', live, t => passesOnBothTools(t, String.raw`
  import { test, expect } from '@playwright/test';
  const html = '<style>body{margin:0}div{width:100px;height:60px;margin:10px}</style><div id=from draggable=true>from</div><div id=to>to</div><div id=plain>plain</div>';
  const listen = () => {
    window.events = [];
    for (const type of ['mousedown', 'mousemove', 'mouseup', 'dragstart', 'dragenter', 'dragover', 'dragleave', 'drop', 'dragend']) {
      document.addEventListener(type, event => {
        if (type === 'dragstart') event.dataTransfer.setData('text/plain', 'payload');
        if (type === 'dragover' && event.target.id === 'to') event.preventDefault();
        if (type === 'drop') event.preventDefault();
        window.events.push([type, event.target.id, event.offsetX, event.offsetY, ...type === 'drop' ? [event.dataTransfer.getData('text/plain')] : []].join(' '));
      });
    }
  };
  const events = page => page.evaluate(() => events.splice(0));
  const expected = ['mousemove from 50 30', 'mousedown from 50 30', 'mousemove from -10 -10'];

  test.beforeEach(async ({ page }) => {
    await page.setContent(html);
    await page.evaluate(listen);
  });

  test('HTML drag and drop', async ({ page }) => {
    const calls = [
      () => page.locator('#from').dragTo(page.locator('#to')), () => page.dragAndDrop('#from', '#to'), () => page.mainFrame().dragAndDrop('#from', '#to', { strict: true }),
    ];
    for (const call of calls) {
      await call();
      const seen = await events(page);
      expect(seen.filter(event => !event.startsWith('mousemove'))).toEqual([
        'mousedown from 50 30', 'dragstart from 50 30', 'dragenter to 50 30', 'dragover to 50 30', 'drop to 50 30 payload', 'dragend from 50 100',
      ]);
    }
    await page.locator('#from').dragTo(page.locator('#to'), { sourcePosition: { x: 4, y: 5 }, targetPosition: { x: 7, y: 8 } });
    const seen = await events(page);
    expect(seen).toContain('mousedown from 4 5');
    expect(seen).toContain('drop to 7 8 payload');
    await page.locator('#from').dragTo(page.locator('#to'), { trial: true });
    expect((await events(page)).filter(event => !event.startsWith('mousemove'))).toEqual([]);
    await page.locator('#from').dragTo(page.locator('#to'), { steps: 5 });
    expect((await events(page)).filter(event => event.startsWith('dragover')).length).toBeGreaterThan(2);
  });

  test('a drag that is not an HTML drag sends mouse events', async ({ page }) => {
    await page.locator('#plain').dragTo(page.locator('#to'), { steps: 2 });
    expect(await events(page)).toEqual(['mousemove plain 50 30', 'mousedown plain 50 30', 'mousemove to 50 65', 'mousemove to 50 30', 'mouseup to 50 30'].map(event =>
      event === 'mousemove to 50 65' ? expect.stringMatching(/^mousemove/) : event));
    await page.evaluate(() => document.addEventListener('dragstart', event => event.preventDefault(), { once: true }));
    await page.locator('#from').dragTo(page.locator('#to'));
    expect((await events(page)).at(-1)).toBe('mouseup to 50 30');
  });

  test('errors', async ({ page }) => {
    const quick = { timeout: 400 };
    await expect(page.locator('div').dragTo(page.locator('#to'), quick)).rejects.toThrow(/strict mode violation/);
    await expect(page.locator('none').dragTo(page.locator('#to'), quick)).rejects.toThrow();
    await expect(page.locator('#plain').dragTo(page.locator('div'), quick)).rejects.toThrow(/strict mode violation/);
    await page.mouse.up();
    await page.dragAndDrop('div', 'div:nth-of-type(2)');
    await expect(page.dragAndDrop('div', '#to', { ...quick, strict: true })).rejects.toThrow(/strict mode violation/);
    await page.locator('#to').evaluate(element => { element.hidden = true; });
    await expect(page.locator('#plain').dragTo(page.locator('#to'), quick)).rejects.toThrow();
  });

  test('page.mouse drags and Escape ends the drag', async ({ page }) => {
    await page.mouse.move(60, 40);
    await page.mouse.down();
    await page.mouse.move(60, 110, { steps: 3 });
    await page.mouse.up();
    expect(await events(page)).toContain('drop to 50 30 payload');
    await page.mouse.move(60, 40);
    await page.mouse.down();
    await page.mouse.move(60, 110, { steps: 3 });
    await page.keyboard.press('Escape');
    await page.mouse.up();
    expect((await events(page)).filter(event => event.startsWith('drop'))).toEqual([]);
  });

  test('inside a frame', async ({ page }) => {
    await page.setContent('<iframe style="margin:20px;width:300px;height:300px"></iframe>');
    const frame = page.frames()[1];
    await frame.setContent(html);
    await frame.evaluate(listen);
    await frame.dragAndDrop('#from', '#to');
    expect(await frame.evaluate(() => events)).toContain('drop to 50 30 payload');
    await page.frameLocator('iframe').locator('#from').dragTo(page.frameLocator('iframe').locator('#to'), { targetPosition: { x: 3, y: 4 } });
    expect(await frame.evaluate(() => events)).toContain('drop to 3 4 payload');
  });
`, chrome));
