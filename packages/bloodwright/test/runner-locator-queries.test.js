import { test } from 'node:test';
import { passesOnBothTools } from './fixtures/both-tools.js';

const chrome = process.env.BLOODWRIGHT_TEST_CHROME;
const live = { skip: !chrome && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 90_000 };

test('locator queries find and print what Playwright does', live, t => passesOnBothTools(t, String.raw`
  import { inspect } from 'node:util';
  import { test, expect } from '@playwright/test';
  const ids = locator => locator.evaluateAll(nodes => nodes.map(node => node.id).join());

  test('getByAltText, getByTitle and getByPlaceholder', async ({ page }) => {
    const html = '<div id=root title=Outer><img id=a alt="Blue  Sky"><img id=b alt="blue"><img id=c alt><p id=d title="Say &quot;hi&quot;">x</p>'
      + '<p id=e title="it\'s [a] \\ b >> c">y</p><input id=f placeholder="Your  name" title="your name"><p id=s></p></div>';
    await page.setContent(html + '<iframe></iframe>');
    await page.evaluate(html => {
      document.querySelector('#s').attachShadow({ mode: 'open' }).innerHTML = '<img id=g alt="in shadow">';
      const inner = document.querySelector('iframe').contentDocument;
      inner.body.innerHTML = html;
      inner.querySelector('#s').attachShadow({ mode: 'open' }).innerHTML = '<img id=g alt="in shadow">';
    }, html);
    for (const root of [page, page.mainFrame(), page.locator('#root'), page.frameLocator('iframe'), page.frames()[1]]) {
      for (const [method, text, options, expected] of [
        ['getByAltText', 'blue', {}, 'a,b'], ['getByAltText', 'blue', { exact: true }, 'b'], ['getByAltText', 'Blue Sky', {}, ''],
        ['getByAltText', 'Blue  Sky', { exact: true }, 'a'], ['getByAltText', /SKY$/i, {}, 'a'], ['getByAltText', /^$/, {}, 'c'],
        ['getByAltText', '', {}, 'a,b,c,g'], ['getByAltText', 'shadow', undefined, 'g'],
        ['getByTitle', 'say "HI"', {}, 'd'], ['getByTitle', "it's [a] \\ b >> c", { exact: true }, 'e'], ['getByTitle', /"hi"|>>/, {}, 'd,e'],
        ['getByPlaceholder', 'your name', {}, ''], ['getByPlaceholder', 'your  NAME', {}, 'f'], ['getByPlaceholder', 'Your  name', { exact: true }, 'f'],
      ]) expect([method, String(text), await ids(root[method](text, options))]).toEqual([method, String(text), expected]);
    }
    expect(await ids(page.getByTitle('outer'))).toBe('root');
    expect(await page.locator('#root').getByTitle('outer').count()).toBe(0);
    await page.getByTitle('your name').fill('Ada');
    await expect(page.getByTitle('your name')).toHaveValue('Ada');
  });

  test('locator helpers', async ({ page }) => {
    await page.setContent('<main><p id=a>one <b hidden>bold</b></p><p id=b hidden>two</p></main><p id=c>three</p><input type=button value=Go>');
    const p = page.locator('p'), main = page.locator('main');
    expect(p.page()).toBe(page);
    expect(page.mainFrame().locator('p').page()).toBe(page);
    expect(await ids(p.visible())).toBe('a,c');
    expect(await ids(p.within(main))).toBe('a,b');
    expect(await p.allInnerTexts()).toEqual(['one', 'two', 'three']);
    expect(await p.allTextContents()).toEqual(['one bold', 'two', 'three']);
    expect(await page.locator('input').allTextContents()).toEqual(['']);
    expect(await page.locator('input').textContent()).toBe('');
    expect(await page.locator('none').allInnerTexts()).toEqual([]);

    const named = p.describe('a paragraph');
    expect([named.description(), String(named), inspect(named), await named.count()]).toEqual(['a paragraph', 'a paragraph', 'a paragraph', 3]);
    expect([p.description(), named.first().description(), p.describe('').description()]).toEqual([null, null, null]);
    expect([String(named.first()), String(main.filter({ has: named })), String(p.describe(''))])
      .toEqual(["locator('p').first()", "locator('main').filter({ has: locator('p') })", "locator('p')"]);
    for (const [locator, code] of [
      [p.visible(), "locator('p').visible()"], [p.within(main), "locator('main').locator(locator('p'))"],
      [page.getByAltText('Logo', { exact: true }), "getByAltText('Logo', { exact: true })"], [page.getByTitle(/it's/i), "getByTitle(/it's/i)"],
      [page.mainFrame().getByTitle('a'), "getByTitle('a')"], [page.frameLocator('#f').getByTitle('a'), "locator('#f').contentFrame().getByTitle('a')"],
      [page.frameLocator('#f').locator(page.locator('b')), "locator('#f').contentFrame().locator('b')"],
      [page.frameLocator().getByText('a').first(), "frameLocator().getByText('a').first()"],
    ]) expect(String(locator)).toBe(code);
  });

  test('normalize()', async ({ page }) => {
    await page.setContent('<p>one</p><p data-testid=two>two</p><button>Save</button><iframe id=f srcdoc="<button>Inner</button>"></iframe>');
    await page.frameLocator('#f').locator('button').waitFor();
    for (const [locator, code] of [
      [page.locator('p'), "getByText('one')"], [page.locator('p').last(), "getByTestId('two')"], [page.locator('body > button'), "getByRole('button', { name: 'Save' })"],
      [page.frameLocator('#f').locator('button'), 'locator(\'[id="f"]\').contentFrame().getByRole(\'button\', { name: \'Inner\' })'],
    ]) {
      const normalized = await locator.normalize();
      expect(String(normalized)).toBe(code);
      expect(await normalized.textContent()).toBe(await locator.first().textContent());
    }
    await expect(page.locator('none').normalize()).rejects.toThrow('No element matching none');
  });
`, chrome));

test('locators in frames resolve as in Playwright', live, t => passesOnBothTools(t, `
  import { test, expect } from '@playwright/test';
  const quick = { timeout: 500 };

  test.beforeEach(async ({ page }) => {
    await page.setContent('<main><p>top</p></main><iframe id=a srcdoc="<p>one</p><b>x</b><iframe srcdoc=\\'<i>deep</i><u>1</u>\\'></iframe>"></iframe>'
      + '<iframe id=b srcdoc="<p>two</p><u>2</u>"></iframe>');
    await page.frameLocator('#a').frameLocator('iframe').locator('u').waitFor();
    await page.frameLocator('#b').locator('u').waitFor();
  });

  test('frameLocator() with no selector looks in every frame', async ({ page }) => {
    const any = page.frameLocator();
    for (const [locator, text] of [
      [any.locator('i'), 'deep'], [any.locator('b'), 'x'], [any.locator('main p'), 'top'], [any.getByText('two'), 'two'],
      [any.locator('p', { hasText: 'two', hasNot: page.locator('b') }), 'two'], [any.frameLocator('#b').locator('u'), '2'],
      [any.locator('#a').contentFrame().locator('p'), 'one'], [any.locator('p:has-text("one")').or(page.locator('b')).first(), 'one'],
      [page.frames().find(frame => frame.parentFrame() && frame.childFrames().length).frameLocator().locator('u'), '1'],
      [page.locator('internal:control=any-frame >> i'), 'deep'],
    ]) expect(await locator.textContent(quick)).toBe(text);
    await any.locator('i').evaluate(element => element.addEventListener('click', () => { element.textContent = 'clicked'; }));
    await any.locator('i').click();
    await expect(any.locator('i')).toHaveText('clicked');
    expect(await (await any.locator('i').elementHandle()).ownerFrame()).toBe(page.frames().find(frame => frame.parentFrame()?.parentFrame()));
    expect([await any.locator('s').count(), await any.locator('s').isVisible(), await any.locator('s').allTextContents()]).toEqual([0, false, []]);
    for (const call of [any.locator('p').count(), any.locator('p').first().textContent(quick), any.locator('p').isVisible(), any.locator('p').click(quick)]) {
      await expect(call).rejects.toThrow('frameLocator() matched elements in multiple frames.');
    }
    for (const method of ['first', 'last', 'nth']) expect(() => any[method](0)).toThrow('Selecting the nth frame is not allowed on frameLocator().');
    await expect(any.owner().count()).rejects.toThrow('Selector cannot be empty after frameLocator()');
    await expect(page.locator('i').or(any.locator('i')).count()).rejects.toThrow('frameLocator() is not allowed inside composite locators');
    await page.evaluate(() => { setTimeout(() => { document.querySelector('#b').srcdoc = '<s>late</s>'; }, 200); });
    await expect(any.locator('s')).toHaveText('late');
  });

  test('frameLocator() stays inside the element of a handle', async ({ page }) => {
    await page.evaluate(() => { document.querySelector('main').append(document.querySelector('#b')); });
    await page.frameLocator('#b').locator('u').waitFor();
    const main = await page.$('main');
    const texts = async selector => Promise.all((await main.$$('internal:control=any-frame >> ' + selector)).map(element => element.textContent()));
    expect([await texts('u'), await texts('b'), await texts('iframe >> internal:control=enter-frame >> u')]).toEqual([['2'], [], ['2']]);
    await expect(texts('p')).rejects.toThrow('frameLocator() matched elements in multiple frames.');
  });

  test('innerText() needs an HTML element', async ({ page }) => {
    await page.setContent('<svg>text</svg>');
    await expect(page.locator('svg').innerText()).rejects.toThrow('Node is not an HTMLElement');
    expect(await page.locator('svg').allInnerTexts()).toEqual([undefined]);
  });

  test('a frame locator stands for one frame', async ({ page }) => {
    const frames = page.frameLocator('iframe');
    expect([await frames.locator('p').count(), await frames.locator('p').allTextContents()]).toEqual([1, ['one']]);
    await expect(frames.locator('p')).toHaveText(['one']);
    await expect(frames.locator('b').textContent(quick)).rejects.toThrow(/strict mode violation/);
    await expect(frames.locator('b').isVisible()).rejects.toThrow(/strict mode violation/);
    await expect(page.frameLocator('main').locator('p').count()).rejects.toThrow(/<iframe> was expected/);
  });

  test('locators of one frame combine inside it', async ({ page }) => {
    const frame = page.frameLocator('#a'), child = page.frames().find(frame => frame.parentFrame() && frame.childFrames().length);
    expect(await frame.locator('body', { has: frame.locator('b') }).count()).toBe(1);
    expect(await frame.locator('b').or(frame.locator('p')).count()).toBe(2);
    expect(await frame.locator('b').or(page.locator('p')).count()).toBe(2);
    expect(await frame.locator('p').and(frame.getByText('one')).count()).toBe(1);
    expect(await frame.locator(page.frameLocator('iframe').locator('i')).textContent()).toBe('deep');
    expect(await child.locator('body', { has: child.locator('b'), hasNot: child.locator('s') }).count()).toBe(1);
    expect(await child.locator('b').or(child.locator('p')).count()).toBe(2);
    expect(await child.locator('body').locator(child.locator('b')).count()).toBe(1);
    expect(await child.frameLocator('iframe').locator('i').or(child.frameLocator('iframe').locator('u')).count()).toBe(2);
    expect(() => child.locator('body', { has: page.locator('b') })).toThrow('Inner "has" locator must belong to the same frame.');
    expect(() => page.locator('b').or(child.locator('b'))).toThrow('Locators must belong to the same frame.');
    await expect(page.locator('i').or(frame.locator('i')).count()).rejects.toThrow('Frame locators are not allowed inside composite locators');
  });
`, chrome));
