import { test } from 'node:test';
import { passesOnBothTools } from './fixtures/both-tools.js';

const chrome = process.env.BLOODWRIGHT_TEST_CHROME;
const live = { skip: !chrome && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 90_000 };

test('every selector engine finds the same elements as in Playwright', live, t => passesOnBothTools(t, `
  import assert from 'node:assert/strict';
  import { test } from '@playwright/test';
  const html = '<style>body{margin:0}.box{position:absolute;width:40px;height:20px}</style>'
    + '<main id=main><section id=s1 data-testid=first><h2 id=h1>Alpha</h2><button id=b1 aria-pressed=true>Save</button>'
    + '<button id=b2 disabled>Save all</button><p id=p1>Hello <b id=bold>big</b> world</p></section>'
    + '<section id=s2 data-testid=second data-test-id=old data-test=older><h3 id=h2>Beta</h3><button id=b3 hidden>Save</button>'
    + '<input id=c1 type=checkbox checked aria-label=Agree><input id=c2 type=checkbox aria-label=Decline>'
    + '<button id=b4 aria-expanded=true aria-describedby=p1>More</button><ul id=list><li id=l1>One<li id=l2>Two<li id=l3>Three</ul></section>'
    + '<x-card id=card><p id=slotted>slotted</p></x-card></main>'
    + '<div id=left class=box style="left:300px;top:400px">L</div><div id=right class=box style="left:400px;top:400px">R</div>'
    + '<div id=low class=box style="left:300px;top:500px">B</div>'
    + '<script>card.attachShadow({mode:"open"}).innerHTML="<span id=inner>Deep <i id=deep>shadow</i></span><slot></slot>"</script>';
  const expected = {
    'button:visible': 'b1 b2 b4', ':nth-match(button, 2)': 'b2', ':nth-match(li, 3)': 'l3',
    '.box:right-of(#left)': 'right', '.box:left-of(#right)': 'left low', '.box:above(#low)': 'left right', '.box:below(#left)': 'low',
    '.box:near(#left, 80)': 'right low', '#right:right-of(#left, 10)': '',
    'xpath=//button': 'b1 b2 b3 b4', '//li[2]': 'l2', '(//li)[last()]': 'l3', 'id=l2 >> ..': 'list', '#l2 >> xpath=following-sibling::li': 'l3',
    '#s1 >> button': 'b1 b2', '#s1 >> text=save': 'b1 b2', 'css=#s2 >> css=button >> visible=true': 'b4', 'section >> nth=1 >> li >> nth=-1': 'l3',
    'li >> nth=0': 'l1', 'li >> nth=-1': 'l3', 'li >> nth=9': '', 'button >> visible=false': 'b3',
    'id=p1': 'p1', 'data-testid=second': 's2', 'data-test-id=old': 's2', 'data-test=older': 's2',
    'role=button': 'b1 b2 b4', 'role=button[name="Save"]': 'b1', 'role=button[name="save" i]': 'b1', 'role=button[name=/^save/i]': 'b1 b2',
    'role=button[pressed]': 'b1', 'role=button[pressed=false]': 'b2 b4', 'role=button[disabled]': 'b2', 'role=button[expanded=true]': 'b4',
    'role=button[include-hidden]': 'b1 b2 b3 b4', 'role=checkbox[checked]': 'c1', 'role=checkbox[checked=false]': 'c2',
    'role=heading[level=3]': 'h2', 'role=button[description="Hello big world"]': 'b4',
    '*css=section >> li': 's2', '*css=section >> text=Alpha': 's1', 'main >> *css=button >> visible=true': 'b1 b2 b4',
    'section >> internal:has="li"': 's2', 'section >> internal:has-not="li"': 's1', 'section >> internal:has-text="beta"i': 's2',
    'button >> internal:and="[disabled]"': 'b2', '#l1 >> internal:or="#b1"': 'b1 l1', 'main >> internal:chain="li >> nth=1"': 'l2',
    'button, li': 'b1 b2 b3 b4 l1 l2 l3', 'li, button': 'b1 b2 b3 b4 l1 l2 l3', '#l1, #l1': 'l1',
    'text=hello big': 'p1', 'text="One"': 'l1', '"Two"': 'l2', 'text=/^T/': 'l2 l3', 'p:has-text("big") b': 'bold', 'h2:has-text("Alpha") + button': 'b1',
    'button:text("save")': 'b1 b2 b3', 'button:text-is("Save")': 'b1 b3', 'button:text-matches("^save$", "i")': 'b1 b3',
    'section:has(li)': 's2', 'section:not(:has(li)) > button': 'b1 b2', ':is(h2, h3)': 'h1 h2', 'section:has(> h3)': 's2',
    'x-card i': 'deep', 'main i': 'deep', 'span > i': 'deep', 'x-card:has(i)': 'card', 'css:light=x-card i': '', 'text:light=shadow': '', 'text=shadow': 'deep',
  };
  const ids = (page, selector) => page.locator(selector).evaluateAll(elements => elements.map(el => el.id).join(' '));
  test('engines', async ({ page }) => {
    await page.setContent(html);
    const actual = {};
    for (const selector of Object.keys(expected)) {
      actual[selector] = await ids(page, selector);
      assert.equal(await page.locator(selector).count(), actual[selector] ? actual[selector].split(' ').length : 0, selector);
    }
    assert.deepEqual(actual, expected);
  });
  test('CSS stays inside its root', async ({ page }) => {
    await page.setContent(html);
    assert.equal(await page.locator('#s1').locator('main button').count(), 0);
    assert.equal(await page.locator('#s1').locator('section > button').count(), 0);
    assert.equal(await page.locator('#s1').locator(':scope > button').count(), 2);
    assert.equal(await page.locator('#s1').locator('button').count(), 2);
  });
  test('engines work for actions, chaining and frames', async ({ page }) => {
    await page.setContent('<iframe srcdoc="<button onclick=this.textContent=1>a</button><button onclick=this.textContent=2>b</button>"></iframe>'
      + '<button onclick="this.textContent=3">c</button><ul><li>x<li>y</ul>');
    await page.click('button >> visible=true');
    assert.equal(await page.textContent('//button'), '3');
    const frame = page.frameLocator('xpath=//iframe');
    await frame.locator('xpath=//button >> nth=1').click();
    assert.equal(await frame.locator('role=button[name="2"]').count(), 1);
    assert.equal(await page.locator('iframe >> internal:control=enter-frame >> text=a').count(), 1);
    assert.equal(await frame.locator('button:right-of(:text("a"))').innerText(), '2');
    assert.equal(await page.locator('ul').locator('xpath=li').nth(1).innerText(), 'y');
    assert.equal(await page.locator('ul').locator('..').evaluate(el => el.localName), 'body');
    assert.equal(await page.textContent('*css=ul >> text=y'), 'xy');
  });
  test('engines survive navigation', async ({ page }) => {
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html', headers: { 'content-security-policy': "script-src 'none'" },
      body: '<button>' + new URL(route.request().url()).pathname + '</button>' }));
    for (const path of ['/a', '/b']) {
      await page.goto('http://selectors.test' + path);
      assert.equal(await page.locator('button:visible').innerText(), path);
      assert.equal(await page.locator('//button').evaluate(el => el.textContent), path);
    }
  });
  test('bad selectors fail when used', async ({ page }) => {
    for (const [selector, message] of Object.entries({
      'li >> right-of="ul"': /Unknown engine "right-of"/, '*=ul': /Unknown engine ""/, 'iframe >> internal:control=enter-frame': /cannot end with entering frame/,
      '*css=iframe >> internal:control=enter-frame >> a': /Can not capture the selector before diving into the frame/, 'foo=bar': /Unknown engine "foo" while parsing selector foo=bar/, 'div[': /while parsing css selector/,
      '*css=a >> *css=b': /Only one of the selectors can capture/, 'internal:has="a"': /selector cannot be first/,
      '*css=ul >> li >> nth=0': /n-th element in a request with the capture/, 'role=button[bogus=1]': /Unknown attribute "bogus"/,
    })) {
      const locator = page.locator(selector);
      await assert.rejects(locator.count(), message, selector);
      await assert.rejects(locator.click({ timeout: 1000 }), message, selector);
    }
    await page.setContent('<p id=p>1</p>');
    await assert.rejects(page.textContent('id:light=p'), /"id:light" selector is not supported/);
  });
`, chrome));

test('test IDs and custom engines work as in Playwright', live, t => passesOnBothTools(t, `
  import assert from 'node:assert/strict';
  import { selectors, test } from '@playwright/test';
  const html = '<p data-testid=one>1</p><p data-testid=two>2</p><p data-qa=one>3</p><p data-testid="a&quot;b">4</p>'
    + '<iframe srcdoc="<b data-testid=framed>5</b>"></iframe>';
  test.beforeAll(async () => {
    const byTag = () => ({ query: (root, tag) => root.querySelector(tag), queryAll: (root, tag) => [...root.querySelectorAll(tag)] });
    await selectors.register('tag', byTag);
    await selectors.register('literal', '{ queryAll(root, tag) { return root.querySelectorAll(tag); } }');
    await selectors.register('main-world', { content: '({ queryAll: root => window.answer === 42 ? [...root.querySelectorAll("p")] : [] })' });
    await selectors.register('isolated', '({ queryAll: root => window.answer === undefined ? [...root.querySelectorAll("p")] : [] })', { contentScript: true });
  });
  test('getByTestId', async ({ page }) => {
    await page.setContent(html);
    assert.equal(await page.getByTestId('one').textContent(), '1');
    assert.equal(await page.getByTestId('ONE').count(), 0);
    assert.equal(await page.getByTestId('a"b').textContent(), '4');
    assert.equal(await page.getByTestId(/^(one|two)$/).count(), 2);
    assert.equal(await page.getByTestId(/^ONE$/i).count(), 1);
    assert.equal(await page.locator('body').getByTestId(/o/g).count(), 2);
    assert.equal(await page.frameLocator('iframe').getByTestId(/^fra/).textContent(), '5');
  });
  test('setTestIdAttribute', async ({ page }) => {
    await page.setContent(html);
    const before = page.getByTestId('one');
    selectors.setTestIdAttribute('data-qa');
    assert.equal(await page.getByTestId('one').textContent(), '3');
    assert.equal(await before.textContent(), '1');
    selectors.setTestIdAttribute('data-qa,data-testid');
    assert.equal(await page.getByTestId('one').count(), 2);
  });
  test('the attribute resets for the next test', async ({ page }) => {
    await page.setContent(html);
    assert.equal(await page.getByTestId('one').textContent(), '1');
  });
  test.describe('testIdAttribute', () => {
    test.use({ testIdAttribute: 'data-qa' });
    test('applies', async ({ page }) => {
      await page.setContent(html);
      assert.equal(await page.getByTestId('one').textContent(), '3');
    });
  });
  test('register', async ({ page }) => {
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: html + '<script>answer = 42</script>' }));
    await page.goto('http://selectors.test/');
    assert.equal(await page.locator('tag=p').count(), 4);
    assert.equal(await page.locator('body >> tag=p >> nth=1').textContent(), '2');
    assert.equal(await page.textContent('tag=p'), '1');
    assert.equal(await page.textContent('literal=p >> nth=1'), '2');
    assert.equal(await page.frameLocator('iframe').locator('tag=b').textContent(), '5');
    assert.equal(await page.locator('main-world=').count(), 4);
    assert.equal(await page.locator('isolated=').count(), 4);
    await selectors.register('late', () => ({ queryAll: root => [...root.querySelectorAll('iframe')] }));
    await page.reload();
    assert.equal(await page.locator('late=x').count(), 1);
    await assert.rejects(selectors.register('tag', '({})'), /"tag" selector engine has been already registered/);
    await assert.rejects(selectors.register('$', '({})'), /Selector engine name may only contain/);
    await assert.rejects(selectors.register('css', '({})'), /"css" is a predefined selector engine/);
  });
`, chrome));

test('testIdAttribute and strictSelectors apply from the config', live, t => passesOnBothTools(t, `
  import assert from 'node:assert/strict';
  import { test } from '@playwright/test';
  test('config', async ({ page }) => {
    await page.setContent('<p data-testid=one>1</p><p data-qa=one>2</p>');
    assert.equal(await page.getByTestId('one').textContent(), '2');
    await assert.rejects(page.textContent('p'), /strict mode violation/);
  });
`, chrome, { testIdAttribute: 'data-qa', contextOptions: { strictSelectors: true } }));

test('selector engines work from a Frame as in Playwright', live, t => passesOnBothTools(t, `
  import assert from 'node:assert/strict';
  import { test } from '@playwright/test';
  test('frame', async ({ page }) => {
    await page.setContent('<iframe srcdoc="<ul><li>a</li><li id=b>b</li></ul>"></iframe>');
    await page.locator('iframe').contentFrame().locator('#b').waitFor();
    const frame = page.frames()[1];
    for (const selector of ['xpath=//li[2]', 'ul >> li >> nth=1', 'li:nth-match(li, 2)', 'role=listitem >> text=b']) {
      assert.equal(await frame.locator(selector).textContent(), 'b', selector);
    }
    await assert.rejects(frame.locator('internal:control=enter-frame >> li').textContent(), /Selector cannot start with entering frame/);
  });
`, chrome));
