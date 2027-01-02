import { P, assert, pw } from '../lib/probe.mjs';
const HTML = `<div id=root><img alt="Pic One"><label>User<input id=u placeholder="Type here"></label><button aria-pressed=true>Save all</button><button disabled>Off</button><h2 title="Head T">Head</h2><h3>Sub</h3><input type=checkbox checked aria-label=ck><details open><summary>more</summary></details><ul role=tree><li role=treeitem aria-selected=true aria-expanded=true>leaf</li></ul><p data-testid=tid>Some text</p><button aria-describedby=dd>desc</button><i id=dd>about</i><button hidden>ghost</button></div>`;
const roots = {
  Page: (p) => p,
  Frame: (p) => p.mainFrame(),
  Locator: (p) => p.locator('#root'),
  FrameLocator: (p) => p.frameLocator('iframe'),
};
for (const [K, root] of Object.entries(roots)) {
  const Q = (n, fn) =>
    P(K + '.' + n, async (o) => {
      await o.page.setContent(K === 'FrameLocator' ? `<iframe srcdoc='${HTML}'></iframe>` : HTML);
      const r = root(o.page);
      await fn(
        r,
        async (l, n) => {
          await l
            .first()
            .waitFor({ state: 'attached', timeout: 2000 })
            .catch((e) => {
              if (n) throw e;
            });
          assert.equal(await l.count(), n);
        },
        o,
      );
    });
  Q('getByAltText', (r, is) => is(r.getByAltText('pic'), 1));
  Q('getByAltText#exact', async (r, is) => {
    await is(r.getByAltText('Pic One', { exact: true }), 1);
    await is(r.getByAltText('pic', { exact: true }), 0);
  });
  Q('getByLabel', (r, is) => is(r.getByLabel('user'), 1));
  Q('getByLabel#exact', async (r, is) => {
    await is(r.getByLabel('User', { exact: true }), 1);
  });
  Q('getByPlaceholder', (r, is) => is(r.getByPlaceholder(/type/i), 1));
  Q('getByTitle', (r, is) => is(r.getByTitle('head t'), 1));
  Q('getByText', async (r, is) => {
    await is(r.getByText('some'), 1);
    await is(r.getByText('Some text', { exact: true }), 1);
  });
  Q('getByTestId', (r, is) => is(r.getByTestId('tid'), 1));
  Q('getByTestId#regex', (r, is) => is(r.getByTestId(/^ti/), 1));
  Q('getByRole', (r, is) => is(r.getByRole('button', { name: 'save' }), 1));
  for (const [o, role, v, n] of [
    ['checked', 'checkbox', true, 1],
    ['disabled', 'button', true, 1],
    ['expanded', 'treeitem', true, 1],
    ['includeHidden', 'button', true, 4],
    ['level', 'heading', 3, 1],
    ['pressed', 'button', true, 1],
    ['selected', 'treeitem', true, 1],
    ['description', 'button', 'about', 1],
  ])
    Q('getByRole#' + o, async (r, is) => {
      await is(r.getByRole(role, { [o]: v }), n);
      if (typeof v === 'boolean' && o !== 'pressed' && o !== 'includeHidden')
        await is(r.getByRole(role, { [o]: false, name: o === 'disabled' ? 'Off' : undefined }), 0);
    });
  Q('frameLocator', async (r, is) => {
    assert.equal(typeof r.frameLocator('iframe').locator, 'function');
  });
  Q('locator', (r, is) => is(r.locator('h2'), 1));
  Q('locator#options', async (r, is, { page }) => {
    await is(r.locator('p', { hasText: 'some' }), 1);
    await is(r.locator('p', { hasNotText: 'some' }), 0);
    await is(r.locator('label', { has: page.locator('input') }), 1);
    await is(r.locator('label', { hasNot: page.locator('input') }), 0);
  });
  if (K === 'FrameLocator') {
    Q('first', (r, is) => is(r.first().locator('h2'), 1));
    Q('last', (r, is) => is(r.last().locator('h2'), 1));
    Q('nth', (r, is) => is(r.nth(0).locator('h2'), 1));
    Q('owner', async (r) => assert.equal(await r.owner().evaluate((e) => e.tagName), 'IFRAME'));
  }
}
P('Page.getByRef', async ({ page }) => {
  await page.setContent('<button>x</button>');
  const s = await page.ariaSnapshot({ mode: 'ai' });
  assert.equal(await page.getByRef(/ref=(e\d+)/.exec(s.split('\n').find((l) => /button/.test(l)))[1]).innerText(), 'x');
});
const sel = {
  css: ['#root > h2', 1],
  'css-has-text': ['p:has-text("some")', 1],
  'css-text': ['p:text("some")', 1],
  'css-text-is': ['p:text-is("Some text")', 1],
  'css-visible': ['button:visible', 3],
  'css-has': ['label:has(input)', 1],
  'css-is': [':is(h2,h3)', 2],
  'css-nth-match': [':nth-match(h2,1)', 1],
  'css-right-of': ['input:right-of(img)', 1, '>='],
  xpath: ['//h2', 1],
  'xpath-prefix': ['xpath=//h2', 1],
  text: ['text=Some', 1],
  'text-quoted': ['text="Some text"', 1],
  chained: ['#root >> h2', 1],
  'nth=': ['button >> nth=0', 1],
  'visible=': ['button >> visible=true', 3],
  'id=': ['id=u', 1],
  'data-testid=': ['data-testid=tid', 1],
  'role=': ['role=button[name="Save all"]', 1],
  'role-pressed': ['role=button[pressed]', 1],
  comma: ['h2, h3', 2],
  star: ['*css=label >> input', 1],
  'internal-has': ['#root >> internal:has="h2"', 1],
};
for (const [k, [s, n, ge]] of Object.entries(sel))
  P('SelectorEngine.' + k, async ({ page }) => {
    await page.setContent(HTML);
    const c = await page.locator(s).count();
    assert(ge ? c >= n : c === n, 'count ' + c);
  });
P('Selectors.setTestIdAttribute', async ({ page }) => {
  pw.selectors.setTestIdAttribute('data-q');
  try {
    await page.setContent('<p data-q=z>1</p>');
    assert.equal(await page.getByTestId('z').count(), 1);
  } finally {
    pw.selectors.setTestIdAttribute('data-testid');
  }
});
