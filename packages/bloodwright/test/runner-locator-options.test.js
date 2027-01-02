import { test } from 'node:test';
import { passesOnBothTools } from './fixtures/both-tools.js';

const chrome = process.env.BLOODWRIGHT_TEST_CHROME;
const live = { skip: !chrome && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 90_000 };

test('locator, filter and getByRole options select what Playwright selects', live, t => passesOnBothTools(t, `
  import { test, expect } from '@playwright/test';
  const rows = '<ul><li id=a>Apple <button>Buy</button></li><li id=b>Banana <i class=sold>sold out</i></li>'
    + '<li id=c hidden>Cherry <button>Buy</button></li><li id=d>Apple pie <span><button>Sell</button></span></li></ul>';
  const roles = '<input type=checkbox id=on checked><input type=checkbox id=off><div role=checkbox aria-checked=mixed id=mixed></div>'
    + '<button id=dis disabled>x</button><fieldset disabled><button id=indis>x</button></fieldset><div aria-disabled=true><button id=aria>x</button></div>'
    + '<button id=open aria-expanded=true>x</button><button id=shut aria-expanded=false>x</button>'
    + '<button id=down aria-pressed=true>x</button><button id=up aria-pressed=false>x</button><button id=half aria-pressed=mixed>x</button>'
    + '<div role=tablist><div role=tab id=t1 aria-selected=true>T</div><div role=tab id=t2>T</div></div><select><option id=o1>1<option id=o2>2</select>'
    + '<button id=desc aria-description="Saves &quot;all&quot; the file">x</button><button id=title title="Saves the FILE">x</button>'
    + '<button id=hid style="display:none" aria-pressed=true>x</button><h2 id=h2>Same</h2><h3 id=h3>Same</h3>';
  const ids = locator => locator.evaluateAll(nodes => nodes.map(node => node.id).join());

  test('filters', async ({ page }) => {
    await page.setContent(rows);
    const li = page.locator('li');
    for (const [options, expected] of [
      [{ has: page.getByRole('button') }, 'a,d'],
      [{ has: page.locator('button') }, 'a,c,d'],
      [{ has: page.locator('li > button') }, ''],
      [{ has: page.locator('ul button') }, ''],
      [{ has: page.locator(':scope > span') }, 'd'],
      [{ has: page.getByText('Buy') }, 'a,c'],
      [{ has: page.locator('li') }, ''],
      [{ has: page.locator('span').filter({ has: page.locator('button', { hasText: 'Sell' }) }) }, 'd'],
      [{ has: page.locator('i').or(page.locator('span')) }, 'b,d'],
      [{ has: page.locator('button').first() }, 'a,c,d'],
      [{ has: page.locator('button').nth(1) }, ''],
      [{ hasNot: page.locator('button') }, 'b'],
      [{ hasNot: page.locator('.sold'), hasText: 'apple' }, 'a,d'],
      [{ hasText: /^Apple/, hasNotText: 'pie' }, 'a'],
      [{ hasNotText: /apple/i }, 'b,c'],
      [{ hasText: '', hasNotText: '' }, 'a,b,c,d'],
      [{ visible: true }, 'a,b,d'],
      [{ visible: false }, 'c'],
      [{ visible: false, has: page.locator('i') }, ''],
      [{}, 'a,b,c,d'],
    ]) {
      expect(await ids(li.filter(options))).toBe(expected);
      expect(await ids(page.locator('li', options))).toBe(expected);
      expect(await ids(page.locator('ul').locator('li', options))).toBe(expected);
    }
    expect(await ids(li.filter())).toBe('a,b,c,d');
    expect(await ids(li.and(page.locator('#b, #c, ul')))).toBe('b,c');
    expect(await ids(page.locator('ul').locator(page.locator('li', { has: page.locator('i') })))).toBe('b');
    await expect(li.filter({ has: page.locator('i') })).toHaveText('Banana sold out');
    await li.filter({ hasNotText: 'pie', has: page.getByRole('button') }).getByRole('button').click();
  });

  test('text filters preserve whitespace for regular expressions', async ({ page }) => {
    await page.setContent('<p id=spaced>  Apple   pie  </p><p id=plain>Apple pie</p><p id=empty></p>');
    for (const [options, expected] of [
      [{ hasText: /^  Apple   pie  $/ }, 'spaced'],
      [{ hasText: /^Apple pie$/ }, 'plain'],
      [{ hasNotText: /^  Apple   pie  $/ }, 'plain,empty'],
      [{ hasText: /^$/ }, 'empty'],
      [{ hasText: 'apple pie' }, 'spaced,plain'],
      [{ hasNotText: 'apple pie' }, 'empty'],
    ]) {
      expect(await ids(page.locator('p').filter(options))).toBe(expected);
      expect(await ids(page.locator('p', options))).toBe(expected);
    }
  });

  test.describe('locateOnlyVisible', () => {
    test.use({ locateOnlyVisible: true });
    test('explicit visibility takes precedence over the default', async ({ page }) => {
      await page.setContent('<ul><li id=a>Apple</li><li id=b hidden>Banana</li><li id=c hidden>Cherry</li></ul>');
      const li = page.locator('li');
      expect(await ids(li)).toBe('a');
      expect(await ids(li.filter({ visible: true }))).toBe('a');
      for (const hidden of [
        li.filter({ visible: false }),
        page.locator('li', { visible: false }),
        page.locator('ul').locator('li', { visible: false }),
        page.locator('li >> visible=false'),
      ]) {
        expect(await ids(hidden)).toBe('b,c');
        expect(await ids(hidden.first())).toBe('b');
        expect(await ids(hidden.nth(2))).toBe('');
      }
    });
  });

  test('implicit roles and names', async ({ page }) => {
    await page.setContent('<details open><summary id=sum>More</summary><p id=p>text</p></details><strong id=strong>s</strong><em id=em>e</em>'
      + '<table><thead id=head><tr><th id=th scope=row>h</th></tr></thead></table><input type=password id=pw><input type=image id=img alt=Go>'
      + '<button id=none role=none>x</button><div id=two role="bogus button">x</div><button id=slot><svg><title>Close</title></svg></button>'
      + '<button id=wrapped> Save <b>all</b><span hidden>later</span> </button><code id=code>c</code>');
    for (const [role, options, expected] of [
      ['button', {}, 'img,none,two,slot,wrapped'], ['paragraph', {}, 'p'], ['strong', {}, 'strong'], ['emphasis', {}, 'em'], ['code', {}, 'code'],
      ['rowgroup', {}, 'head'], ['rowheader', {}, 'th'], ['textbox', {}, 'pw'], ['button', { name: 'Close' }, 'slot'],
      ['button', { name: 'Save all', exact: true }, 'wrapped'], ['button', { name: 'later' }, ''], ['button', { name: 'Go' }, 'img'],
      ['button', { includeHidden: true }, 'img,none,two,slot,wrapped'],
    ]) expect([role, options, await ids(page.getByRole(role, options))]).toEqual([role, options, expected]);
  });

  test('role states', async ({ page }) => {
    await page.setContent(roles);
    for (const [role, options, expected] of [
      ['checkbox', { checked: true }, 'on'], ['checkbox', { checked: false }, 'off'],
      ['button', { disabled: true }, 'dis,indis,aria'], ['button', { disabled: false, expanded: true }, 'open'],
      ['button', { expanded: false }, 'shut'], ['button', { pressed: true }, 'down'], ['button', { pressed: false, includeHidden: true }, undefined],
      ['button', { pressed: true, includeHidden: true }, 'down,hid'],
      ['tab', { selected: true }, 't1'], ['tab', { selected: false }, 't2'], ['option', { selected: true }, 'o1'], ['option', { selected: false }, 'o2'],
      ['button', { description: 'saves the' }, 'title'], ['button', { description: 'Saves the FILE', exact: true }, 'title'],
      ['button', { description: 'Saves the file', exact: true }, ''], ['button', { description: 'Saves "all" the' }, 'desc'],
      ['button', { description: /^saves/i, name: 'X' }, 'desc,title'],
      ['heading', { level: 3 }, 'h3'], ['heading', { level: 2, name: 'same' }, 'h2'],
    ]) {
      const found = await ids(page.getByRole(role, options));
      if (expected === undefined) expect(found).toContain('up');
      else expect([role, options, found]).toEqual([role, options, expected]);
    }
    await expect(page.getByRole('heading', { checked: true }).count()).rejects.toThrow(/"checked" attribute is only supported/);
  });

  test('frames', async ({ page }) => {
    await page.setContent('<iframe srcdoc="' + rows + '"></iframe>');
    await expect(page.frameLocator('iframe').locator('#d')).toBeVisible();
    const frame = page.frameLocator('iframe');
    expect(await ids(frame.locator('li', { has: page.locator('i') }))).toBe('b');
    expect(await ids(frame.locator('li').filter({ visible: false }))).toBe('c');
  });

  test('locators that cannot be combined', async ({ page, context }) => {
    await page.setContent(rows);
    const other = await context.newPage();
    expect(() => page.locator('li', { has: other.locator('i') })).toThrow('Inner "has" locator must belong to the same frame.');
    expect(() => page.locator('li', { hasNot: other.locator('i') })).toThrow('Inner "hasNot" locator must belong to the same frame.');
    expect(() => page.locator('li').and(other.locator('i'))).toThrow('Locators must belong to the same frame.');
    await expect(page.locator('li', { has: page.frameLocator('iframe').locator('i') }).count()).rejects.toThrow(/not allowed inside composite locators/);
  });
`, chrome));
