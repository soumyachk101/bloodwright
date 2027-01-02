import { P, assert, expect, quick, pw, tmp, fs } from '../lib/probe.mjs';
const HTML = `<style>body{margin:0}#b{position:absolute;left:0;top:0;width:100px;height:40px}</style><button id=b>btn</button>
<div style="margin-top:60px"><input id=i value=old><input id=c type=checkbox><input id=cc type=checkbox checked><select id=s multiple><option value=a>A<option value=b>B</select><input id=f type=file multiple>
<input id=d disabled><input id=ro readonly><p id=p title=T>hi <b>x</b></p><p id=h hidden>hid</p><div id=drag draggable=true style="width:50px;height:50px">D</div><div id=drop style="width:50px;height:50px">drop</div><p class=two>1</p><p class=two>2</p></div>
<div style="height:3000px"></div><button id=far>far</button>
<script>window.ev=[];for(const t of ['click','dblclick','mousedown','mouseup','mouseover','keydown','input','change','touchstart','contextmenu','auxclick','custom','blur'])document.addEventListener(t,e=>ev.push({t,id:e.target.id,x:e.clientX,y:e.clientY,b:e.button,d:e.detail,a:e.altKey,s:e.shiftKey,ts:e.timeStamp,k:e.key}),true);</script>`;
const kinds = {
  Locator: async (p, s) => {
    const l = p.locator(s);
    return (m, ...a) => l[m](...a);
  },
  Page:
    async (p, s) =>
    (m, ...a) =>
      p[m](s, ...a),
  Frame: async (p, s) => {
    const f = p.mainFrame();
    return (m, ...a) => f[m](s, ...a);
  },
  ElementHandle: async (p, s) => {
    const e = await (p.$ ? p.$(s) : p.locator(s).elementHandle());
    return (m, ...a) => e[m](...a);
  },
};
const evs = (p, t) => p.evaluate((t) => ev.filter((e) => e.t === t), t);
const cover = (p) =>
  p.evaluate(() => {
    const o = document.createElement('div');
    o.style = 'position:fixed;inset:0;z-index:9';
    o.id = 'ov';
    document.body.append(o);
  });
for (const [K, get] of Object.entries(kinds)) {
  const Q = (m, aspect, sel, fn) =>
    P(K + '.' + m + (aspect ? '#' + aspect : ''), async (o) => {
      if (K === 'ElementHandle' && aspect === 'timeout') sel = '#b';
      await o.page.setContent(HTML);
      const run = await get(o.page, sel);
      await fn({ ...o, r: (...a) => run(m, ...a), run });
    });
  const eh = K === 'ElementHandle',
    strict = K === 'Page' || K === 'Frame';
  const first = {
    fill: ['z'],
    press: ['a'],
    type: ['z'],
    pressSequentially: ['z'],
    selectOption: ['a'],
    setInputFiles: [[]],
    setChecked: [true],
    getAttribute: ['title'],
    dispatchEvent: ['click'],
  };
  // base behavior
  Q('click', '', '#b', async ({ page, r }) => {
    await r();
    assert.equal((await evs(page, 'click')).length, 1);
  });
  Q('dblclick', '', '#b', async ({ page, r }) => {
    await r();
    assert.equal((await evs(page, 'dblclick')).length, 1);
  });
  Q('hover', '', '#b', async ({ page, r }) => {
    await r();
    assert((await evs(page, 'mouseover')).some((e) => e.id === 'b'));
  });
  P(K + '.tap', async ({ browser }) => {
    const c = await browser.newContext({ hasTouch: true });
    const page = await c.newPage();
    await page.setContent(HTML);
    await (
      await get(page, '#b')
    )('tap');
    assert.equal((await evs(page, 'touchstart')).length, 1);
    await c.close();
  });
  Q('check', '', '#c', async ({ page, r }) => {
    await r();
    assert(await page.evaluate(() => c.checked));
  });
  Q('uncheck', '', '#cc', async ({ page, r }) => {
    await r();
    assert(!(await page.evaluate(() => cc.checked)));
  });
  Q('setChecked', '', '#c', async ({ page, r }) => {
    await r(true);
    assert(await page.evaluate(() => c.checked));
    await r(false);
    assert(!(await page.evaluate(() => c.checked)));
  });
  Q('fill', '', '#i', async ({ page, r }) => {
    await r('new');
    assert.equal(await page.evaluate(() => i.value), 'new');
  });
  Q('focus', '', '#i', async ({ page, r }) => {
    await r();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'i');
  });
  Q('press', '', '#i', async ({ page, r }) => {
    await r('Shift+A');
    assert.match(await page.evaluate(() => i.value), /A/);
  });
  Q('press', 'delay', '#i', async ({ page, r }) => {
    const t = Date.now();
    await r('a', { delay: 300 });
    assert(Date.now() - t >= 290);
  });
  Q('type', '', '#i', async ({ page, r }) => {
    await r('xy');
    assert.match(await page.evaluate(() => i.value), /xy/);
  });
  Q('type', 'delay', '#i', async ({ page, r }) => {
    const t = Date.now();
    await r('xyz', { delay: 120 });
    assert(Date.now() - t >= 230);
  });
  Q('selectOption', '', '#s', async ({ page, r }) => {
    assert.deepEqual(await r(['a', 'b']), ['a', 'b']);
  });
  Q('selectOption', 'label', '#s', async ({ r }) => {
    assert.deepEqual(await r({ label: 'B' }), ['b']);
  });
  if (!strict)
    Q('selectOption', 'handle', '#s', async ({ page, r }) => {
      assert.deepEqual(await r(await page.$('option')), ['a']);
    });
  Q('setInputFiles', '', '#f', async ({ page, r }) => {
    await r({ name: 'n.txt', mimeType: 'text/plain', buffer: Buffer.from('q') });
    assert.equal(await page.evaluate(() => f.files[0].text()), 'q');
  });
  Q('setInputFiles', 'path', '#f', async ({ page, r }) => {
    const t = tmp('p.txt');
    fs.writeFileSync(t, 'w');
    await r([t]);
    assert.equal(await page.evaluate(() => f.files[0].name), 'p.txt');
  });
  Q('dispatchEvent', '', '#b', async ({ page, r }) => {
    await r('custom', { detail: 4 });
    assert.equal((await evs(page, 'custom'))[0].id, 'b');
  });
  Q('getAttribute', '', '#p', async ({ r }) => assert.equal(await r('title'), 'T'));
  Q('innerHTML', '', '#p', async ({ r }) => assert.equal(await r(), 'hi <b>x</b>'));
  Q('innerText', '', '#p', async ({ r }) => assert.equal(await r(), 'hi x'));
  Q('textContent', '', '#h', async ({ r }) => assert.equal(await r(), 'hid'));
  Q('inputValue', '', '#i', async ({ r }) => assert.equal(await r(), 'old'));
  for (const [m, s, v, s2] of [
    ['isChecked', '#cc', true, '#c'],
    ['isDisabled', '#d', true, '#i'],
    ['isEditable', '#i', true, '#ro'],
    ['isEnabled', '#i', true, '#d'],
    ['isHidden', '#h', true, '#p'],
    ['isVisible', '#p', true, '#h'],
  ])
    Q(m, '', s, async ({ page, r }) => {
      assert.equal(await r(), v);
      assert.equal(await (await get(page, s2))(m), !v);
    });
  // options
  Q('click', 'button', '#b', async ({ page, r }) => {
    await r({ button: 'right' });
    assert.equal((await evs(page, 'contextmenu')).length, 1);
  });
  Q('click', 'clickCount', '#b', async ({ page, r }) => {
    await r({ clickCount: 2 });
    assert.equal((await evs(page, 'dblclick')).length, 1);
  });
  for (const m of ['click', 'dblclick'])
    Q(m, 'delay', '#b', async ({ page, r }) => {
      await r({ delay: 250 });
      const d = (await evs(page, 'mousedown'))[0],
        u = (await evs(page, 'mouseup'))[0];
      assert(u.ts - d.ts > 200);
    });
  Q('dblclick', 'button', '#b', async ({ page, r }) => {
    await r({ button: 'middle' });
    assert((await evs(page, 'auxclick')).length);
  });
  for (const m of ['click', 'dblclick', 'hover', 'check', 'uncheck', 'setChecked']) {
    const sel = { check: '#c', setChecked: '#c', uncheck: '#cc' }[m] ?? '#b',
      a = first[m] ?? [],
      E = m === 'hover' ? 'mouseover' : 'mousedown',
      id = sel.slice(1);
    const hit = async (page) => (await evs(page, E)).filter((e) => e.id === id);
    Q(m, 'trial', sel, async ({ page, r }) => {
      await r(...a, { trial: true });
      assert.equal((await evs(page, 'mousedown')).length, 0);
    });
    Q(m, 'position', sel, async ({ page, r }) => {
      await r(...a, { position: { x: 3, y: 4 } });
      const e = (await hit(page))[0];
      const b = await page.evaluate((s) => {
        const r = document.querySelector(s).getBoundingClientRect();
        return [r.x, r.y];
      }, sel);
      assert(Math.abs(e.x - b[0] - 3) < 3.5 && Math.abs(e.y - b[1] - 4) < 3.5);
    });
    if (m === 'click' || m === 'dblclick' || m === 'hover') {
      Q(m, 'force', sel, async ({ page, r }) => {
        await cover(page);
        await r(...a, { force: true, timeout: 1500 });
        assert((await evs(page, E)).some((e) => e.id === 'ov'));
      });
      Q(m, 'modifiers', sel, async ({ page, r }) => {
        await r({ modifiers: ['Shift'] });
        assert((await evs(page, E)).some((e) => e.s));
      });
      Q(m, 'scroll', '#far', async ({ page, r }) => {
        await quick(r({ scroll: 'none', timeout: 400 }));
      });
      Q(m, 'obscured-waits', sel, async ({ page, r }) => {
        await cover(page);
        await quick(r({ timeout: 400 }));
      });
    } else
      Q(m, 'force', sel, async ({ page, r }) => {
        await page.evaluate((s) => document.querySelector(s).addEventListener('click', (e) => 0), sel);
        await page.evaluate(() =>
          document.body.insertAdjacentHTML('beforeend', '<div style="position:fixed;inset:0;pointer-events:none">'),
        );
        await r(...a, { force: true });
      });
  }
  for (const m of [
    'click',
    'dblclick',
    'hover',
    'check',
    'uncheck',
    'setChecked',
    'fill',
    'focus',
    'press',
    'type',
    'selectOption',
    'setInputFiles',
    'dispatchEvent',
    'getAttribute',
    'innerHTML',
    'innerText',
    'textContent',
    'inputValue',
    'isChecked',
    'isDisabled',
    'isEditable',
    'isEnabled',
  ]) {
    const a = first[m] ?? [];
    if (!eh)
      Q(m, 'timeout', '#nope', async ({ r }) =>
        quick(r(...a, ...(m === 'dispatchEvent' ? [{}] : []), { timeout: 300 })),
      );
    if (strict)
      Q(m, 'strict', '.two', async ({ r }) => {
        await assert.rejects(
          r(...a, ...(m === 'dispatchEvent' ? [{}] : []), { strict: true, timeout: 800 }),
          /strict/i,
        );
      });
    if (!eh)
      Q(m, 'signal', '#nope', async ({ r }) => {
        const c = new AbortController();
        setTimeout(() => c.abort(), 200);
        await quick(r(...a, ...(m === 'dispatchEvent' ? [{}] : []), { signal: c.signal, timeout: 4000 }));
      });
  }
  if (strict)
    P(K + '.dragAndDrop', async ({ page }) => {
      await page.setContent(HTML);
      await page.evaluate(() => {
        drop.ondragover = (e) => e.preventDefault();
        drop.ondrop = () => (window.dropped = 1);
      });
      await (K === 'Page' ? page : page.mainFrame()).dragAndDrop('#drag', '#drop');
      assert(await page.evaluate(() => window.dropped));
    });
  if (!strict) {
    Q('screenshot', '', '#b', async ({ r }) => {
      const b = await r();
      assert.equal(b.subarray(1, 4).toString(), 'PNG');
      assert.equal(b.readUInt32BE(16), 100);
    });
    Q('screenshot', 'type-quality-path', '#b', async ({ r }) => {
      const p = tmp('x.jpg');
      const b = await r({ type: 'jpeg', quality: 50, path: p });
      assert.equal(b[0], 0xff);
      assert(fs.existsSync(p));
    });
    Q('screenshot', 'mask', '#p', async ({ page, r }) => {
      const a = await r(),
        b = await r({ mask: [page.locator('b')], maskColor: '#00f' });
      assert(!a.equals(b));
    });
    Q('screenshot', 'style', '#p', async ({ page, r }) => {
      const a = await r(),
        b = await r({ style: 'p{background:red}' });
      assert(!a.equals(b));
    });
    Q('boundingBox', '', '#b', async ({ r }) => assert.deepEqual(await r(), { x: 0, y: 0, width: 100, height: 40 }));
    Q('scrollIntoViewIfNeeded', '', '#far', async ({ page, r }) => {
      await r();
      assert(await page.evaluate(() => scrollY > 100));
    });
    Q('selectText', '', '#p', async ({ page, r }) => {
      await r();
      assert.equal(await page.evaluate(() => getSelection() + ''), 'hi x');
    });
  }
}
// handle-only
const H = (n, fn) =>
  P('ElementHandle.' + n, async (o) => {
    await o.page.setContent(HTML);
    await fn(o);
  });
H('$', async ({ page }) => {
  const e = await page.$('#p');
  assert.equal(await (await e.$('b')).innerText(), 'x');
  assert.equal(await e.$('i'), null);
});
H('$$', async ({ page }) => assert.equal((await (await page.$('div')).$$('p')).length, 4));
H('$eval', async ({ page }) =>
  assert.equal(await (await page.$('#p')).$eval('b', (e, a) => e.textContent + a, 1), 'x1'),
);
H('$$eval', async ({ page }) => assert.equal(await (await page.$('body')).$$eval('p', (e) => e.length), 4));
H('waitForSelector', async ({ page }) => {
  const e = await page.$('#p');
  setTimeout(() => page.evaluate(() => p.insertAdjacentHTML('beforeend', '<i>z</i>')), 100);
  assert.equal(await (await e.waitForSelector('i')).innerText(), 'z');
});
H('waitForElementState', async ({ page }) => {
  const e = await page.$('#d');
  setTimeout(() => page.evaluate(() => (d.disabled = false)), 100);
  await e.waitForElementState('enabled');
  await quick(e.waitForElementState('hidden', { timeout: 200 }));
});
P('ElementHandle.contentFrame', async ({ page, S }) => {
  await page.goto(S + '/frame');
  const f = await (await page.$('#kid')).contentFrame();
  assert.equal(f.name(), 'kid');
});
P('ElementHandle.ownerFrame', async ({ page, S }) => {
  await page.goto(S + '/frame');
  assert.equal(await (await page.$('#kid')).ownerFrame(), page.mainFrame());
});
// locator-only
const L = (n, fn) =>
  P('Locator.' + n, async (o) => {
    await o.page.setContent(HTML);
    await fn(o);
  });
L('page', async ({ page }) => assert.equal(page.locator('p').page(), page));
L('count', async ({ page }) => assert.equal(await page.locator('p').count(), 4));
L('all', async ({ page }) => assert.equal((await page.locator('p').all()).length, 4));
L('allInnerTexts', async ({ page }) => assert.deepEqual(await page.locator('.two').allInnerTexts(), ['1', '2']));
L('allTextContents', async ({ page }) => assert.deepEqual(await page.locator('.two').allTextContents(), ['1', '2']));
L('first', async ({ page }) => assert.equal(await page.locator('.two').first().innerText(), '1'));
L('last', async ({ page }) => assert.equal(await page.locator('.two').last().innerText(), '2'));
L('nth', async ({ page }) => {
  assert.equal(await page.locator('.two').nth(1).innerText(), '2');
  assert.equal(await page.locator('.two').nth(-1).innerText(), '2');
});
L('and', async ({ page }) => assert.equal(await page.locator('p').and(page.getByTitle('T')).count(), 1));
L('or', async ({ page }) => assert.equal(await page.locator('#p').or(page.locator('.two')).count(), 3));
L('filter', async ({ page }) => {
  assert.equal(await page.locator('p').filter({ hasText: '2' }).count(), 1);
});
L('filter#has', async ({ page }) =>
  assert.equal(
    await page
      .locator('p')
      .filter({ has: page.locator('b') })
      .count(),
    1,
  ),
);
L('filter#hasNot', async ({ page }) =>
  assert.equal(
    await page
      .locator('p')
      .filter({ hasNot: page.locator('b') })
      .count(),
    3,
  ),
);
L('filter#hasNotText', async ({ page }) =>
  assert.equal(await page.locator('p').filter({ hasNotText: /\d/ }).count(), 2),
);
L('filter#visible', async ({ page }) => assert.equal(await page.locator('p').filter({ visible: true }).count(), 3));
L('locator#chain', async ({ page }) => {
  assert.equal(await page.locator('#p').locator('b').count(), 1);
});
L('locator#locator-arg', async ({ page }) =>
  assert.equal(await page.locator('#p').locator(page.locator('b')).count(), 1),
);
L('locator#has', async ({ page }) => {
  assert.equal(
    await page
      .locator('div')
      .locator('p', { has: page.locator('b') })
      .count(),
    1,
  );
  assert.equal(
    await page
      .locator('div')
      .locator('p', { hasNot: page.locator('b') })
      .count(),
    3,
  );
});
L('locator#hasText', async ({ page }) => {
  assert.equal(await page.locator('div').locator('p', { hasText: '1' }).count(), 1);
  assert.equal(await page.locator('div').locator('p', { hasNotText: '1' }).count(), 3);
});
L('within', async ({ page }) => assert.equal(await page.locator('b').within(page.locator('#p')).count(), 1));
L('visible', async ({ page }) => assert.equal(await page.locator('p').visible().count(), 3));
L('normalize', async ({ page }) => assert.equal(await (await page.locator('#b').normalize()).innerText(), 'btn'));
L('describe', async ({ page }) => assert.equal(await page.locator('#p').describe('para').count(), 1));
L('description', async ({ page }) => assert.equal(page.locator('#p').describe('para').description(), 'para'));
L('toString', async ({ page }) => assert.equal(page.getByRole('button').toString(), "getByRole('button')"));
L('blur', async ({ page }) => {
  await page.locator('#i').focus();
  await page.locator('#i').blur();
  assert.notEqual(await page.evaluate(() => document.activeElement.id), 'i');
});
L('clear', async ({ page }) => {
  await page.locator('#i').clear();
  assert.equal(await page.locator('#i').inputValue(), '');
});
L('pressSequentially', async ({ page }) => {
  await page.locator('#i').pressSequentially('abc');
  assert.match(await page.locator('#i').inputValue(), /abc/);
});
L('pressSequentially#delay', async ({ page }) => {
  const t = Date.now();
  await page.locator('#i').pressSequentially('abc', { delay: 120 });
  assert(Date.now() - t > 230);
});
L('dragTo', async ({ page }) => {
  await page.evaluate(() => {
    drop.ondragover = (e) => e.preventDefault();
    drop.ondrop = (e) => (window.dropped = 1);
  });
  await page.locator('#drag').dragTo(page.locator('#drop'));
  assert(await page.evaluate(() => window.dropped));
});
L('dragTo#positions', async ({ page }) => {
  await page.evaluate(() => {
    drop.ondragover = (e) => e.preventDefault();
    drop.ondrop = (e) => (window.dropped = e.offsetX);
  });
  await page
    .locator('#drag')
    .dragTo(page.locator('#drop'), { sourcePosition: { x: 4, y: 4 }, targetPosition: { x: 7, y: 7 } });
  assert.equal(await page.evaluate(() => window.dropped), 7);
});
L('drop', async ({ page }) => {
  await page.evaluate(() => {
    drop.ondragover = (e) => e.preventDefault();
    drop.ondrop = (e) => (window.dropped = e.dataTransfer.files[0].name);
  });
  await page.locator('#drop').drop({ files: { name: 'z.txt', mimeType: 'text/plain', buffer: Buffer.from('1') } });
  assert.equal(await page.evaluate(() => window.dropped), 'z.txt');
});
L('elementHandle', async ({ page }) =>
  assert.equal(await (await page.locator('#p').elementHandle()).innerText(), 'hi x'),
);
L('elementHandles', async ({ page }) => assert.equal((await page.locator('p').elementHandles()).length, 4));
L('evaluate', async ({ page }) => assert.equal(await page.locator('#p').evaluate((e, a) => e.id + a, 1), 'p1'));
L('evaluateAll', async ({ page }) => assert.equal(await page.locator('p').evaluateAll((e, a) => e.length + a, 1), 5));
L('evaluateHandle', async ({ page }) =>
  assert.equal(await (await page.locator('#p').evaluateHandle((e) => e.id)).jsonValue(), 'p'),
);
L('waitForFunction', async ({ page }) => {
  setTimeout(() => page.evaluate(() => (p.title = 'Z')), 100);
  await page.locator('#p').waitForFunction((e) => e.title === 'Z');
});
L('highlight', async ({ page }) => {
  await page.locator('#p').highlight();
});
L('hideHighlight', async ({ page }) => {
  await page.locator('#p').highlight();
  await page.locator('#p').hideHighlight();
});
L('waitFor', async ({ page }) => {
  setTimeout(() => page.evaluate(() => (h.hidden = false)), 100);
  await page.locator('#h').waitFor();
});
L('waitFor#states', async ({ page }) => {
  await page.locator('#h').waitFor({ state: 'attached' });
  await page.locator('#h').waitFor({ state: 'hidden' });
  await page.locator('#zz').waitFor({ state: 'detached' });
  await quick(page.locator('#h').waitFor({ timeout: 200 }));
});
L('ariaSnapshot', async ({ page }) => assert.match(await page.locator('#b').ariaSnapshot(), /- button "btn"/));
L('ariaSnapshot#ai', async ({ page }) =>
  assert.match(await page.locator('body').ariaSnapshot({ mode: 'ai' }), /\[ref=e/),
);
L('ariaSnapshotJSON', async ({ page }) =>
  assert.match(JSON.stringify(await page.locator('#b').ariaSnapshotJSON()), /btn/),
);
P('Locator.contentFrame', async ({ page, S }) => {
  await page.goto(S + '/frame');
  assert.equal(await page.locator('#kid').contentFrame().locator('#p').innerText(), 'inner');
});
P('Locator.frameLocator#nested', async ({ page, S }) => {
  await page.goto(S + '/frame');
  assert.equal(await page.locator('body').frameLocator('#kid').locator('#p').innerText(), 'inner');
});
