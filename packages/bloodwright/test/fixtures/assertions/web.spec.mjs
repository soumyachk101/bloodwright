import { createServer } from 'node:http';
import { expect as base, test } from '@playwright/test';
import { outcome } from './record.mjs';

const expect = base.configure({ timeout: 250 });

const html = `<!doctype html><title>  Web   page </title>
<style>.tip::before { content: "star"; color: rgb(1, 2, 3); } #css { color: rgb(255, 0, 0); --gap: 4px; }</style>
<h1 id="heading" class="big  title">Hello <b>World</b></h1>
<ul><li class="item one">First</li><li class="item two">Second</li><li class="item three">Third</li></ul>
<div id="inner">Shown<span style="display:none"> secret</span><br>line</div>
<div id="css" class="tip">css</div>
<input id="name" value="Ada" aria-describedby="hint" placeholder="Your name" required aria-invalid="true" aria-errormessage="problem">
<span id="hint">Use your <i>full</i> name</span><span id="problem">Name is  wrong</span>
<label>Agree <input id="agree" type="checkbox" checked></label><input id="off" type="checkbox">
<div id="mixed" role="checkbox" aria-checked="mixed" aria-label="Some">mixed</div>
<button id="save" aria-label="Save file" disabled>S</button><button id="go">Go</button>
<div aria-disabled="true"><button id="nested">Nested</button></div>
<fieldset disabled><legend><input id="legend"></legend><input id="fieldset"></fieldset>
<select><optgroup disabled><option id="grouped">A</option></optgroup></select>
<input id="readonly" readonly value="r"><div id="editable" contenteditable>edit</div>
<select id="many" multiple><option value="r" selected>Red</option><option value="g" selected>Green</option><option value="b">Blue</option></select>
<label id="label">Pick <select id="single"><option>one</option><option selected>two</option></select></label>
<div id="empty"> </div><div id="hidden" style="display:none">hidden</div><div id="contents" style="display:contents">contents</div>
<div id="offscreen" style="position:absolute;top:5000px">far</div><a id="link" href="/Path">link</a>
<div id="attr" data-state="Open" data-blank="">attr</div><svg id="svg" role="img"><title>Chart</title></svg>`;

test.beforeEach(async ({ page }) => {
  await page.setContent(html);
  await page.evaluate(() => {
    const heading = document.querySelector('#heading');
    heading.custom = { list: [1, { deep: 'x' }], flag: true };
    heading.missing = null;
  });
});

// Each matcher is recorded in the direct and the negated form, so one of the two shows its failure message.
async function both(name, actual, matcher, ...args) {
  await outcome(name, () => expect(actual)[matcher](...args));
  await outcome('not ' + name, () => expect(actual).not[matcher](...args));
}

test('element states', async ({ page }) => {
  const states = {
    toBeAttached: [['#heading'], ['#none'], ['#heading', { attached: false }], ['#none', { attached: false }]],
    toBeVisible: [['#heading'], ['#hidden'], ['#none'], ['#contents'], ['#empty'], ['#heading', { visible: false }], ['#hidden', { visible: false }],
      ['#none', { visible: false }]],
    toBeHidden: [['#heading'], ['#hidden'], ['#none']],
    toBeEnabled: [['#go'], ['#save'], ['#nested'], ['#fieldset'], ['#heading'], ['#none'], ['#go', { enabled: false }], ['#save', { enabled: false }]],
    toBeDisabled: [['#go'], ['#save'], ['#nested'], ['#fieldset'], ['#legend'], ['#grouped'], ['#none']],
    toBeEditable: [['#name'], ['#readonly'], ['#save'], ['#editable'], ['#heading'], ['#none'], ['#name', { editable: false }], ['#readonly', { editable: false }]],
    toBeEmpty: [['#empty'], ['#heading'], ['#name'], ['#off'], ['#none']],
    toBeFocused: [['#name'], ['#none']],
    toBeChecked: [['#agree'], ['#off'], ['#mixed'], ['#heading'], ['#none'], ['label:has(#agree)'], ['#off', { checked: false }], ['#agree', { checked: false }],
      ['#mixed', { indeterminate: true }], ['#agree', { indeterminate: true }], ['#mixed', { indeterminate: true, checked: true }]],
    toBeInViewport: [['#heading'], ['#offscreen'], ['#none'], ['#heading', { ratio: 1 }]],
  };
  for (const [matcher, cases] of Object.entries(states)) {
    for (const [selector, ...args] of cases) await both([matcher, selector, JSON.stringify(args)].join(' '), page.locator(selector), matcher, ...args);
  }
  await expect(page).toMatchAriaSnapshot('- heading "Hello World" [level=1]');
  await expect(page).not.toMatchAriaSnapshot('- heading "Goodbye"');
  await page.locator('#name').focus();
  await expect(page.locator('#name')).toBeFocused();
});

test('texts and values', async ({ page }) => {
  const cases = [
    ['toHaveText', '#heading', 'Hello World'], ['toHaveText', '#heading', 'hello world'], ['toHaveText', '#heading', 'hello world', { ignoreCase: true }],
    ['toHaveText', '#heading', /^Hello/], ['toHaveText', '#heading', /^hello/, { ignoreCase: true }], ['toHaveText', '#heading', /^hello/i, { ignoreCase: false }],
    ['toHaveText', '#inner', 'Shown secretline'], ['toHaveText', '#inner', 'Shown line', { useInnerText: true }], ['toHaveText', '#none', 'x'], ['toHaveText', '#none', /x/],
    ['toHaveText', 'li', ['First', 'Second', /Third/]], ['toHaveText', 'li', ['First', 'Second']], ['toHaveText', 'li', ['first', 'SECOND', 'third'], { ignoreCase: true }],
    ['toHaveText', 'li', ['First', /Nope/, 'Third']], ['toHaveText', '#none', []], ['toHaveText', '#none', ['x']], ['toHaveText', 'li', []], ['toHaveText', '#heading', 5],
    ['toHaveText', '#heading', undefined], ['toHaveText', 'li', 'First'], ['toHaveText', '#go', ''], ['toHaveText', '#empty', ''],
    ['toContainText', '#heading', 'World'], ['toContainText', '#heading', 'world'], ['toContainText', '#heading', 'WORLD', { ignoreCase: true }],
    ['toContainText', '#inner', 'secret'], ['toContainText', '#inner', 'secret', { useInnerText: true }], ['toContainText', 'li', ['First', 'Thi']],
    ['toContainText', 'li', ['Third', 'First']], ['toContainText', '#heading', /orl/], ['toContainText', '#none', 'x'],
    ['toHaveValue', '#name', 'Ada'], ['toHaveValue', '#name', 'ada'], ['toHaveValue', '#name', /^A/], ['toHaveValue', '#single', 'two'], ['toHaveValue', '#label', 'two'],
    ['toHaveValue', '#heading', 'x'], ['toHaveValue', '#none', 'x'],
    ['toHaveValues', '#many', ['r', 'g']], ['toHaveValues', '#many', [/R/i, 'g']], ['toHaveValues', '#many', ['r']], ['toHaveValues', '#many', ['g', 'r']],
    ['toHaveValues', '#single', ['two']], ['toHaveValues', '#none', ['two']],
    ['toHaveCount', 'li', 3], ['toHaveCount', 'li', 2], ['toHaveCount', '#none', 0], ['toHaveCount', '#none', 1],
  ];
  for (const [matcher, selector, ...args] of cases) {
    await both([matcher, selector, ...args.map(arg => JSON.stringify(arg, (_, value) => value instanceof RegExp ? String(value) : value))].join(' '), page.locator(selector), matcher, ...args);
  }
});

test('attributes, classes, styles and properties', async ({ page }) => {
  const cases = [
    ['toHaveAttribute', '#attr', 'data-state', 'Open'], ['toHaveAttribute', '#attr', 'data-state', 'open'], ['toHaveAttribute', '#attr', 'data-state', 'open', { ignoreCase: true }],
    ['toHaveAttribute', '#attr', 'data-state'], ['toHaveAttribute', '#attr', 'data-none'], ['toHaveAttribute', '#attr', 'data-state', { timeout: 240 }], ['toHaveAttribute', '#attr', 'data-blank', ''],
    ['toHaveAttribute', '#attr', 'data-none', ''], ['toHaveAttribute', '#attr', 'data-none', /x/], ['toHaveAttribute', '#attr', 'data-state', /pen/], ['toHaveAttribute', '#none', 'id', 'x'],
    ['toHaveAttribute', '#none', 'id'],
    ['toHaveClass', '#heading', 'big  title'], ['toHaveClass', '#heading', 'big title'], ['toHaveClass', '#heading', /title/], ['toHaveClass', 'li', ['item one', /two/, 'item three']],
    ['toHaveClass', 'li', ['item']], ['toHaveClass', '#go', ''], ['toHaveClass', '#none', 'x'],
    ['toContainClass', '#heading', 'title'], ['toContainClass', '#heading', 'title big'], ['toContainClass', '#heading', 'titl'], ['toContainClass', '#heading', ''],
    ['toContainClass', 'li', ['one', 'two', 'three']], ['toContainClass', 'li', ['one', 'two']], ['toContainClass', 'li', ['two', 'one', 'three']], ['toContainClass', '#none', 'x'],
    ['toHaveCSS', '#css', 'color', 'rgb(255, 0, 0)'], ['toHaveCSS', '#css', 'color', 'red'], ['toHaveCSS', '#css', 'color', /255/], ['toHaveCSS', '#css', '--gap', '4px'],
    ['toHaveCSS', '#css', 'color', 'rgb(1, 2, 3)', { pseudo: 'before' }], ['toHaveCSS', '#css', 'content', '"star"', { pseudo: 'before' }], ['toHaveCSS', '#css', 'backgroundColor', 'x'],
    ['toHaveCSS', '#css', 'content', 'none', { pseudo: 'after' }], ['toHaveCSS', '#none', 'color', 'x'],
    ['toHaveId', '#heading', 'heading'], ['toHaveId', '#heading', 'other'], ['toHaveId', '#heading', /^head/], ['toHaveId', '#none', 'x'], ['toHaveId', 'li', 'x'],
    ['toHaveJSProperty', '#heading', 'custom', { list: [1, { deep: 'x' }], flag: true }], ['toHaveJSProperty', '#heading', 'custom', { list: [1], flag: true }],
    ['toHaveJSProperty', '#heading', 'custom.flag', true], ['toHaveJSProperty', '#heading', 'custom.list', [1, { deep: 'y' }]], ['toHaveJSProperty', '#heading', 'custom.none.deep', 1],
    ['toHaveJSProperty', '#heading', 'missing', null], ['toHaveJSProperty', '#heading', 'nothing', undefined], ['toHaveJSProperty', '#agree', 'checked', true],
    ['toHaveJSProperty', '#heading', 'tagName', 'h1'], ['toHaveJSProperty', '#heading', 'childNodes.length', 2], ['toHaveJSProperty', '#none', 'id', 'x'],
  ];
  for (const [matcher, selector, ...args] of cases) {
    await both([matcher, selector, ...args.map(arg => JSON.stringify(arg, (_, value) => value instanceof RegExp ? String(value) : value))].join(' '), page.locator(selector), matcher, ...args);
  }
  await outcome('toContainClass regex', () => expect(page.locator('#heading')).toContainClass(/big/));
  await outcome('toContainClass regex list', () => expect(page.locator('#heading')).toContainClass(['a', /big/]));
});

test('accessibility', async ({ page }) => {
  const cases = [
    ['toHaveAccessibleName', '#save', 'Save file'], ['toHaveAccessibleName', '#save', 'save FILE'], ['toHaveAccessibleName', '#save', 'save FILE', { ignoreCase: true }],
    ['toHaveAccessibleName', '#save', /file$/], ['toHaveAccessibleName', '#agree', 'Agree'], ['toHaveAccessibleName', '#name', 'Your name'], ['toHaveAccessibleName', '#svg', 'Chart'],
    ['toHaveAccessibleName', '#heading', 'Hello World'], ['toHaveAccessibleName', '#none', 'x'],
    ['toHaveAccessibleDescription', '#name', 'Use your full name'], ['toHaveAccessibleDescription', '#name', 'USE', { ignoreCase: true }], ['toHaveAccessibleDescription', '#go', ''],
    ['toHaveAccessibleErrorMessage', '#name', 'Name is wrong'], ['toHaveAccessibleErrorMessage', '#name', 'name is WRONG', { ignoreCase: true }], ['toHaveAccessibleErrorMessage', '#go', 'x'],
    ['toHaveRole', '#go', 'button'], ['toHaveRole', '#heading', 'heading'], ['toHaveRole', '#mixed', 'button'], ['toHaveRole', '#css', ''], ['toHaveRole', '#css', 'generic'], ['toHaveRole', '#none', 'x'],
    ['toHaveRole', '#svg', 'img'], ['toHaveRole', '#single', 'combobox'],
  ];
  for (const [matcher, selector, ...args] of cases) await both([matcher, selector, ...args.map(String)].join(' '), page.locator(selector), matcher, ...args);
  await outcome('toHaveRole regex', () => expect(page.locator('#go')).toHaveRole(/button/));
});

test('pages', async ({ page }) => {
  for (const args of [['Web page'], ['web page'], [/Web/], ['']]) await both('toHaveTitle ' + args, page, 'toHaveTitle', ...args);
  const server = createServer((request, response) => response.end('<title>served</title>'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = 'http://127.0.0.1:' + server.address().port;
    const save = (name, body) => outcome(name, body, message => message.replaceAll(url, '<url>'));
    await page.goto(url + '/Path?q=1#part');
    for (const [name, ...args] of [
      ['same', url + '/Path?q=1#part'], ['other', url + '/other'], ['other case', url + '/path?Q=1#part'], ['ignored case', url + '/path?Q=1#part', { ignoreCase: true }],
      ['pattern', /Path/], ['pattern other case', /path/], ['pattern ignored case', /path/, { ignoreCase: true }],
      ['predicate', value => value.searchParams.get('q') === '1'], ['failing predicate', value => value.pathname === '/'],
      ['predicate ignored case', value => value.pathname === '/path', { ignoreCase: true }], ['global pattern', /Path/g],
      ['glob', '**/Path*'], ['relative', '/Path?q=1#part'], ['number', 5],
    ]) {
      await save('toHaveURL ' + name, () => expect(page).toHaveURL(...args));
      await save('not toHaveURL ' + name, () => expect(page).not.toHaveURL(...args));
    }
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('responses', async ({ request }) => {
  const server = createServer((incoming, response) => {
    response.statusCode = incoming.url === '/ok' ? 200 : incoming.url === '/binary' ? 500 : 404;
    response.sendDate = false;
    response.setHeader('content-type', incoming.url === '/binary' ? 'image/png' : 'text/plain');
    response.end('body of ' + incoming.url);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = 'http://127.0.0.1:' + server.address().port;
    for (const path of ['/ok', '/missing', '/binary']) {
      const response = await request.get(url + path);
      for (const [name, assertion] of [['', expect(response)], ['not ', expect(response).not]]) {
        await outcome(name + 'toBeOK ' + path, () => assertion.toBeOK(),
          message => message.replaceAll(url, '<url>').replace(/^  (user-agent|accept-encoding): .*\n/gm, ''));
      }
    }
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('receivers, messages, soft, signal and timing', async ({ page }) => {
  for (const matcher of ['toHaveText', 'toBeVisible', 'toHaveCount', 'toHaveTitle', 'toBeOK', 'toHaveRole']) {
    for (const [name, value] of [['string', 'text'], ['object', { a: 1 }]]) await outcome(matcher + ' on ' + name, () => expect(value)[matcher]('x'));
  }
  await outcome('custom message', () => expect(page.locator('#heading'), 'the heading').toHaveText('x'));
  await outcome('soft title', () => expect.soft(page.locator('#heading'), 'quiet').toBeVisible());
  await outcome('configured message', () => expect.configure({ message: 'configured' })(page.locator('#heading')).toBeHidden());
  await outcome('resolves', () => expect(Promise.resolve(page.locator('#heading'))).resolves.toHaveText('x'));
  await outcome('zero timeout that passes', () => expect(page.locator('#heading')).toBeVisible({ timeout: 0 }));
  await outcome('timeout of 1ms that passes', () => expect(page.locator('#heading')).toBeVisible({ timeout: 1 }));
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error('enough')), 50);
  await outcome('signal', () => expect(page.locator('#heading')).toHaveText('x', { timeout: 5_000, signal: controller.signal }));
  await outcome('aborted signal', () => expect(page.locator('#heading')).toBeHidden({ signal: AbortSignal.abort() }));
  await page.evaluate(() => setTimeout(() => { document.querySelector('#heading').textContent = 'Later'; }, 60));
  await expect(page.locator('#heading')).toHaveText('Later', { timeout: 5_000 });
  await page.evaluate(() => setTimeout(() => document.querySelector('#heading').remove(), 60));
  await expect(page.locator('#heading')).not.toBeVisible({ timeout: 5_000 });
});

test('a page that closes', async ({ page }) => {
  await page.setContent('<p>text</p>');
  for (const [name, selector] of [['after a look', 'p'], ['with a reason', '#none']]) {
    const other = await page.context().newPage();
    await other.setContent('<p>text</p>');
    const closing = outcome(name, () => expect(other.locator(selector)).toHaveText('x', { timeout: 10_000 }));
    await new Promise(resolve => setTimeout(resolve, 400));
    await other.close({ reason: 'Bye bye.' });
    await closing;
  }
});

test('locator names', async ({ page }) => {
  const locators = [
    page.getByRole('heading'), page.getByRole('heading', { level: 1 }), page.getByRole('button', { name: 'Go' }), page.getByRole('button', { name: 'Go', exact: true }), page.getByRole('button', { name: /g/i }),
    page.getByText('First'), page.getByText('First', { exact: true }), page.getByText(/^First$/), page.getByLabel('Agree'), page.getByPlaceholder("Your name"),
    page.getByTestId('it\'s'), page.locator('li').first(), page.locator('li').last(), page.locator('li').nth(1), page.locator('ul').locator('li').filter({ hasText: 'First' }),
    page.locator('li', { hasText: /Second/ }), page.locator('text=First'), page.locator('css=#heading'), page.locator('#none').or(page.locator('#heading')),
    page.frameLocator('#frame').getByText('x'), page.locator('#frame').contentFrame().locator('b'), page.locator('[data-state="Open"]'), page.locator("[data-state='Open']"),
    page.getByRole('button', { description: 'Help', name: 'Go', exact: true, pressed: false, disabled: true, includeHidden: true }), page.getByRole('checkbox', { checked: true }),
    page.locator('li').filter({ has: page.getByText('First'), hasNot: page.locator('b'), hasNotText: /x/ }), page.locator('li', { visible: true }), page.locator('li').filter({ visible: false }),
    page.locator('li').and(page.getByText('First')), page.locator('ul').locator(page.locator('li').first()),
  ];
  for (const [index, locator] of locators.entries()) await outcome('locator ' + index, () => expect(locator).toHaveText('nothing'));
});

test('frames and shadow roots', async ({ page }) => {
  await page.setContent('<iframe id="frame"></iframe><div id="host"></div><iframe id="gone" style="display:none"></iframe>');
  await page.evaluate(async () => {
    document.querySelector('#host').attachShadow({ mode: 'open' }).innerHTML = '<button id="shadow" disabled>In <i>shadow</i></button>';
    for (const id of ['frame', 'gone']) {
      const frame = document.getElementById(id);
      await new Promise(resolve => {
        frame.onload = resolve;
        frame.srcdoc = '<style>b{color:rgb(1,2,3)}</style><b class="a">one</b><b class="b">two</b><input aria-label="Name" value="v">';
      });
      frame.contentDocument.querySelector('input').custom = { frame: id };
    }
  });
  const frame = page.frameLocator('#frame');
  await page.locator('#host').evaluate(host => { host.shadowRoot.innerHTML += '<input id="field">'; });
  await page.locator('#field').focus();
  await expect(page.locator('#host')).toBeFocused();
  await expect(page.locator('#field')).toBeFocused();
  for (const [name, locator, matcher, ...args] of [
    ['count', frame.locator('b'), 'toHaveCount', 2], ['texts', frame.locator('b'), 'toHaveText', ['one', 'two']], ['classes', frame.locator('b'), 'toContainClass', ['a', 'c']],
    ['strict', frame.locator('b'), 'toHaveText', 'one'], ['role', frame.locator('input'), 'toHaveRole', 'textbox'], ['name', frame.locator('input'), 'toHaveAccessibleName', 'Name'],
    ['css', frame.locator('b').first(), 'toHaveCSS', 'color', 'rgb(1, 2, 3)'], ['property', frame.locator('input'), 'toHaveJSProperty', 'custom', { frame: 'frame' }],
    ['visible', frame.locator('input'), 'toBeVisible'], ['hidden frame', page.frameLocator('#gone').locator('input'), 'toBeVisible'],
    ['missing', frame.locator('p'), 'toBeVisible'], ['missing frame', page.frameLocator('#none').locator('p'), 'toHaveCount', 0],
    ['shadow text', page.locator('#shadow'), 'toHaveText', 'In shadow'], ['shadow state', page.locator('#shadow'), 'toBeDisabled'],
  ]) await both(name, locator, matcher, ...args);
});

test('JavaScript property values JSON cannot carry', async ({ page }) => {
  await page.setContent('<div></div>');
  await page.evaluate(() => {
    document.querySelector('div').values = {
      date: new Date(1627503992000), nested: { at: [new Date(1627503992000)] }, pattern: /a+/gi, url: new URL('https://example.com/a'),
      big: 10n, nan: NaN, infinite: Infinity, none: undefined,
    };
  });
  const div = page.locator('div');
  for (const [name, property, expected] of [
    ['same date', 'date', new Date(1627503992000)], ['other date', 'date', new Date(1627503992001)], ['date as text', 'date', '2021-07-28T20:26:32.000Z'],
    ['same nested date', 'nested', { at: [new Date(1627503992000)] }], ['other nested date', 'nested', { at: [new Date(1)] }],
    ['same pattern', 'pattern', /a+/gi], ['other pattern', 'pattern', /a+/g], ['same URL', 'url', new URL('https://example.com/a')], ['other URL', 'url', new URL('https://example.com/b')],
    ['same bigint', 'big', 10n], ['other bigint', 'big', 11n], ['NaN', 'nan', NaN], ['Infinity', 'infinite', Infinity], ['number for Infinity', 'infinite', 1], ['undefined', 'none', undefined],
  ]) await both('property ' + name, div, 'toHaveJSProperty', 'values.' + property, expected);
});

test('ARIA snapshots', async ({ page }) => {
  await page.setContent(`<header><h1>todos</h1><input placeholder="What needs to be done?"><button>Time 15:30</button></header>
    <ul aria-label="Tasks"><li>One</li><li><a href="/two?x=1">Two</a></li><li><input type="checkbox" checked>Three</li></ul>
    <div role="row">cell</div><details><summary>More</summary>inside</details><div style="display: none"><h2>Gone</h2></div>
    <button aria-pressed="mixed" aria-expanded="true" disabled>State</button><b>a</b><b>b</b><div role="tab" aria-selected="true">Tab</div>
    <iframe srcdoc="<h1>Framed</h1>"></iframe>`);
  await page.frameLocator('iframe').locator('h1').waitFor();
  const body = page.locator('body');
  for (const [name, locator, template] of [
    ['page', page, '- heading "todos" [level=1]'], ['wrong name', page, '- heading "todos"\n- textbox "Wrong text"'], ['wrong level', body, '- heading "todos" [level=2]'],
    ['substring', body, '- heading "todo"'], ['regex', body, '- heading /to.os/'], ['indented', body, '\n    - list "Tasks":\n      - listitem: One\n      - listitem:\n        - link "Two"\n  '],
    ['url', body, '- link "Two":\n  - /url: /two?x=1'], ['url regex', body, '- link:\n  - /url: /x=\\d/'], ['wrong url', body, '- link:\n  - /url: /three'],
    ['placeholder', body, '- textbox "What needs to be done?"'], ['checked', body, '- checkbox [checked]'], ['not checked', body, '- checkbox [checked=false]'],
    ['states', body, '- button "State" [disabled] [expanded] [pressed=mixed]'], ['selected', body, '- tab "Tab" [selected]'], ['hidden', body, '- heading "Gone"'],
    ['joined text', body, '- text: a b'], ['closed details', body, '- group: More'], ['frame', body, '- iframe'], ['in frame', page.frameLocator('iframe').locator('body'), '- heading "Framed"'],
    ['equal', page.locator('ul'), '- list:\n  - /children: equal\n  - listitem: One\n  - listitem'], ['deep-equal', page.locator('ul'), '- list "Tasks":\n  - /children: deep-equal\n  - listitem: One\n  - listitem:\n    - link "Two"\n  - listitem'],
    ['order', page.locator('ul'), '- listitem: Three\n- listitem: One'], ['strict', page.locator('li'), '- listitem'], ['missing', page.locator('#none'), '- listitem'],
    ['not a list', body, 'heading "todos"'], ['unknown attribute', body, '- heading [nope]'], ['bad attribute value', body, '- heading [level=x]'], ['open name', body, '- heading "todos'], ['bad YAML', body, '- a: b: c'],
    ['bad children', body, '- list:\n  - /children: some'],
  ]) await both('aria ' + name, locator, 'toMatchAriaSnapshot', template);
  // Playwright adds the lines of its own page script.
  await outcome('aria bad regex', () => expect(body).toMatchAriaSnapshot('- heading /(/', { timeout: 250 }), message => message.replace(/\n    at .*/g, ''));
});
