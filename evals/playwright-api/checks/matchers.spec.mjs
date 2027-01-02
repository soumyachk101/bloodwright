import { P, assert, expect, quick, pw } from '../lib/probe.mjs';
// Each matcher must pass on good input, fail on bad input, and honor .not.
const sync = (n, good, bad, ...a) =>
  P('GenericAssertions.' + n, () => {
    expect(good)[n](...a);
    assert.throws(() => expect(bad)[n](...a));
    expect(bad).not[n](...a);
    assert.throws(() => expect(good).not[n](...a));
  });
class K {}
const er = () => {
  throw new TypeError('bad thing');
};
for (const x of [
  ['toBe', 1, 2, 1],
  ['toBeCloseTo', 0.3, 0.4, 0.3001],
  ['toBeDefined', 1, undefined],
  ['toBeFalsy', 0, 1],
  ['toBeGreaterThan', 2, 1, 1],
  ['toBeGreaterThanOrEqual', 1, 0, 1],
  ['toBeInstanceOf', new K(), 1, K],
  ['toBeLessThan', 0, 1, 1],
  ['toBeLessThanOrEqual', 1, 2, 1],
  ['toBeNaN', NaN, 1],
  ['toBeNull', null, 1],
  ['toBeTruthy', 1, 0],
  ['toBeUndefined', undefined, 1],
  ['toContain', [1, 2], [3], 2],
  ['toContainEqual', [{ a: 1 }], [{ a: 2 }], { a: 1 }],
  ['toEqual', { a: 1, b: undefined }, { a: 2 }, { a: 1 }],
  ['toHaveLength', 'ab', 'a', 2],
  ['toHaveProperty', { a: { b: 1 } }, { a: 1 }, 'a.b', 1],
  ['toMatch', 'abc', 'xyz', /b/],
  ['toMatchObject', { a: 1, b: 2 }, { a: 2 }, { a: 1 }],
  ['toStrictEqual', { a: 1 }, { a: 1, b: undefined }, { a: 1 }],
  ['toThrow', er, () => {}, 'bad'],
  ['toThrowError', er, () => {}, TypeError],
])
  sync(...x);
P('GenericAssertions.toContain#set', () => expect(new Set([1])).toContain(1));
P('GenericAssertions.resolves', async () => {
  await expect(Promise.resolve(1)).resolves.toBe(1);
});
P('GenericAssertions.rejects', async () => {
  await expect(Promise.reject(new Error('q'))).rejects.toThrow('q');
});
for (const [n, good, bad, ...a] of [
  ['any', 1, 'x', Number],
  ['anything', 1, null],
  ['arrayContaining', [1, 2], [3], [1]],
  ['arrayOf', [1, 2], ['a'], expect.any?.(Number)],
  ['closeTo', 0.3, 1, 0.3001, 2],
  ['objectContaining', { a: 1, b: 2 }, { b: 2 }, { a: 1 }],
  ['stringContaining', 'abc', 'x', 'b'],
  ['stringMatching', 'abc', 'x', /b/],
]) {
  P('AsymmetricMatchers.' + n, () => {
    expect({ v: good }).toEqual({ v: expect[n](...a) });
    assert.throws(() => expect({ v: bad }).toEqual({ v: expect[n](...a) }));
  });
}
P('AsymmetricMatchers.not', () => {
  expect({ a: 'x' }).toEqual({ a: expect.not.stringContaining('z') });
});
P('Expect.soft', async ({ info }) => {
  const f = expect.soft;
  assert.equal(typeof f, 'function');
  f(1).toBe(1);
});
P('Expect.message', () => assert.throws(() => expect(1, 'my msg').toBe(2), /my msg/));
P('Expect.poll', async () => {
  let n = 0;
  await expect.poll(() => ++n, { intervals: [10], timeout: 2000 }).toBe(3);
  await quick(expect.poll(() => 0, { timeout: 200 }).toBe(1));
});
P('Expect.poll#intervals', async () => {
  let n = 0;
  await expect
    .poll(() => ++n, { intervals: [400], timeout: 3000 })
    .toBe(3)
    .then(() => 0);
  const t = Date.now();
  let m = 0;
  await expect.poll(() => ++m, { intervals: [400], timeout: 3000 }).toBe(3);
  assert(Date.now() - t > 700, 'intervals ignored');
});
P('Expect.extend', async () => {
  const e = expect.extend({
    toBeTen(v) {
      return { pass: v === 10, message: () => 'not ten' };
    },
  });
  e(10).toBeTen();
  assert.throws(() => e(9).toBeTen(), /not ten/);
});
P('Expect.configure', async ({ page }) => {
  const e = expect.configure({ timeout: 200 });
  await quick(e(page.locator('z')).toBeVisible());
});
P('Expect.toPass', async () => {
  let n = 0;
  await expect(async () => {
    expect(++n).toBe(3);
  }).toPass({ intervals: [10], timeout: 3000 });
  await quick(
    expect(() => {
      throw new Error('x');
    }).toPass({ timeout: 200 }),
  );
});
P('(export).mergeExpects', () => {
  const a = expect.extend({
    toA() {
      return { pass: true, message: () => '' };
    },
  });
  pw.mergeExpects(a, expect)(1).toA();
});
const HTML =
  '<div id=g class="a b" role=group title=T style="color:rgb(1,2,3)" aria-label="Nm" aria-description="Ds"><p class=i>one</p><p class=i>two  x</p></div><p id=h hidden>h</p><input id=i value=v><input id=c type=checkbox checked><input id=u type=checkbox><input id=d disabled><input id=ro readonly><select id=s multiple><option selected>A<option selected>B<option>C</select><div id=e></div><div style="height:4000px"></div><p id=far>far</p><input id=er aria-invalid=true aria-errormessage=em><i id=em>broken</i>';
const L = (n, sel, bad, ...a) =>
  P('LocatorAssertions.' + n.split('~')[0] + (n.includes('~') ? '#' + n.split('~')[1] : ''), async ({ page }) => {
    const m = n.split('~')[0];
    await page.setContent(HTML);
    await page.locator('#i').focus();
    const o = { timeout: 250 };
    await expect(page.locator(sel))[m](...a, { timeout: 1500 });
    await assert.rejects(expect(page.locator(bad))[m](...a, o));
    await expect(page.locator(bad)).not[m](...a, { timeout: 1500 });
    await assert.rejects(expect(page.locator(sel)).not[m](...a, o));
  });
for (const x of [
  ['toBeAttached', '#h', '#zz'],
  ['toBeChecked', '#c', '#u'],
  ['toBeDisabled', '#d', '#i'],
  ['toBeEditable', '#i', '#ro'],
  ['toBeEmpty', '#e', '#g'],
  ['toBeEnabled', '#i', '#d'],
  ['toBeFocused', '#i', '#c'],
  ['toBeHidden', '#h', '#g'],
  ['toBeInViewport', '#g', '#far'],
  ['toBeVisible', '#g', '#h'],
  ['toContainClass', '#g', '#e', 'a'],
  ['toContainText', '#g', '#e', 'one'],
  ['toContainText~array', '.i', '#e', ['one', 'two']],
  ['toHaveAccessibleDescription', '#g', '#e', 'Ds'],
  ['toHaveAccessibleErrorMessage', '#er', '#i', 'broken'],
  ['toHaveAccessibleName', '#g', '#e', 'Nm'],
  ['toHaveAttribute', '#g', '#e', 'title', 'T'],
  ['toHaveAttribute~presence', '#g', '#e', 'title'],
  ['toHaveClass', '#g', '#e', 'a b'],
  ['toHaveClass~array', '.i', '#e', ['i', 'i']],
  ['toHaveCount', '.i', '#e', 2],
  ['toHaveCSS', '#g', '#e', 'color', 'rgb(1, 2, 3)'],
  ['toHaveId', '#g', '#e', 'g'],
  ['toHaveJSProperty', '#g', '#e', 'title', 'T'],
  ['toHaveRole', '#g', '#i', 'group'],
  ['toHaveText', '#far', '#e', 'far'],
  ['toHaveText~array', '.i', '#e', ['one', 'two x']],
  ['toHaveValue', '#i', '#ro', 'v'],
  ['toMatchAriaSnapshot', '#g', '#e', '- group "Nm"'],
])
  L(...x);
P('LocatorAssertions.toHaveValues', async ({ page }) => {
  await page.setContent(HTML);
  await expect(page.locator('#s')).toHaveValues(['A', 'B']);
  await assert.rejects(expect(page.locator('#s')).toHaveValues(['C'], { timeout: 200 }));
});
const Z = (n, f) =>
  P('LocatorAssertions.' + n, async ({ page }) => {
    await page.setContent(HTML);
    await f((s) => expect(page.locator(s)), page);
  });
Z('toBeChecked#checked-false', async (e) => {
  await e('#u').toBeChecked({ checked: false, timeout: 800 });
  await assert.rejects(e('#c').toBeChecked({ checked: false, timeout: 200 }));
});
Z('toBeChecked#indeterminate', async (e, p) => {
  await p.evaluate(() => {
    u.indeterminate = true;
  });
  await e('#u').toBeChecked({ indeterminate: true, timeout: 800 });
  await assert.rejects(e('#c').toBeChecked({ indeterminate: true, timeout: 200 }));
});
Z('toBeVisible#visible-false', async (e) => {
  await e('#h').toBeVisible({ visible: false, timeout: 800 });
  await assert.rejects(e('#g').toBeVisible({ visible: false, timeout: 200 }));
});
Z('toBeEnabled#enabled-false', async (e) => {
  await e('#d').toBeEnabled({ enabled: false, timeout: 800 });
});
Z('toBeEditable#editable-false', async (e) => {
  await e('#ro').toBeEditable({ editable: false, timeout: 800 });
});
Z('toBeAttached#attached-false', async (e) => {
  await e('#zz').toBeAttached({ attached: false, timeout: 800 });
});
for (const m of ['toHaveText', 'toContainText']) {
  Z(m + '#ignoreCase', async (e) => {
    await e('#far')[m]('FAR', { ignoreCase: true, timeout: 800 });
  });
  Z(m + '#useInnerText', async (e, p) => {
    await p.evaluate(() => {
      far.innerHTML = 'far<i hidden>zz</i>';
    });
    await e('#far')[m](/^far$/, { useInnerText: true, timeout: 800 });
  });
}
Z('toHaveAttribute#ignoreCase', async (e) => {
  await e('#g').toHaveAttribute('title', 't', { ignoreCase: true, timeout: 800 });
});
Z('toBeInViewport#ratio', async (e) => {
  await assert.rejects(e('body').toBeInViewport({ ratio: 0.9, timeout: 200 }));
  await e('#g').toBeInViewport({ ratio: 0.9, timeout: 800 });
});
Z('toHaveCSS#pseudo', async (e, p) => {
  await p.addStyleTag({ content: '#g::before{content:"x";color:rgb(5,5,5)}' });
  await e('#g').toHaveCSS('color', 'rgb(5, 5, 5)', { pseudo: 'before', timeout: 800 });
});
Z('failure-message', async (e) => {
  await assert.rejects(
    e('#far').toHaveText('nope', { timeout: 200 }),
    (x) =>
      /locator\('#far'\)/.test(x.message) &&
      /nope/.test(x.message) &&
      /\bfar\b/.test(x.message.replaceAll("'#far'", '')),
  );
});
P('PageAssertions.toHaveTitle', async ({ page, S }) => {
  await page.goto(S + '/a');
  await expect(page).toHaveTitle('A');
  await expect(page).toHaveTitle(/A/);
  await assert.rejects(expect(page).toHaveTitle('Z', { timeout: 200 }));
  await expect(page).not.toHaveTitle('Z');
});
P('PageAssertions.toHaveURL', async ({ page, S }) => {
  await page.goto(S + '/a');
  await expect(page).toHaveURL(S + '/a');
  await expect(page).toHaveURL(/a$/);
  await assert.rejects(expect(page).toHaveURL('z', { timeout: 200 }));
});
P('PageAssertions.toHaveURL#predicate', async ({ page, S }) => {
  await page.goto(S + '/a');
  await expect(page).toHaveURL((u) => u.pathname === '/a', { timeout: 800 });
  await assert.rejects(expect(page).toHaveURL((u) => false, { timeout: 200 }));
});
P('PageAssertions.toHaveURL#ignoreCase', async ({ page, S }) => {
  await page.goto(S + '/a');
  await expect(page).toHaveURL(S.toUpperCase() + '/A', { ignoreCase: true, timeout: 800 });
});
P('PageAssertions.toMatchAriaSnapshot', async ({ page, S }) => {
  await page.goto(S + '/a');
  await expect(page).toMatchAriaSnapshot('- heading "A"', { timeout: 800 });
});
P('APIResponseAssertions.toBeOK', async ({ page, S }) => {
  await expect(await page.request.get(S + '/a')).toBeOK();
  await expect(await page.request.get(S + '/404')).not.toBeOK();
  await assert.rejects(expect(await page.request.get(S + '/404')).toBeOK());
});
