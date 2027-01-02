import { expect, test } from '@playwright/test';

test('evaluate copies values in both directions', async ({ page }) => {
  const shared = { name: 'shared' };
  const value = {
    date: new Date(5), url: new URL('http://example.com/a'), pattern: /a\/b/gi, big: 12n, nan: NaN, zero: -0, far: -Infinity,
    nothing: undefined, empty: null, list: [1, undefined, 'x'], bytes: new Uint8Array([1, 2, 255]), $bw: ['d', 0], first: shared, second: shared,
  };
  const result = await page.evaluate(value => {
    const types = Object.values(value).map(item => Object.prototype.toString.call(item).slice(8, -1));
    return { value, types, same: value.first === value.second };
  }, value);
  expect(result.value).toStrictEqual(value);
  expect(result.value.first === result.value.second).toBe(true);
  expect(result.same).toBe(true);
  expect(result.types).toEqual(['Date', 'URL', 'RegExp', 'BigInt', 'Number', 'Number', 'Number', 'Undefined', 'Null', 'Array',
    'Uint8Array', 'Array', 'Object', 'Object']);

  expect(await page.evaluate(() => ({ buffer: new ArrayBuffer(3) }))).toStrictEqual({ buffer: {} });
  expect(await page.evaluate(buffer => Object.prototype.toString.call(buffer), new ArrayBuffer(3))).toBe('[object Object]');

  const circular = await page.evaluate(() => { const item = {}; item.self = item; return item; });
  expect(circular.self === circular).toBe(true);
  const error = await page.evaluate(() => new TypeError('inside'));
  expect(error.name + ': ' + error.message).toBe('TypeError: inside');
  expect(await page.evaluate(() => [window, document, document.body, () => 1, Symbol('a')]))
    .toStrictEqual(['ref: <Window>', 'ref: <Document>', 'ref: <Node>', undefined, undefined]);
  expect(await page.evaluate(() => new DOMRect(1, 2, 3, 4).width)).toBe(3);
  expect((await page.evaluate(() => new DOMRect(1, 2, 3, 4))).height).toBe(4);
  expect(await failure(page.evaluate(arg => arg, { list: [() => 1] }))).toMatch(/unexpected value at position "list\[0\]"/);
  expect(await failure(page.evaluate(() => { throw 'text'; }))).toMatch(/text/);
  const methods = { async total(numbers) { return numbers[0] + numbers[1]; } };
  expect(await page.evaluate(methods.total, [1, 2])).toBe(3);
  expect(await page.evaluate('function () { return 1; }')).toBe(undefined);
});

test('JSHandle', async ({ page }) => {
  await page.setContent('<p>Text</p>');
  const handle = await page.evaluateHandle(() => ({ a: 1, b: document.body, c: { d: [1, 2] } }));
  expect(await handle.evaluate((value, more) => value.a + more, 2)).toBe(3);
  expect(await (await handle.evaluateHandle(value => value.c)).jsonValue()).toEqual({ d: [1, 2] });
  expect(handle.asElement()).toBe(null);
  expect(String(handle)).toBe('Object');
  expect(String(await page.evaluateHandle(() => [1, 2]))).toBe('Array(2)');
  expect(String(await page.evaluateHandle(() => null))).toBe('null');

  const properties = await handle.getProperties();
  expect([...properties.keys()]).toEqual(['a', 'b', 'c']);
  expect(await properties.get('a').jsonValue()).toBe(1);
  expect(await properties.get('b').asElement().evaluate(body => body.tagName)).toBe('BODY');
  expect(await (await handle.getProperty('missing')).jsonValue()).toBe(undefined);

  const item = await page.evaluateHandle(() => ({ count: 2 }));
  expect(await page.evaluate(({ item, list }) => item.count + list[0].a, { item, list: [handle] })).toBe(3);
  expect(await item.evaluate((item, other) => item.count + other.a, handle)).toBe(3);
  const number = await page.evaluateHandle(() => NaN);
  expect(await number.jsonValue()).toBe(NaN);
  expect(await page.evaluate(value => Number.isNaN(value), number)).toBe(true);
  expect(await number.evaluate(value => String(value))).toBe('NaN');
  expect(await page.evaluate(() => self === window)).toBe(true);
  expect(await item.evaluate(() => self === window)).toBe(true);

  await item.dispose();
  await item.dispose();
  expect(await failure(item.jsonValue())).toBeTruthy();
  await handle[Symbol.asyncDispose]();
  expect(await failure(page.evaluate(value => value, handle))).toBeTruthy();
  const lost = await page.evaluateHandle(() => ({}));
  await page.goto('data:text/html,<p>Next</p>');
  expect(await failure(lost.evaluate(value => value))).toMatch(/Execution context was destroyed/);
});

test('handles from locators', async ({ page }) => {
  await page.setContent(`<p id="a">A</p><p>B</p><iframe srcdoc="<b>In frame</b>"></iframe>`);
  const paragraph = page.locator('p').first();
  const element = await paragraph.elementHandle();
  expect(await element.evaluate((element, suffix) => element.id + suffix, '!')).toBe('a!');
  expect(element.asElement()).toBe(element);
  expect((await page.locator('p').elementHandles()).length).toBe(2);
  expect(await page.locator('i').elementHandles()).toEqual([]);
  expect(await (await paragraph.evaluateHandle(element => element.nextSibling)).evaluate(node => node.textContent)).toBe('B');
  expect(await page.locator('p').last().evaluate((element, first) => element.previousSibling === first, element)).toBe(true);
  expect(await page.locator('p').evaluateAll((elements, first) => elements.indexOf(first), element)).toBe(0);
  const inner = await page.frameLocator('iframe').locator('b').elementHandle();
  expect(await inner.evaluate(element => element.textContent)).toBe('In frame');
  expect(await page.evaluate(element => element.textContent, inner)).toBe('In frame');
  expect(await failure(page.locator('i').elementHandle({ timeout: 50 }))).toMatch(/Time/);
});

test('waitForFunction', async ({ page }) => {
  await page.setContent('<p>Text</p>');
  const handle = await page.waitForFunction(() => document.querySelector('p'));
  expect(await handle.asElement().evaluate(element => element.textContent)).toBe('Text');
  await page.evaluate(() => { setTimeout(() => { window.ready = { value: 3 }; }, 50); });
  const wait = page.waitForFunction(([name, element]) => element.isConnected && window[name], ['ready', handle], { polling: 10 });
  expect(await (await wait).jsonValue()).toEqual({ value: 3 });
  expect(await (await page.waitForFunction('window.ready.value')).jsonValue()).toBe(3);
  expect(await (await page.waitForFunction(async () => 'later')).jsonValue()).toBe('later');
  expect(await failure(page.waitForFunction(() => false, undefined, { timeout: 50 }))).toMatch(/Time/);
  expect(await failure(page.waitForFunction(() => { throw new Error('inside'); }))).toMatch(/inside/);
  expect(await failure(page.waitForFunction(() => true, undefined, { polling: 0 }))).toMatch(/non-positive interval/);
  const navigated = page.waitForFunction(() => document.title === 'Next');
  await page.goto('data:text/html,<title>Next</title>');
  expect(await (await navigated).jsonValue()).toBe(true);
});

test('file chooser element', async ({ page }) => {
  await page.setContent('<input type="file" id="file">');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.locator('input').click()]);
  const element = chooser.element();
  expect(await element.evaluate(input => input.id)).toBe('file');
  await chooser.setFiles({ name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('a') });
  expect(await element.evaluate(input => input.files[0].name)).toBe('a.txt');
});

const failure = promise => promise.then(() => '', error => error.message);
