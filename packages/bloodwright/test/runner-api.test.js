import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect } from 'bloodwright-core/runner';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const executablePath = process.env.BLOODWRIGHT_TEST_CHROME;
const live = { skip: !executablePath && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 60_000 };

async function spec(t, source) {
  const root = await mkdtemp(join(tmpdir(), 'bloodwright-runner-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'api.spec.mjs');
  await writeFile(path, source);
  return path;
}

const run = (path, ...args) => exec(process.execPath, [cli, 'test', '--reporter', 'summary', path, ...args], { timeout: 40_000 });

test('locators pierce nested open shadow roots for queries, pointer actions and text assertions', live, async t => {
  const path = await spec(t, `
    import assert from 'node:assert/strict';
    import { expect, test } from '@playwright/test';

    test('locates and interacts only with reachable shadow targets', async ({ page }) => {
      await page.setContent('<div id="outer"></div><div id="closed"></div>');
      await page.evaluate(() => {
        const outer = document.querySelector('#outer').attachShadow({ mode: 'open' });
        outer.innerHTML = '<div id="inner"></div><div class="tooltip" id="second"></div>';
        outer.querySelector('#second').attachShadow({ mode: 'open' }).innerHTML = '<span>Second tip</span>';
        const inner = outer.querySelector('#inner').attachShadow({ mode: 'open' });
        inner.innerHTML = '<button id="target"><span>Audit</span></button><div class="tooltip" hidden></div>';
        const tooltip = inner.querySelector('.tooltip');
        tooltip.attachShadow({ mode: 'open' }).innerHTML = '<style>span { color: red }</style><span>Audit details</span>';
        const button = inner.querySelector('button');
        button.addEventListener('mouseover', () => { tooltip.hidden = false; });
        button.addEventListener('click', () => { button.dataset.clicked = 'yes'; });
        document.querySelector('#closed').attachShadow({ mode: 'closed' }).innerHTML = '<button id="private">Private</button>';
      });

      const outer = page.locator('#outer');
      const inner = outer.locator('#inner');
      const button = inner.locator('#target');
      const tooltip = inner.locator('.tooltip');
      await expect(page.locator('#target')).toHaveCount(1);
      await expect(outer.getByText('Audit', { exact: true })).toHaveCount(1);
      await expect(tooltip).toBeHidden();
      await button.hover();
      await expect(tooltip).toBeVisible();
      await button.click();
      await expect(button).toHaveAttribute('data-clicked', 'yes');
      await expect(tooltip).toHaveText('Audit details');
      await expect(tooltip).toContainText('details');
      await expect(outer.locator('.tooltip')).toHaveText(['Second tip', 'Audit details']);
      await expect(outer.locator('.tooltip')).toContainText(['Second', 'details']);
      assert.equal(await tooltip.textContent(), '');
      assert.deepEqual(await outer.locator('.tooltip').allTextContents(), ['', '']);

      const missing = inner.locator('#missing');
      await expect(missing).toHaveCount(0);
      await expect(page.locator('#closed').locator('#private')).toHaveCount(0);
      await assert.rejects(missing.click({ timeout: 150 }), /element not found/);

      const cover = inside => page.evaluate(inside => {
        const root = document.querySelector('#outer').shadowRoot.querySelector('#inner').shadowRoot;
        const blocker = document.createElement(inside ? 'aside' : 'main');
        blocker.style.cssText = 'position:fixed;inset:0;z-index:9999';
        (inside ? root : document.body).append(blocker);
      }, inside);
      await cover(true);
      await assert.rejects(button.hover({ timeout: 150 }), /element covered by <aside>/);
      await cover(false);
      await assert.rejects(button.click({ timeout: 150 }), /element covered by <main>/);
    });
  `);
  const { stdout } = await run(path, '--executable-path', executablePath, '--timeout', '5000');
  assert.match(stdout, /1 passed, 0 failed, 0 skipped/);
});

test('pointer hit testing follows shadow roots on both sides of a frame boundary', live, async t => {
  const path = await spec(t, `
    import { expect, test } from '@playwright/test';
    test('clicks a shadow button inside a shadow-hosted iframe', async ({ page }) => {
      await page.setContent('<div id="host" style="padding:30px"></div>');
      await page.evaluate(() => {
        const host = document.querySelector('#host').attachShadow({ mode: 'open' });
        host.innerHTML = '<iframe id="frame" style="border:6px solid"></iframe>';
        const body = host.querySelector('iframe').contentDocument.body;
        body.innerHTML = '<div id="inner"></div>';
        const inner = body.querySelector('#inner').attachShadow({ mode: 'open' });
        inner.innerHTML = '<button>Before</button>';
        inner.querySelector('button').onclick = event => { event.currentTarget.textContent = 'After'; };
      });
      const frame = page.locator('#host').frameLocator('#frame');
      await frame.locator('#inner').locator('button').click();
      await expect(frame.locator('#inner')).toHaveText('After');
    });
  `);
  const { stdout } = await run(path, '--executable-path', executablePath, '--timeout', '5000');
  assert.match(stdout, /1 passed, 0 failed, 0 skipped/);
});

test('held modifiers and locator pointer options reach mouse and key events', live, async t => {
  const path = await spec(t, `
    import assert from 'node:assert/strict';
    import { expect, test } from '@playwright/test';
    test('held and explicit modifiers', async ({ page }) => {
      await page.setContent('<button style="width:100px;height:80px;border:2px solid">Choose</button>');
      await page.evaluate(() => {
        globalThis.events = [];
        for (const type of ['keydown', 'keyup', 'mousedown', 'mouseup', 'mousemove', 'click']) {
          document.addEventListener(type, event => {
            const { key, altKey, ctrlKey, metaKey, shiftKey, offsetX, offsetY } = event;
            events.push({ type, key, altKey, ctrlKey, metaKey, shiftKey, offsetX, offsetY });
          });
        }
      });
      const button = page.getByRole('button');
      const box = await button.boundingBox();
      await page.keyboard.down('Alt');
      await page.keyboard.down('Shift');
      await page.mouse.move(box.x + 10, box.y + 10);
      await page.mouse.down();
      await page.mouse.move(box.x + 14, box.y + 10, { steps: 2 });
      await page.mouse.up();
      await page.keyboard.press('x');
      await page.keyboard.up('Shift');
      await page.keyboard.up('Alt');
      await button.click({ position: { x: 3, y: 5 }, modifiers: ['ControlOrMeta'] });
      await button.dblclick({ modifiers: ['Shift'], delay: 1 });
      await button.click();
      const events = await page.evaluate(() => events);
      for (const event of events.filter(event => ['mousedown', 'mouseup', 'mousemove'].includes(event.type)).slice(0, 5)) {
        assert.equal(event.altKey && event.shiftKey, true);
      }
      assert.ok(events.some(event => event.type === 'keydown' && event.key === 'X' && event.altKey && event.shiftKey));
      assert.ok(events.some(event => event.type === 'keyup' && event.key === 'Shift' && event.altKey && !event.shiftKey));
      const clicks = events.filter(event => event.type === 'click');
      assert.deepEqual(clicks.slice(-4).map(event => [event.altKey, event.shiftKey]), [[false, false], [false, true], [false, true], [false, false]]);
      const positioned = clicks.at(-4);
      assert.deepEqual([positioned.offsetX, positioned.offsetY], [3, 5]);
      assert.equal(process.platform === 'darwin' ? positioned.metaKey : positioned.ctrlKey, true);
      await assert.rejects(button.click({ modifiers: ['mystery'] }), /Unknown key modifier/);
      await assert.rejects(expect(button).toHaveText(/missing/i, { timeout: 40 }), /Expected pattern: \\/missing\\/i/);
    });
  `);
  assert.match((await run(path, '--executable-path', executablePath)).stdout, /1 passed, 0 failed, 0 skipped/);
});

test('locator selector options constrain matches before finding descendants', live, async t => {
  const path = await spec(t, `
    import assert from 'node:assert/strict';
    import { expect, test } from '@playwright/test';
    test('text filters', async ({ page }) => {
      await page.setContent('<main><div class="line">RENT = 80 <span>80</span></div>'
        + '<div class="line">Costs <span>3</span><span>30</span></div></main>');
      const lines = page.locator('.line');
      assert.equal(await lines.count(), 2);
      await expect(page.locator('.line', { hasText: 'rent =' }).locator('span')).toHaveText('80');
      await expect(page.locator('main').locator('.line', { hasText: 'Costs' }).locator('span', { hasText: /^3$/ })).toHaveText('3');
      assert.equal(await page.locator('.line', { hasText: 'missing' }).count(), 0);
      await assert.rejects(lines.textContent(), /strict mode violation: locator resolved to 2 elements/);
    });
  `);
  assert.match((await run(path, '--executable-path', executablePath)).stdout, /1 passed, 0 failed, 0 skipped/);
});

test('page.waitForResponse matches by URL, glob, RegExp and predicate and reads bodies lazily', live, async t => {
  const openStreams = new Set();
  const server = createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<script src="/a.js"></script><script src="/b.js"></script>');
    } else if (req.url === '/a.js' || req.url === '/b.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' });
      res.end('// ' + req.url);
    } else if (req.url === '/data') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    } else if (req.url === '/data-other') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"other":true}');
    } else if (req.url === '/stream') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write('partial');
      openStreams.add(res);
      res.on('close', () => openStreams.delete(res));
    } else {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('missing');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const res of openStreams) res.destroy();
    server.close();
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const path = await spec(t, `
    import assert from 'node:assert/strict';
    import { test } from '@playwright/test';
    test('waitForResponse', async ({ page }) => {
      let getBodyCalls = 0;
      const origSend = page.send.bind(page);
      page.send = (method, params) => {
        if (method === 'Network.getResponseBody') getBodyCalls++;
        return origSend(method, params);
      };
      const firstResponse = page.waitForEvent('response', r => r.url() === '${origin}/');
      await page.goto('${origin}/');
      assert.equal((await firstResponse).status(), 200);
      await page.waitForTimeout(100);
      assert.equal(getBodyCalls, 0);

      const byUrl = page.waitForResponse('${origin}/data');
      await page.evaluate(() => fetch('/data-other').then(r => r.text()));
      assert.equal(await page.evaluate(() => fetch('/data').then(r => r.status)), 200);
      const response = await byUrl;
      assert.equal(response.url(), '${origin}/data');
      assert.equal(response.status(), 200);
      assert.equal(response.ok(), true);
      assert.equal(response.headers()['content-type'], 'application/json');
      assert.equal(await response.headerValue('Content-Type'), 'application/json');
      assert.equal(getBodyCalls, 0);
      assert.deepEqual(await response.json(), { ok: true });
      assert.equal(getBodyCalls, 1);

      const byGlob = page.waitForResponse('**/data-other');
      await page.evaluate(() => fetch('/data-other').then(r => r.text()));
      assert.equal((await byGlob).url(), '${origin}/data-other');

      const byPattern = page.waitForResponse(/data/g);
      await page.evaluate(() => fetch('/data').then(r => r.text()));
      assert.equal((await byPattern).status(), 200);

      const byPredicate = page.waitForResponse(r => r.url().endsWith('/data') && r.status() === 200);
      await page.evaluate(() => fetch('/data').then(r => r.text()));
      assert.equal(await (await byPredicate).text(), '{"ok":true}');

      // Unawaited timeout must not trigger an unhandled rejection.
      void page.waitForResponse('${origin}/never', { timeout: 50 });
      await assert.rejects(page.waitForResponse('${origin}/never', { timeout: 200 }), /Timeout 200ms exceeded while waiting for event "response"/);
      assert.throws(() => page.waitForResponse(42), /waitForResponse expects/);
    });

    test('streaming response body rejects on page close', async ({ page }) => {
      await page.goto('${origin}/');
      const wait = page.waitForResponse('**/stream');
      void page.evaluate(() => fetch('/stream')).catch(() => {});
      const res = await wait;
      const bodyPromise = res.text();
      await page.close();
      await assert.rejects(bodyPromise, /Target page, context or browser has been closed/);
    });
  `);
  assert.match((await run(path, '--executable-path', executablePath)).stdout, /2 passed, 0 failed, 0 skipped/);
});

test('locator strings accept Playwright text engines and reject unsupported ones', live, async t => {
  const path = await spec(t, `
    import assert from 'node:assert/strict';
    import { expect, test } from '@playwright/test';
    test('text selector engines', async ({ page }) => {
      await page.setContent('<button type="submit">Sign In</button><button type="button">Sign In As Guest</button>'
        + '<p>Test Message 1</p><h1>Test Course</h1>');
      const submit = page.locator('button[type="submit"], button:has-text("Sign In")');
      assert.equal(await submit.count(), 2);
      await submit.first().click();
      await page.locator('text=Test Message 1').click();
      await expect(page.locator('h1:text("Test Course")')).toBeVisible();
      await expect(page.locator('text="Sign In"')).toHaveText('Sign In');
      await expect(page.locator('button:text-is("Sign In")')).toHaveCount(1);
      await expect(page.locator('button:has-text("Sign In")')).toHaveCount(2);
      await expect(page.locator('button[type=submit], button[type=button]')).toHaveCount(2);
      assert.equal(await page.locator('text=Test Course').count(), 1);
      assert.equal(await page.locator('xpath=//button').count(), 2);
      assert.equal(await page.locator('button:visible').count(), 2);
      await assert.rejects(page.locator('button:has-text("Sign In"').count(), /while parsing css selector/);
      assert.equal(await page.locator('p:has-text("Test") + h1').count(), 1);
    });
  `);
  assert.match((await run(path, '--executable-path', executablePath)).stdout, /1 passed, 0 failed, 0 skipped/);
});

test('locator selector parsing preserves quoted attributes, text semantics, combinators, escapes, and frame comma lists', live, async t => {
  const path = await spec(t, `
    import assert from 'node:assert/strict';
    import { expect, test } from '@playwright/test';
    test('selector edge cases', async ({ page }) => {
      await page.setContent(
        '<button type="submit">Go</button>'
        + '<input name="email" value="a@b.com">'
        + '<p>Hello</p><p>Hello, world</p>'
        + '<div id="cart">Cart <button id="direct">Direct</button><div><button id="nested">Nested</button></div></div>'
        + '<h1>Test Course</h1>'
        + '<button>Sign In</button><p>sign in</p>'
        + '<div id="wrap"><span id="leaf">Only Leaf</span></div>'
        + '<div class="sm:visible">Tailwind</div>'
        + '<iframe id="f" srcdoc="<h1>One</h1><h2>Two</h2><h3>Three</h3><button type=&quot;submit&quot;>Go</button><button>Sign In</button><a>Login</a>"></iframe>'
      );
      await expect(page.locator('button[type="submit"]')).toHaveText('Go');
      await expect(page.locator("input[name='email']")).toHaveValue('a@b.com');
      await expect(page.locator('text=Hello, world')).toHaveText('Hello, world');
      await expect(page.locator('div:has-text("Cart") button')).toHaveCount(2);
      await expect(page.locator('div:has-text("Cart") > button')).toHaveText('Direct');
      await expect(page.locator('h1:text("test")')).toHaveText('Test Course');
      await expect(page.locator('text="Sign In"')).toHaveCount(1);
      await expect(page.locator('text="Sign In"')).toHaveText('Sign In');
      await expect(page.locator(':text("Only Leaf")')).toHaveCount(1);
      await expect(page.locator(':text-is("Only Leaf")')).toHaveCount(1);
      await expect(page.locator('.sm\\\\:visible')).toHaveText('Tailwind');
      await expect(page.frameLocator('#f').locator('h1, h2, h3')).toHaveCount(3);
      await expect(page.frameLocator('#f').locator('button[type="submit"], button:has-text("Sign In"), a:text("Login")')).toHaveCount(3);
    });
  `);
  assert.match((await run(path, '--executable-path', executablePath)).stdout, /1 passed, 0 failed, 0 skipped/);
});

test('getByRole filters by level', live, async t => {
  const path = await spec(t, `
    import assert from 'node:assert/strict';
    import { expect, test } from '@playwright/test';
    test('levels', async ({ page }) => {
      await page.setContent('<h1>One</h1><h2>Two</h2><h2 aria-level="1">Still two</h2>'
        + '<div role="heading" aria-level="2">Also two</div><div role="heading">None</div>'
        + '<ul role="tree"><li role="treeitem" aria-level="3">Leaf</li></ul>');
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('One');
      await expect(page.getByRole('heading', { level: 2 })).toHaveText(['Two', 'Still two', 'Also two']);
      await expect(page.getByRole('heading', { level: 2, name: 'Also' })).toHaveCount(1);
      await expect(page.getByRole('heading', { level: 3 })).toHaveCount(0);
      await expect(page.getByRole('treeitem', { level: 3 })).toHaveText('Leaf');
      await expect(page.getByRole('heading')).toHaveCount(5);
    });
  `);
  assert.match((await run(path, '--executable-path', executablePath)).stdout, /1 passed, 0 failed, 0 skipped/);
});

test('implicit contentinfo and banner roles only apply outside sectioning landmarks', live, async t => {
  const path = await spec(t, `
    import { expect, test } from '@playwright/test';
    test('landmarks', async ({ page }) => {
      await page.setContent('<header>Site header</header><footer aria-label="Totals">Groceries</footer>'
        + '<article><header>Article header</header><footer>Article footer</footer></article>');
      await expect(page.getByRole('banner')).toHaveText('Site header');
      await expect(page.getByRole('contentinfo', { name: 'Totals' })).toHaveText('Groceries');
      await expect(page.getByRole('contentinfo', { name: 'Article footer' })).toHaveCount(0);
    });
  `);
  assert.match((await run(path, '--executable-path', executablePath)).stdout, /1 passed, 0 failed, 0 skipped/);
});

test('content that the browser skips is hidden, as in a closed details element', live, async t => {
  const path = await spec(t, `
    import assert from 'node:assert/strict';
    import { expect, test } from '@playwright/test';
    test('closed and open details', async ({ page }) => {
      await page.setContent('<details><summary>More</summary><p>Text</p><a href="#a">Link</a></details>'
        + '<div style="content-visibility:hidden"><button>Skipped</button></div>'
        + '<select><option>One</option><option>Two</option></select>');
      const text = page.locator('p');
      await expect(page.locator('summary')).toBeVisible();
      await expect(text).toBeHidden();
      await assert.rejects(expect(text).toBeVisible({ timeout: 200 }));
      await text.waitFor({ state: 'hidden', timeout: 1000 });
      await expect(page.getByRole('link')).toHaveCount(0);
      await expect(page.getByRole('link', { includeHidden: true })).toHaveCount(1);
      await expect(page.locator('button')).toBeHidden();
      await expect(page.getByRole('option')).toHaveCount(2);

      await page.locator('summary').click();
      await expect(text).toBeVisible();
      await expect(page.getByRole('link', { name: 'Link' })).toBeVisible();
    });
  `);
  assert.match((await run(path, '--executable-path', executablePath)).stdout, /1 passed, 0 failed, 0 skipped/);
});

test('frames inside skipped containers such as closed details are hidden', live, async t => {
  const path = await spec(t, `
    import { expect, test } from '@playwright/test';
    test('iframe inside closed details and content-visibility hidden', async ({ page }) => {
      await page.setContent(
        '<details><summary>More</summary><iframe id="details-frame" srcdoc="<button>FrameBtn</button>"></iframe></details>'
        + '<div style="content-visibility:hidden"><iframe id="cv-frame" srcdoc="<a href=\\'#x\\'>CVLink</a>"></iframe></div>',
      );
      const detailsBtn = page.frameLocator('#details-frame').locator('button');
      const cvLink = page.frameLocator('#cv-frame').locator('a');
      await expect(detailsBtn).toBeHidden();
      await expect(page.frameLocator('#details-frame').getByRole('button')).toHaveCount(1);
      await expect(page.frameLocator('#details-frame').getByRole('button', { includeHidden: true })).toHaveCount(1);
      await expect(cvLink).toBeHidden();
      await expect(page.frameLocator('#cv-frame').getByRole('link')).toHaveCount(1);

      await page.locator('summary').click();
      await expect(detailsBtn).toBeVisible();
      await expect(page.frameLocator('#details-frame').getByRole('button', { name: 'FrameBtn' })).toBeVisible();
    });
  `);
  assert.match((await run(path, '--executable-path', executablePath)).stdout, /1 passed, 0 failed, 0 skipped/);
});

test('role locators use author-provided names for landmarks and dialogs', live, async t => {
  const path = await spec(t, `
    import { expect, test } from '@playwright/test';
    test('landmark names', async ({ page }) => {
      await page.setContent(
        '<section aria-label="Overview">Introduction</section>'
        + '<h2 id="details">Details</h2><section aria-labelledby="details" aria-label="Fallback">More info</section>'
        + '<section title="Results"><p>Found three</p></section>'
        + '<section>Unnamed section</section>'
        + '<section aria-labelledby="missing" aria-label=" ">Unresolved section</section>'
        + '<div role="region" aria-label="Summary">Recap</div>'
        + '<div role="region"><p>Inner region text</p></div>'
        + '<form aria-label="Feedback">Send comments</form><form>Unnamed form</form>'
        + '<search title="Site search">Find pages</search>'
        + '<fieldset><legend>Contact details</legend><label>Name <input></label></fieldset>'
        + '<dialog open title="Confirmation">Are you sure?</dialog>'
      );
      await expect(page.getByRole('region', { name: 'Overview' })).toHaveText('Introduction');
      await expect(page.getByRole('region', { name: 'Details' })).toHaveText('More info');
      await expect(page.getByRole('region', { name: 'Results' })).toHaveCount(0);
      await expect(page.getByRole('region', { name: 'Summary' })).toHaveText('Recap');
      await expect(page.getByRole('region', { name: 'Inner region text' })).toHaveCount(0);
      await expect(page.getByRole('region')).toHaveCount(5);
      await expect(page.getByRole('form', { name: 'Feedback' })).toHaveText('Send comments');
      await expect(page.getByRole('form')).toHaveCount(1);
      await expect(page.getByRole('search', { name: 'Site search' })).toHaveText('Find pages');
      await expect(page.getByRole('group', { name: 'Contact details', exact: true })).toHaveCount(1);
      await expect(page.getByRole('group', { name: 'Name' })).toHaveCount(0);
      await expect(page.getByRole('dialog', { name: 'Confirmation' })).toHaveText('Are you sure?');
    });
  `);
  assert.match((await run(path, '--executable-path', executablePath)).stdout, /1 passed, 0 failed, 0 skipped/);
});

test('frame locators find and act inside positioned and nested same-origin frames', live, async t => {
  const path = await spec(t, `
    import assert from 'node:assert/strict';
    import { expect, test } from '@playwright/test';
    test('frame locators', async ({ page }) => {
      await page.setContent('<main><iframe id="outer" style="margin:80px 0 0 120px;border:10px solid;width:380px;height:280px"></iframe>'
        + '<iframe id="other"></iframe></main><iframe id="opaque"></iframe>');
      await page.evaluate(() => {
        const outer = document.querySelector('#outer').contentDocument;
        outer.body.innerHTML = '<label>Name <input placeholder="Name here"></label>'
          + '<div contenteditable="true">Original</div>'
          + '<button>Save</button>'
          + '<input type="checkbox" aria-label="Enabled">'
          + '<iframe id="inner" style="margin:25px 0 0 45px;border:6px solid"></iframe>';
        const save = outer.querySelector('button');
        save.onclick = () => { save.textContent = outer.querySelector('input').value; };
        const inner = outer.querySelector('#inner').contentDocument;
        inner.body.innerHTML = '<button data-testid="nested" style="color:red">Nested</button>';
        const nested = inner.querySelector('button');
        nested.onclick = () => { nested.textContent = 'Nested clicked'; };
        document.querySelector('#other').contentDocument.body.innerHTML = '<button>Other</button>';
      });
      await page.evaluate(() => new Promise(resolve => {
        const frame = document.querySelector('#opaque');
        frame.onload = resolve;
        frame.src = 'data:text/html,<button>Opaque</button>';
      }));
      const outer = page.frameLocator('#outer');
      const save = outer.getByRole('button', { name: 'Save' });
      await expect(save).toBeVisible();
      await expect(outer.getByText('Save', { exact: true })).toHaveText('Save');
      await outer.getByLabel('Name').fill('Updated');
      await expect(outer.getByPlaceholder('Name here')).toHaveValue('Updated');
      const editable = outer.locator('[contenteditable]');
      await editable.fill('Edited');
      await expect(editable).toHaveText('Edited');
      await editable.press('End');
      await expect(editable).toBeFocused();
      await save.click({ position: { x: 8, y: 8 } });
      await expect(outer.locator('button', { hasText: 'Updated' })).toHaveText('Updated');
      const checkbox = outer.getByRole('checkbox', { name: 'Enabled' });
      await checkbox.check();
      await expect(checkbox).toBeChecked();
      await checkbox.uncheck();
      await expect(checkbox).not.toBeChecked();

      const nested = outer.frameLocator('#inner').getByTestId('nested');
      await expect(nested).toHaveCSS('color', 'rgb(255, 0, 0)');
      const expectedBox = await page.evaluate(() => {
        const outer = document.querySelector('#outer');
        const inner = outer.contentDocument.querySelector('#inner');
        const button = inner.contentDocument.querySelector('button').getBoundingClientRect();
        return {
          x: outer.getBoundingClientRect().left + outer.clientLeft + inner.getBoundingClientRect().left + inner.clientLeft + button.x,
          y: outer.getBoundingClientRect().top + outer.clientTop + inner.getBoundingClientRect().top + inner.clientTop + button.y,
          width: button.width, height: button.height,
        };
      });
      assert.deepEqual(await nested.boundingBox(), expectedBox);
      await nested.click();
      await expect(nested).toHaveText('Nested clicked');

      const frames = page.frameLocator('main > iframe');
      await expect(frames.first().owner()).toHaveAttribute('id', 'outer');
      await expect(frames.last().getByRole('button')).toHaveText('Other');
      await expect(frames.nth(1).owner()).toHaveAttribute('id', 'other');
      await expect(frames.nth(1).getByRole('button')).toHaveText('Other');
      const main = page.locator('main');
      await expect(main.frameLocator('#outer').getByPlaceholder('Name here')).toHaveValue('Updated');
      await expect(main.locator('#other').contentFrame().getByText('Other')).toBeVisible();
      await expect(page.frameLocator('#opaque').getByRole('button')).toHaveText('Opaque');
      await assert.rejects(page.frameLocator('main').locator('button').count(), /<iframe> was expected/);
      await expect(frames.nth(2).locator('button')).toHaveCount(0);
    });
  `);
  assert.match((await run(path, '--executable-path', executablePath)).stdout, /1 passed, 0 failed, 0 skipped/);
});

test('frame locators find and act inside cross-origin, sandboxed, and nested frames', live, async t => {
  const path = await spec(t, `
    import assert from 'node:assert/strict';
    import http from 'node:http';
    import { expect, test } from '@playwright/test';

    function startServer(handler) {
      const server = http.createServer(handler);
      return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
        port: server.address().port,
        close: () => new Promise(done => server.close(done)),
      })));
    }

    test('cross-origin and nested frame locators', async ({ page }) => {
      const originC = await startServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(\`<!doctype html><style>body{margin:0}</style>
          <button data-testid="deep-btn" style="margin:12px 0 0 18px;color:rgb(0, 128, 0)"
            onclick="this.textContent='Deep clicked'">Deep</button>
          <script>window.deepSecret = 'origin-c';</script>\`);
      });
      const originB = await startServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        if (req.url === '/same-child') {
          res.end(\`<!doctype html><button onclick="this.textContent='Same child clicked'">Same child</button>\`);
          return;
        }
        if (req.url === '/lazy') {
          res.end(\`<!doctype html><button>Lazy loaded</button>\`);
          return;
        }
        res.end(\`<!doctype html><style>body{margin:0}</style>
          <label>Cross Name <input placeholder="Cross input"></label>
          <div contenteditable="true">Cross editable</div>
          <select aria-label="Color"><option value="r">Red</option><option value="b">Blue</option></select>
          <input type="checkbox" aria-label="Cross check">
          <input type="file" aria-label="Cross file">
          <button id="save">Cross Save</button>
          <button id="aux">Cross Aux</button>
          <iframe id="deep" src="http://127.0.0.1:\${originC.port}/"
            style="display:block;margin:20px 0 0 30px;border:0;padding:0;width:220px;height:100px"></iframe>
          <iframe id="same-in-cross" src="/same-child" style="width:160px;height:50px"></iframe>
          <script>
            window.crossGlobal = 42;
            const save = document.getElementById('save');
            save.onclick = () => { save.textContent = document.querySelector('input').value; };
            document.querySelector('input[type=file]').onchange = e => {
              document.getElementById('aux').textContent = e.target.files[0]?.name ?? '';
            };
          </script>\`);
      });
      const originA = await startServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        if (req.url === '/same-outer') {
          res.end(\`<!doctype html><style>body{margin:0}</style>
            <iframe id="cross-in-same" src="http://127.0.0.1:\${originC.port}/"
              style="margin:15px 0 0 25px;border:4px solid;width:200px;height:80px"></iframe>\`);
          return;
        }
        res.end(\`<!doctype html><style>body{margin:0}</style>
          <div style="position:relative">
            <iframe id="cross" src="http://127.0.0.1:\${originB.port}/"
              style="display:block;margin:40px 0 0 60px;border:0;padding:0;width:420px;height:360px"></iframe>
            <div id="cover" style="display:none;position:fixed;inset:0;background:rgba(0,0,0,0.2)"></div>
          </div>
          <iframe id="same-to-cross" src="/same-outer" style="width:260px;height:120px"></iframe>
          <iframe id="sandboxed" sandbox="allow-scripts"
            srcdoc="<button onclick=&quot;this.textContent='Sandboxed clicked'&quot;>Sandboxed</button>"></iframe>
          <iframe id="hidden-cross" src="http://127.0.0.1:\${originC.port}/" style="display:none"></iframe>
          <iframe id="lazy"></iframe>
          <iframe id="offscreen" src="http://127.0.0.1:\${originC.port}/" style="display:block;margin-top:1600px;border:0;width:200px;height:80px"></iframe>\`);
      });

      try {
        await page.goto(\`http://localhost:\${originA.port}/\`);

        // 1. Cross-origin OOPIF queries, actions, focus, fill, selectOption, checkbox, file upload, evaluate, aria snapshot
        const cross = page.frameLocator('#cross');
        const save = cross.getByRole('button', { name: 'Cross Save' });
        await expect(save).toBeVisible();
        await cross.getByLabel('Cross Name').fill('Hello XO');
        await expect(cross.getByPlaceholder('Cross input')).toHaveValue('Hello XO');
        const editable = cross.locator('[contenteditable]');
        await editable.fill('Edited XO');
        await expect(editable).toHaveText('Edited XO');
        await editable.press('End');
        await expect(editable).toBeFocused();
        await save.click();
        await expect(cross.locator('#save')).toHaveText('Hello XO');

        await cross.getByLabel('Color').selectOption('b');
        await expect(cross.getByLabel('Color')).toHaveValue('b');

        const checkbox = cross.getByRole('checkbox', { name: 'Cross check' });
        await checkbox.check();
        await expect(checkbox).toBeChecked();
        await checkbox.uncheck();
        await expect(checkbox).not.toBeChecked();

        await cross.getByLabel('Cross file').setInputFiles({
          name: 'notes.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('cross-origin'),
        });
        await expect(cross.locator('#aux')).toHaveText('notes.txt');

        assert.equal(await cross.locator('#save').evaluate(el => el.tagName + ':' + window.crossGlobal), 'BUTTON:42');
        assert.deepEqual(await cross.locator('button').evaluateAll(els => els.map(e => e.id)), ['save', 'aux']);
        await expect(cross.locator('#save')).toMatchAriaSnapshot('- button "Hello XO"');
        await expect(cross.locator('#save').or(cross.locator('#aux'))).toHaveCount(2);

        // 2. Nested cross-origin -> cross-origin (Origin A -> Origin B -> Origin C)
        const deep = cross.frameLocator('#deep').getByTestId('deep-btn');
        await expect(deep).toBeVisible();
        await expect(deep).toHaveCSS('color', 'rgb(0, 128, 0)');
        const deepBox = await deep.boundingBox();
        assert.ok(deepBox && deepBox.width > 0 && deepBox.height > 0);
        // Expected x: #cross (60 margin) + #deep (30 margin) + button (18 margin) = 108
        assert.equal(Math.round(deepBox.x), 108);
        assert.equal(await deep.evaluate(() => window.deepSecret), 'origin-c');
        await deep.click();
        await expect(deep).toHaveText('Deep clicked');

        // 3. Cross-origin -> same-origin child (Origin A -> Origin B -> Origin B)
        const sameInCross = cross.frameLocator('#same-in-cross').getByRole('button', { name: 'Same child' });
        await sameInCross.click();
        await expect(sameInCross).toHaveText('Same child clicked');

        // 4. Same-origin -> cross-origin child (Origin A -> Origin A -> Origin C)
        const crossInSame = page.frameLocator('#same-to-cross').frameLocator('#cross-in-same').getByTestId('deep-btn');
        await crossInSame.click();
        await expect(crossInSame).toHaveText('Deep clicked');

        // 5. Sandboxed iframe
        const sandboxed = page.frameLocator('#sandboxed').getByRole('button', { name: 'Sandboxed' });
        await sandboxed.click();
        await expect(sandboxed).toHaveText('Sandboxed clicked');

        // 6. Ancestor visibility propagation across cross-origin boundary
        const hiddenDeep = page.frameLocator('#hidden-cross').getByTestId('deep-btn');
        await expect(hiddenDeep).toBeHidden();
        assert.equal(await hiddenDeep.boundingBox(), null);

        // 7. owner(), contentFrame(), first()/last()/nth() with cross-origin frames
        await expect(cross.owner()).toHaveAttribute('id', 'cross');
        await expect(page.locator('#cross').contentFrame().locator('#save')).toHaveText('Hello XO');
        const crossFrames = page.frameLocator('iframe[src]');
        await expect(crossFrames.first().locator('#save')).toHaveText('Hello XO');
        await expect(crossFrames.nth(2).getByTestId('deep-btn')).toBeHidden();
        await expect(crossFrames.last().getByTestId('deep-btn')).toBeVisible();

        // 8. Parent-document overlay blocks clicking inside cross-origin iframe
        await page.evaluate(() => { document.getElementById('cover').style.display = 'block'; });
        await assert.rejects(() => cross.locator('#aux').click({ timeout: 300 }), /Timed out|intercepts pointer|covered/);
        await page.evaluate(() => { document.getElementById('cover').style.display = 'none'; });

        // 9. Offscreen cross-origin iframe scrolls into view for click
        const offscreenBtn = page.frameLocator('#offscreen').getByTestId('deep-btn');
        await offscreenBtn.click();
        await expect(offscreenBtn).toHaveText('Deep clicked');

        // 10. Late-loading cross-origin iframe auto-waits
        await page.evaluate(port => {
          setTimeout(() => {
            document.getElementById('lazy').src = \`http://127.0.0.1:\${port}/lazy\`;
          }, 50);
        }, originB.port);
        await expect(page.frameLocator('#lazy').getByRole('button', { name: 'Lazy loaded' })).toBeVisible();
      } finally {
        await Promise.all([originA.close(), originB.close(), originC.close()]);
      }
    });
  `);
  assert.match((await run(path, '--executable-path', executablePath)).stdout, /1 passed, 0 failed, 0 skipped/);
});

test('a locator can act on an earlier page while another tab is open', live, async t => {
  const path = await spec(t, `
    import { expect, test } from '@playwright/test';
    test('first tab remains actionable', async ({ page, context }) => {
      await page.setContent('<button onclick="this.textContent=&quot;Clicked&quot;">Click</button>');
      const other = await context.newPage();
      await other.setContent('<button>Other tab</button>');
      await page.getByRole('button').click({ timeout: 1500 });
      await expect(page.getByRole('button')).toHaveText('Clicked');
      await expect(other.getByRole('button')).toHaveText('Other tab');
    });
  `);
  assert.match((await run(path, '--executable-path', executablePath)).stdout, /1 passed, 0 failed, 0 skipped/);
});

test('locator and page selectOption select by value, label and index', live, async t => {
  const path = await spec(t, `
    import assert from 'node:assert/strict';
    import { test } from '@playwright/test';
    test('select options', async ({ page }) => {
      await page.setContent('<label>Theme <select><option value="light">Light</option><option value="dark">Dark</option>'
        + '</select></label><select id="multi" multiple><option value="a">Alpha</option>'
        + '<option value="b">Beta</option><option value="c">Gamma</option><option disabled value="d">Disabled</option></select>');
      await page.evaluate(() => {
        globalThis.events = [];
        for (const type of ['input', 'change']) document.addEventListener(type, event => events.push(event.type));
      });
      assert.deepEqual(await page.getByLabel('Theme').selectOption('dark'), ['dark']);
      assert.deepEqual(await page.selectOption('label', { label: 'Light' }), ['light']);
      const multi = page.locator('#multi');
      assert.deepEqual(await multi.selectOption([{ index: 2 }, { value: 'a' }, 'Beta']), ['a', 'b', 'c']);
      assert.deepEqual(await multi.selectOption([]), []);
      assert.equal(await multi.inputValue(), '');
      assert.deepEqual(await page.evaluate(() => events), ['input', 'change', 'input', 'change', 'input', 'change', 'input', 'change']);
      await assert.rejects(multi.selectOption({ index: -1 }), /Invalid option selector/);
      await assert.rejects(multi.selectOption('d', { timeout: 30 }), /matching options not found or disabled/);
    });
  `);
  assert.match((await run(path, '--executable-path', executablePath)).stdout, /1 passed, 0 failed, 0 skipped/);
});

test('evaluate names windows, documents and nodes in its result', live, async t => {
  const path = await spec(t, `
    import assert from 'node:assert/strict';
    import { expect, test } from '@playwright/test';
    test('references', async ({ page }) => {
      await page.setContent('<p>Text</p>');
      assert.equal(await page.evaluate(() => Object.assign(window, { marked: true })), 'ref: <Window>');
      assert.equal(await page.evaluate(() => marked), true);
      assert.deepEqual(await page.evaluate(() => ({ page: document, list: [document.body, 1] })),
        { page: 'ref: <Document>', list: ['ref: <Node>', 1] });
      assert.equal(await page.evaluate(() => new DOMParser().parseFromString('<p>', 'text/html')), 'ref: <Document>');
      assert.equal(await page.locator('p').evaluate(element => element), 'ref: <Node>');
    });
  `);
  assert.match((await run(path, '--executable-path', executablePath)).stdout, /1 passed, 0 failed, 0 skipped/);
});

test('page waits for events, downloads and timeout', live, async t => {
  const path = await spec(t, `
    import assert from 'node:assert/strict';
    import { readFile } from 'node:fs/promises';
    import { test } from '@playwright/test';
    test('page events', async ({ page }) => {
      const loaded = page.waitForEvent('load');
      await page.goto('data:text/html,<h1>Loaded</h1>');
      assert.equal(await loaded, page);
      const message = page.waitForEvent('console', { predicate: event => event.text() === 'second', timeout: 2000 });
      await page.evaluate(() => { console.log('first'); console.log('second'); });
      assert.equal((await message).type(), 'log');
      const dialog = page.waitForEvent('dialog');
      const prompted = page.evaluate(() => prompt('Name?'));
      const prompt = await dialog;
      assert.equal(prompt.message(), 'Name?');
      await prompt.accept('Answer');
      assert.equal(await prompted, 'Answer');
      await page.setContent('<input type="file"><a download="fixture.txt" href="data:text/plain,hello">Save</a>');
      const chooser = page.waitForEvent('filechooser');
      await page.click('input');
      await (await chooser).setFiles({ name: 'upload.txt', mimeType: 'text/plain', buffer: Buffer.from('upload') });
      assert.equal(await page.evaluate(() => document.querySelector('input').files[0].name), 'upload.txt');
      const downloading = page.waitForEvent('download', event => event.suggestedFilename() === 'fixture.txt');
      await page.click('a');
      const file = await downloading;
      assert.equal(file.suggestedFilename(), 'fixture.txt');
      assert.equal(await file.failure(), null);
      assert.equal(await readFile(await file.path(), 'utf8'), 'hello');
      await assert.rejects(page.waitForEvent('console', { timeout: 20 }), /Timeout 20ms exceeded while waiting for event "console"/);
      const rejected = page.waitForEvent('console', () => { throw new Error('bad predicate'); });
      await page.evaluate(() => console.log('predicate'));
      await assert.rejects(rejected, /bad predicate/);
      const start = performance.now();
      await page.waitForTimeout(20);
      assert.ok(performance.now() - start >= 15);
      const closing = page.waitForEvent('close');
      const unfinished = page.waitForEvent('console', { timeout: 0 });
      await page.close();
      assert.equal(await closing, page);
      await assert.rejects(unfinished, /page, context or browser has been closed/);
    });
    test('another page downloads independently', async ({ page }) => {
      await page.setContent('<a download="other.txt" href="data:text/plain,world">Save</a>');
      const pending = page.waitForEvent('download');
      await page.click('a');
      const file = await pending;
      assert.equal(file.suggestedFilename(), 'other.txt');
      assert.equal(await readFile(await file.path(), 'utf8'), 'world');
    });
  `);
  assert.match((await run(path, '--executable-path', executablePath)).stdout, /2 passed, 0 failed, 0 skipped/);
  assert.match((await run(path, '--executable-path', executablePath, '--workers', '2', '--share-browser')).stdout,
    /2 passed, 0 failed, 0 skipped/);
});

test('locator.fill assigns range, color and date and retains number handling', live, async t => {
  const path = await spec(t, `
    import assert from 'node:assert/strict';
    import { test } from '@playwright/test';
    test('typed inputs', async ({ page }) => {
      await page.setContent('<input type="range" min="0" max="2000"><input type="color"><input type="date">'
        + '<input type="number"><input type="checkbox">');
      await page.evaluate(() => {
        globalThis.events = [];
        for (const event of ['input', 'change']) {
          document.addEventListener(event, ({ target }) => events.push([target.type, event, target.value]));
        }
      });
      for (const [type, value] of [['range', '1500'], ['color', '#112233'], ['date', '2026-01-15']]) {
        const input = page.locator('input[type=' + type + ']');
        await input.fill(value);
        assert.equal(await input.inputValue(), value);
      }
      assert.deepEqual(await page.evaluate(() => events), [
        ['range', 'input', '1500'], ['range', 'change', '1500'],
        ['color', 'input', '#112233'], ['color', 'change', '#112233'],
        ['date', 'input', '2026-01-15'], ['date', 'change', '2026-01-15'],
      ]);
      const number = page.locator('[type=number]');
      await number.fill('42');
      assert.equal(await number.inputValue(), '42');
      await number.fill('');
      assert.equal(await number.inputValue(), '');
      await assert.rejects(page.locator('[type=date]').fill('tomorrow'), /Invalid value for date input/);
      await assert.rejects(page.locator('[type=checkbox]').fill('true'), /editable text field/);
    });
  `);
  assert.match((await run(path, '--executable-path', executablePath)).stdout, /1 passed, 0 failed, 0 skipped/);
});

test('page selector shorthands use locator actions and reads', live, async t => {
  const path = await spec(t, `
    import assert from 'node:assert/strict';
    import { test } from '@playwright/test';
    test('selector actions', async ({ page }) => {
      await page.setContent('<input id="entry" placeholder="Type"><input id="toggle" type="checkbox">'
        + '<input id="file" type="file"><button id="target">Act</button>');
      await page.evaluate(() => {
        const button = document.querySelector('button');
        for (const event of ['click', 'dblclick', 'mouseover', 'custom']) {
          button.addEventListener(event, () => { button.dataset[event] = 'yes'; });
        }
      });
      await page.hover('#target');
      await page.click('#target', { timeout: 1000 });
      await page.dblclick('#target');
      await page.dispatchEvent('#target', 'custom');
      for (const name of ['click', 'dblclick', 'mouseover', 'custom']) {
        assert.equal(await page.getAttribute('#target', 'data-' + name), 'yes');
      }
      await page.focus('#entry');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'entry');
      assert.equal(await page.inputValue('#entry'), '');
      await page.fill('#entry', 'a');
      await page.type('#entry', 'b');
      await page.press('#entry', 'Backspace');
      await page.keyboard.press('c');
      assert.equal(await page.inputValue('#entry', { timeout: 1000 }), 'ac');
      await page.fill('#entry', '');
      assert.equal(await page.inputValue('#entry'), '');
      await page.check('#toggle');
      assert.equal(await page.evaluate(() => document.querySelector('#toggle').checked), true);
      await page.uncheck('#toggle');
      assert.equal(await page.evaluate(() => document.querySelector('#toggle').checked), false);
      await page.setInputFiles('#file', { name: 'test.txt', mimeType: 'text/plain', buffer: Buffer.from('test') });
      assert.equal(await page.evaluate(() => document.querySelector('#file').files[0].name), 'test.txt');
      assert.equal(await page.textContent('#target'), 'Act');
      assert.equal(await page.innerText('#target'), 'Act');
      assert.equal(await page.isVisible('#target'), true);
      assert.equal(await page.isVisible('#missing'), false);
      await assert.rejects(page.inputValue('#target'), /Locator does not point to an input/);
      await assert.rejects(page.click('#missing', { timeout: 100 }), /Timed out waiting for/);
    });
  `);
  assert.match((await run(path, '--executable-path', executablePath)).stdout, /1 passed, 0 failed, 0 skipped/);
});

test('runner value matchers', () => {
  expect(null).toBeNull();
  expect(undefined).not.toBeNull();
  expect(2).toBeGreaterThan(1);
  expect(2n).toBeGreaterThanOrEqual(2);
  expect(1).not.toBeGreaterThanOrEqual(2);
  assert.throws(() => expect(1).toBeGreaterThanOrEqual(2), /toBeGreaterThanOrEqual/);
  assert.throws(() => expect(undefined).toBeGreaterThanOrEqual(2), /received value must be a number or bigint/);
  expect(1n).toBeLessThan(2n);
  assert.throws(() => expect('2').not.toBeGreaterThan(1), /received value must be a number or bigint/);
  expect({ a: 1, b: { c: [{ d: 2, e: 3 }], f: 4 } }).toMatchObject({ b: { c: [{ d: 2 }] } });
  expect({ a: [1, 2] }).not.toMatchObject({ a: [1] });
  expect({ a: 1 }).not.toMatchObject({ b: undefined });
  assert.throws(() => expect({ a: 1 }).toMatchObject({ a: 2 }), /toMatchObject/);
});

test('toEqual ignores undefined properties, array holes, and object types', () => {
  class Point { constructor(x) { this.x = x; } }
  expect({ a: undefined, b: 2 }).toEqual({ b: 2 });
  expect({ list: [{ b: 2 }] }).toEqual({ list: [{ a: undefined, b: 2 }] });
  expect([, 1]).toEqual([undefined, 1]);
  expect(new Point(1)).toEqual({ x: 1 });
  expect({ a: null }).not.toEqual({});
  expect({ a: 1 }).not.toEqual({ a: '1' });
  expect({ a: 1 }).not.toEqual({ b: undefined });
  expect({ at: new Date(0) }).not.toEqual({ at: new Date(1) });
  const loop = {}, other = {};
  loop.self = loop;
  other.self = other;
  expect(loop).toEqual(other);
  assert.throws(() => expect({ a: 1 }).toEqual({ a: 2 }), /toEqual/);
});

test('expect.poll retries until the matcher passes and reports the last value', async () => {
  let calls = 0;
  await expect.poll(() => ++calls).toBeGreaterThan(2);
  assert.equal(calls, 3);
  await expect.poll(() => 2).toBeGreaterThanOrEqual(2);
  await expect.poll(async () => 1).not.toBe(2);
  await assert.rejects(expect.poll(() => 1, { timeout: 50, message: 'count' }).toBe(2), /^Error: count[^]*Expected: 2\nReceived: 1/);
  await assert.rejects(expect.poll(() => { throw new Error('probe failed'); }).toBe(1), /probe failed/);
});

test('expect.poll fails a probe that resolves after the timeout or never', async () => {
  const late = () => new Promise(resolve => setTimeout(resolve, 200, 1));
  await assert.rejects(expect.poll(late, { timeout: 50 }).toBe(1), /Timeout 50ms exceeded/);
  await assert.rejects(expect.poll(() => new Promise(() => {}), { timeout: 50 }).toBe(1), /Timeout 50ms exceeded/);
});

test('expect(callback).toPass retries sync and async callbacks and reports the last error', async () => {
  await expect(() => {}).toPass();
  let attempts = 0;
  const intervals = [1, 2];
  await expect(async () => expect(++attempts).toBe(4)).toPass({ timeout: 500, intervals });
  assert.equal(attempts, 4);
  assert.deepEqual(intervals, [1, 2]);
  await expect(() => { throw new Error('rejected'); }).not.toPass();
  let failed = 0;
  await assert.rejects(expect(() => {
    throw ++failed === 1 ? new Error('first attempt') : new Error('last attempt');
  }).toPass({ timeout: 100, intervals: [1] }), /^Error: last attempt\n/);
  await assert.rejects(expect(() => new Promise(() => {})).toPass({ timeout: 25, intervals: [] }), /Timeout 25ms exceeded/);
});

test('runner locators support attachment, indexed lists, sequential keys, and file inputs', live, async t => {
  const path = await spec(t, `
    import assert from 'node:assert/strict';
    import { setTimeout as delay } from 'node:timers/promises';
    import { test, expect } from '@playwright/test';

    test('attachment and list', async ({ page }) => {
      await page.setContent('<ul><li hidden>first</li><li>second</li></ul>');
      const items = page.locator('li');
      const missing = page.locator('#missing');
      expect(await missing.all()).toEqual([]);
      await expect(missing).not.toBeAttached();
      await expect(missing).toBeAttached({ attached: false });
      await expect(items.first()).toBeAttached();
      await expect(items.first()).not.toBeAttached({ attached: false });
      await assert.rejects(expect(items).toBeAttached(), /strict mode violation: locator\\('li'\\) resolved to 2 elements/);
      await assert.rejects(expect(missing).toBeAttached({ timeout: 25 }), /toBeAttached/);
      const listed = await items.all();
      expect(await Promise.all(listed.map(item => item.textContent()))).toEqual(['first', 'second']);
      await page.evaluate(() => {
        setTimeout(() => document.querySelector('li').id = 'missing', 25);
      });
      await expect(missing).toBeAttached();
    });

    test('sequential keys', async ({ page }) => {
      await page.setContent('<textarea></textarea><input>');
      const field = page.locator('textarea');
      await page.evaluate(() => {
        window.keys = [];
        document.addEventListener('keydown', event => keys.push(event.key));
      });
      await field.pressSequentially('');
      expect(await page.evaluate('keys')).toEqual([]);
      await field.pressSequentially('A+\\nB\\t!', { delay: 2 });
      await expect(field).toHaveValue('A+\\nB');
      await expect(page.locator('input')).toHaveValue('!');
      expect(await page.evaluate('keys')).toEqual(['A', '+', 'Enter', 'B', 'Tab', '!']);
      await assert.rejects(page.locator('#missing').pressSequentially('a', { timeout: 25 }), /element not found/);
    });

    test('sequential keys stop when the typing timeout expires', async ({ page }) => {
      await page.setContent('<input>');
      const field = page.locator('input');
      await assert.rejects(field.pressSequentially('abc', { delay: 350, timeout: 200 }), /Timed out.*pressSequentially/);
      await delay(400);
      const typed = await field.inputValue();
      assert.ok('a'.startsWith(typed));
      await field.pressSequentially('d', { delay: 5, timeout: 0 });
      assert.equal(await field.inputValue(), typed + 'd');
    });

    test('file inputs', async ({ page }) => {
      await page.setContent('<label for="file">Upload</label><input id="file" type="file" multiple hidden>'
        + '<input id="one" type="file"><input id="text">');
      const input = page.locator('#file');
      const upload = page.locator('label');
      await page.evaluate(() => {
        window.fileEvents = [];
        for (const type of ['input', 'change']) document.addEventListener(type, event => fileEvents.push(event.type));
      });
      const read = () => input.evaluate(el => Promise.all(Array.from(el.files, async file =>
        [file.name, file.type, await file.text()])));
      await upload.setInputFiles('local.txt');
      assert.deepEqual(await read(), [['local.txt', 'text/plain', 'local file']]);
      await input.setInputFiles(['local.txt']);
      const payload = { name: 'memory.txt', mimeType: 'application/x-bloodwright', buffer: Buffer.from('file π') };
      await input.setInputFiles(payload);
      assert.deepEqual(await read(), [['memory.txt', 'application/x-bloodwright', 'file π']]);
      const empty = { ...payload, name: 'empty', buffer: Buffer.alloc(0) };
      await input.setInputFiles([payload, empty]);
      assert.deepEqual(await read(), [['memory.txt', 'application/x-bloodwright', 'file π'], ['empty', 'application/x-bloodwright', '']]);
      await input.setInputFiles([]);
      assert.deepEqual(await read(), []);
      assert.deepEqual((await page.evaluate('fileEvents')).slice(-4), ['input', 'change', 'input', 'change']);
      await assert.rejects(input.setInputFiles('no-such-file.txt'), /ENOENT/);
      await assert.rejects(page.locator('#text').setInputFiles([]), /file input/);
      await assert.rejects(page.locator('#one').setInputFiles([payload, empty]), /single file/);
      await assert.rejects(page.locator('input[type=file]').setInputFiles([]), /strict mode violation: locator resolved to 2 elements/);
      await assert.rejects(page.locator('#missing').setInputFiles([], { timeout: 25 }), /element not found/);
    });
  `);
  const cwd = dirname(path);
  await writeFile(join(cwd, 'local.txt'), 'local file');
  const { stdout } = await exec(process.execPath, [cli, 'test', '--reporter', 'summary', path, '--executable-path', executablePath], { cwd, timeout: 40_000 });
  assert.match(stdout, /4 passed, 0 failed, 0 skipped/);
});

test('runner clock controls real browser time, timers, and animation frames across documents', live, async t => {
  const path = await spec(t, `
    import assert from 'node:assert/strict';
    import { setTimeout as delay } from 'node:timers/promises';
    import { test } from '@playwright/test';
    const epoch = 946684800000;

    test('install controls Date in the current and next document', async ({ page }) => {
      await page.clock.install({ time: new Date(epoch) });
      const read = () => page.evaluate(() => [Date.now(), new Date().getTime(), Date(), Date.UTC(2000, 0, 1),
        new Date(123).getTime(), new Date() instanceof Date]);
      const [now, constructed, called, utc, explicit, instance] = await read();
      assert.ok(now >= epoch && now < epoch + 60_000);
      assert.ok(constructed >= now && constructed < epoch + 60_000);
      assert.ok(Date.parse(called) >= epoch && Date.parse(called) < epoch + 60_000);
      assert.deepEqual([utc, explicit, instance], [epoch, 123, true]);
      await page.goto('data:text/html,<script>window.started = Date.now()</script>');
      const started = await page.evaluate('window.started');
      assert.ok(started >= now && started < epoch + 60_000);
    });

    test('install defaults to the current time, and invalid arguments reject', async ({ page }) => {
      const start = Date.now();
      await page.clock.install();
      assert.ok(await page.evaluate('Date.now()') >= start);
      await assert.rejects(page.clock.install({ time: new Date(NaN) }), /Invalid clock date/);
      await assert.rejects(page.clock.setSystemTime('not a date'), /Invalid clock date/);
      await assert.rejects(page.clock.fastForward('01:60'), /Invalid clock ticks/);
      await assert.rejects(page.clock.runFor('1:00'), /only understands/);
      await assert.rejects(page.clock.runFor(-1), /Invalid clock ticks/);
      await assert.rejects(page.clock.fastForward(Infinity), /Invalid clock ticks/);
    });

    test('runFor visits every due timer, while fastForward coalesces ticks', async ({ page }) => {
      await page.clock.pauseAt('2000-01-01T00:00:00Z');
      await page.evaluate(() => {
        window.events = [];
        setTimeout(arg => {
          events.push([arg, performance.now()]);
          Promise.resolve().then(() => Promise.resolve()).then(() => events.push(['microtask', performance.now()]));
        }, 5, 'timeout');
        setTimeout(() => events.push(['late', performance.now()]), 35);
        window.interval = setInterval(() => events.push(['interval', performance.now()]), 10);
        requestAnimationFrame(stamp => {
          events.push(['frame', stamp]);
          requestAnimationFrame(next => events.push(['frame', next]));
        });
        clearTimeout(setTimeout(() => events.push(['cancelled']), 2));
        clearTimeout(setInterval(() => events.push(['cancelled']), 2));
        cancelAnimationFrame(requestAnimationFrame(() => events.push(['cancelled'])));
      });
      await page.clock.runFor(20);
      assert.deepEqual(await page.evaluate('events'), [
        ['timeout', 5], ['microtask', 5], ['interval', 10], ['frame', 16], ['interval', 20],
      ]);
      await page.clock.fastForward('00:01');
      assert.deepEqual(await page.evaluate('events.slice(5)').then(events => events.sort()), [
        ['frame', 1020], ['interval', 1020], ['late', 1020],
      ]);
      await page.clock.runFor(20);
      assert.deepEqual(await page.evaluate('events.slice(8)'), [['interval', 1030], ['interval', 1040]]);
      await page.evaluate('clearInterval(interval)');
      await page.clock.runFor('01:00:00');
      assert.equal(await page.evaluate('Date.now()'), epoch + 3_601_040);
      await page.clock.runFor(0);
      assert.equal(await page.evaluate('events.length'), 10);
    });

    test('pauseAt jumps once and resume restarts the live timer queue', async ({ page }) => {
      await page.clock.install({ time: epoch });
      await page.evaluate(() => {
        window.fired = 0;
        window.pending = setInterval(() => ++fired, 60_000);
      });
      const target = new Date(epoch + 120_000);
      await page.clock.pauseAt(target);
      assert.deepEqual(await page.evaluate('[Date.now(), fired]'), [target.getTime(), 1]);
      await assert.rejects(page.clock.pauseAt(epoch), /Cannot fast-forward.*past/);
      await page.evaluate(() => {
        clearInterval(pending);
        setTimeout(() => ++fired, 15);
      });
      await delay(60);
      assert.deepEqual(await page.evaluate('[Date.now(), fired]'), [target.getTime(), 1]);
      await page.clock.resume();
      await page.waitForFunction('fired === 2', undefined, { timeout: 2_000 });
      assert.ok(await page.evaluate('Date.now()') >= target.getTime() + 15);
    });

    test('locator pointer actions do not advance the paused clock', async ({ page }) => {
      await page.clock.pauseAt(epoch);
      await page.setContent('<button onclick="this.textContent = &quot;clicked&quot;">click</button>');
      await page.evaluate(() => setTimeout(() => { window.fired = true; }, 0));
      const button = page.locator('button');
      await button.hover({ timeout: 1_000 });
      await button.click({ timeout: 1_000 });
      assert.equal(await button.textContent(), 'clicked');
      assert.deepEqual(await page.evaluate('[Date.now(), Boolean(window.fired)]'), [epoch, false]);
    });

    test('fixed and system times change Date without rearranging scheduled timers', async ({ page }) => {
      await page.clock.setFixedTime(epoch);
      await page.evaluate(() => setTimeout(() => { window.fixedResult = [Date.now(), +new Date(), performance.now()]; }, 15));
      const result = await (await page.waitForFunction('window.fixedResult', undefined, { timeout: 2_000 })).jsonValue();
      assert.deepEqual(result.slice(0, 2), [epoch, epoch]);
      assert.ok(result[2] >= 15);

      await page.clock.pauseAt(epoch);
      await page.evaluate(() => {
        window.fireTime = null;
        setTimeout(() => { window.fireTime = Date.now(); }, 100);
      });
      const changed = '1999-01-01T00:00:00Z';
      const changedTime = Date.parse(changed);
      await page.clock.setSystemTime(changed);
      assert.deepEqual(await page.evaluate('[Date.now(), fireTime]'), [changedTime, null]);
      await page.clock.runFor(99);
      assert.deepEqual(await page.evaluate('[Date.now(), fireTime]'), [changedTime + 99, null]);
      await page.clock.runFor(1);
      assert.deepEqual(await page.evaluate('[Date.now(), fireTime]'), [changedTime + 100, changedTime + 100]);
      const start = Date.now();
      await page.clock.setSystemTime();
      const current = await page.evaluate('Date.now()');
      assert.ok(current >= start && current <= Date.now());
    });

    test('subframes retain native time when the top document is paused', async ({ page }) => {
      const start = Date.now();
      await page.clock.pauseAt(epoch);
      const html = '<iframe srcdoc="<script>window.started = Date.now(); setTimeout(() => parent.frameTimerFired = true, 10);</script>"></iframe>';
      await page.goto('data:text/html,' + encodeURIComponent(html));
      await page.waitForFunction('window.frameTimerFired', undefined, { timeout: 2_000 });
      const frameTime = await page.evaluate('document.querySelector("iframe").contentWindow.started');
      assert.ok(frameTime >= start && frameTime <= Date.now());
      assert.equal(await page.evaluate('Date.now()'), epoch);
    });

    test('goto and reload give inline page code the current clock state', async ({ page }) => {
      const url = 'data:text/html,' + encodeURIComponent('<script>window.start = [Date.now(), performance.now()];'
        + 'window.fired = 0; setTimeout(() => ++fired, 25);</script>');
      await page.clock.pauseAt(epoch);
      await page.clock.setSystemTime(epoch + 10_000);
      await page.clock.runFor(100);
      await page.clock.fastForward(200);
      await page.goto(url);
      assert.deepEqual(await page.evaluate('[start, fired]'), [[epoch + 10_300, 300], 0]);
      await page.clock.runFor(25);
      assert.equal(await page.evaluate('fired'), 1);
      await page.reload();
      assert.deepEqual(await page.evaluate('[start, fired]'), [[epoch + 10_325, 325], 0]);
      await page.clock.setFixedTime(epoch);
      await page.reload();
      assert.deepEqual(await page.evaluate('[start, fired]'), [[epoch, 325], 0]);
      await page.clock.resume();
      await page.reload();
      await page.waitForFunction('fired === 1', undefined, { timeout: 2_000 });
      assert.equal(await page.evaluate('Date.now()'), epoch);
    });
  `);
  const { stdout } = await run(path, '--executable-path', executablePath);
  assert.match(stdout, /8 passed, 0 failed, 0 skipped/);
});

test('toBeInViewport follows scrolling, ratios and frames', live, async t => {
  const path = await spec(t, `
    import assert from 'node:assert/strict';
    import { expect, test } from '@playwright/test';
    test('viewport', async ({ page }) => {
      await page.setViewportSize({ width: 400, height: 300 });
      await page.setContent('<style>body{margin:0}</style><div id="tall" style="height:600px"></div>'
        + '<p id="below" style="margin:0">Below</p><iframe style="display:block" srcdoc="<p>Framed</p>"></iframe>');
      const tall = page.locator('#tall');
      const below = page.locator('#below');
      const framed = page.frameLocator('iframe').locator('p');
      await expect(tall).toBeInViewport();
      await expect(tall).toBeInViewport({ ratio: 0.5 });
      await expect(tall).not.toBeInViewport({ ratio: 0.6 });
      await assert.rejects(expect(tall).toBeInViewport({ ratio: 0.6, timeout: 200 }));
      await expect(below).not.toBeInViewport();
      await expect(framed).not.toBeInViewport();
      await assert.rejects(expect(below).toBeInViewport({ timeout: 200 }));
      await expect(page.locator('#missing')).not.toBeInViewport();
      await assert.rejects(expect(page.locator('#missing')).toBeInViewport({ timeout: 200 }));
      await page.evaluate(() => { setTimeout(() => scrollTo(0, 9999), 100); });
      await expect(below).toBeInViewport({ ratio: 1 });
      await expect(framed).toBeInViewport();
    });
  `);
  assert.match((await run(path, '--executable-path', executablePath)).stdout, /1 passed, 0 failed, 0 skipped/);
});

test('runner viewportSize reports the configured viewport and follows resizes', live, async (t) => {
  const path = await spec(t, `
    import assert from 'node:assert/strict';
    import { test, expect } from '@playwright/test';
    test('default viewport', async ({ page }) => {
      expect(page.viewportSize()).toEqual({ width: 1280, height: 720 });
      assert.throws(() => page.viewportSize({}), /takes no arguments/);
    });
    for (const viewport of [{ width: 640, height: 480 }, null]) {
      test.describe(viewport ? 'custom' : 'native', () => {
        test.use({ viewport });
        test('resize', async ({ page }) => {
          expect(page.viewportSize()).toEqual(viewport);
          await page.setViewportSize({ width: 400, height: 300 });
          await page.goto('data:text/html,<title>resized</title>');
          expect(page.viewportSize()).toEqual({ width: 400, height: 300 });
        });
      });
    }
  `);
  const { stdout } = await run(path, '--executable-path', executablePath);
  assert.match(stdout, /3 passed, 0 failed, 0 skipped/);
});

test('geolocation, permissions, userAgent and javaScriptEnabled apply to each context', live, async t => {
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html');
    response.end('<title>' + request.headers['user-agent'] + '</title><p>Before</p><noscript>No scripts</noscript>'
      + (request.url === '/framed' ? '<iframe src="http://localhost:' + server.address().port + '/"></iframe>' : '')
      + '<form action="/sent"><label>Name <input name="name"></label><button>Send</button></form>'
      + '<script>document.querySelector("p").textContent = "After"</script>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const path = await spec(t, `
    import assert from 'node:assert/strict';
    import { expect, test } from '@playwright/test';
    const url = 'http://127.0.0.1:${server.address().port}/';
    const locate = () => new Promise(resolve => navigator.geolocation.getCurrentPosition(
      ({ coords }) => resolve([coords.latitude, coords.longitude]), error => resolve(error.code)));

    test.describe('located', () => {
      test.use({ geolocation: { latitude: 21.5, longitude: 105.25 }, permissions: ['geolocation'] });
      test('reads and changes the position', async ({ page, context }) => {
        await page.goto(url);
        assert.deepEqual(await page.evaluate(locate), [21.5, 105.25]);
        await context.setGeolocation({ latitude: -10, longitude: 20 });
        assert.deepEqual(await page.evaluate(locate), [-10, 20]);
        const other = await context.newPage();
        await other.goto(url);
        assert.deepEqual(await other.evaluate(locate), [-10, 20]);
      });
    });

    test.describe('another browser', () => {
      test.use({ userAgent: 'Test agent' });
      test('sends and reports its user agent', async ({ page }) => {
        await page.goto(url);
        await expect(page).toHaveTitle('Test agent');
        assert.equal(await page.evaluate(() => navigator.userAgent), 'Test agent');
        await page.goto(url + 'framed');
        await expect(page.frameLocator('iframe').locator('p')).toHaveText('After');
        assert.equal(await page.frameLocator('iframe').locator('p').evaluate(() => navigator.userAgent), 'Test agent');
      });
      test('derives client hints from the user agent', async ({ browser }) => {
        const page = await browser.newPage({ isMobile: true, userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 7)' });
        await page.goto(url.replace('127.0.0.1', 'localhost'));
        assert.deepEqual(await page.evaluate(() => [navigator.userAgentData.platform, navigator.userAgentData.mobile]), ['Android', true]);
        await page.close();
      });
      test('sends its user agent with API requests', async ({ request, context }) => {
        assert.match(await (await request.get(url)).text(), /<title>Test agent</);
        assert.match(await (await context.request.get(url)).text(), /<title>Test agent</);
      });
    });

    test.describe('without scripts', () => {
      test.use({ javaScriptEnabled: false });
      test('runs no page script, and still fills and clicks', async ({ page, javaScriptEnabled }) => {
        assert.equal(javaScriptEnabled, false);
        await page.goto(url);
        await expect(page.locator('p')).toHaveText('Before');
        await expect(page.locator('noscript')).toBeVisible();
        await page.getByLabel('Name').fill('Ada');
        await page.getByRole('button', { name: 'Send' }).click();
        await expect(page).toHaveURL(/sent\\?name=Ada$/);
        await page.goto(url + 'framed');
        await expect(page.frameLocator('iframe').locator('noscript')).toBeVisible();
        await expect(page.frameLocator('iframe').locator('p')).toHaveText('Before');
      });
    });

    test('the next test starts clean', async ({ page }) => {
      await page.goto(url);
      await expect(page.locator('p')).toHaveText('After');
      await expect(page).not.toHaveTitle('Test agent');
    });

    test('a new context takes the same options', async ({ browser }) => {
      const context = await browser.newContext({
        geolocation: { latitude: 1, longitude: 2 }, permissions: ['geolocation'], userAgent: 'Other agent',
      });
      const page = await context.newPage();
      await page.goto(url);
      await expect(page).toHaveTitle('Other agent');
      assert.deepEqual(await page.evaluate(locate), [1, 2]);
      await context.close();
      await assert.rejects(browser.newContext({ geolocation: { latitude: 91, longitude: 0 } }), /latitude/);
    });
  `);
  assert.match((await run(path, '--executable-path', executablePath)).stdout, /7 passed, 0 failed, 0 skipped/);
});

test('browser.newPage uses context options and owns an independent context', live, async t => {
  const path = await spec(t, `
    import assert from 'node:assert/strict';
    import { test } from '@playwright/test';
    test.use({ baseURL: 'http://owned.invalid' });
    test('owned page lifecycle', async ({ browser, page: fixturePage }) => {
      const contexts = async () => (await fixturePage.client.send('Target.getBrowserContexts')).browserContextIds.sort();
      const before = await contexts();
      const page = await browser.newPage();
      const context = page.context();
      assert.notEqual(context, fixturePage.context());
      assert.equal(context.browser(), browser);
      assert.equal((await contexts()).length, before.length + 1);
      await page.route('**/*', route => route.fulfill({ body: 'owned' }));
      await page.goto('/relative');
      assert.equal(page.url(), 'http://owned.invalid/relative');
      await assert.rejects(context.newPage(), /Please use browser.newContext/);
      await page.close();
      await page.close();
      await assert.rejects(context.newPage(), /context or browser has been closed/);
      assert.deepEqual(await contexts(), before);
      await assert.rejects(browser.newPage({ timezoneId: 'Not/A_Zone' }), { message: 'Invalid timezone ID: Not/A_Zone' });
      assert.deepEqual(await contexts(), before);
      assert.equal(await fixturePage.evaluate(() => 1), 1);
    });
  `);
  const { stdout } = await run(path, '--executable-path', executablePath);
  assert.match(stdout, /1 passed, 0 failed, 0 skipped/);
});

test('frames evaluate in their own documents, also across sites', live, async t => {
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html');
    response.end({
      '/outer': '<title>Outer</title><iframe name="same" src="/inner"></iframe><iframe id="other" src="http://localhost:'
        + server.address().port + '/inner"></iframe><p>Text</p>',
      '/inner': '<title>Inner</title><iframe srcdoc="<title>Nested</title>"></iframe>',
    }[request.url] ?? '');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const path = await spec(t, `
    import assert from 'node:assert/strict';
    import { expect, test } from '@playwright/test';
    const url = 'http://127.0.0.1:${server.address().port}/outer';
    const title = suffix => document.title + (suffix ?? '');
    test('frames', async ({ page }) => {
      const main = page.mainFrame();
      await page.goto(url);
      assert.equal(page.mainFrame(), main);
      assert.equal(main.url(), url);
      assert.equal(main.parentFrame(), null);
      assert.equal(await main.evaluate(title, '!'), 'Outer!');

      const same = page.frames().find(frame => frame.name() === 'same');
      assert.equal(same.parentFrame(), main);
      assert.match(same.url(), /inner$/);
      assert.equal(await same.evaluate(title), 'Inner');
      assert.equal(await same.evaluate('document.title'), 'Inner');
      await assert.rejects(same.evaluate(() => { throw new Error('inside'); }), /inside/);

      for (const selector of ['[name=same]', '#other']) {
        const handle = await main.evaluateHandle(selector => document.querySelector(selector), selector);
        const frame = await handle.asElement().contentFrame();
        assert.ok(page.frames().includes(frame));
        assert.equal(await frame.evaluate(title), 'Inner');
        assert.match(frame.url(), selector === '#other' ? /localhost.*inner$/ : /127.*inner$/);
        const nested = await (await frame.evaluateHandle(() => document.querySelector('iframe'))).asElement().contentFrame();
        assert.equal(nested.parentFrame(), frame);
        assert.equal(await nested.evaluate(title), 'Nested');
        assert.ok(page.frames().includes(nested));
        await frame.evaluate(() => { document.querySelector('iframe').remove(); });
        await expect.poll(() => nested.isDetached()).toBe(true);
        assert.ok(!page.frames().includes(nested));
        await assert.rejects(nested.evaluate(title), /detached/);
      }
      const text = await page.evaluateHandle(() => document.querySelector('p'));
      assert.equal(await text.evaluate(element => element.textContent), 'Text');
      assert.equal(await text.asElement().contentFrame(), null);

      // A frame stays the same object when a navigation moves it to another process.
      await main.evaluate(() => { document.querySelector('[name=same]').src = document.querySelector('#other').src; });
      await expect.poll(() => same.url()).toMatch(/localhost/);
      assert.equal(await same.evaluate(title), 'Inner');
      assert.ok(page.frames().includes(same));

      await page.evaluate(() => { document.querySelector('[name=same]').remove(); });
      await expect.poll(() => same.isDetached()).toBe(true);
      assert.ok(!page.frames().includes(same));
      await page.goto('about:blank');
      assert.deepEqual(page.frames(), [main]);
    });
  `);
  assert.match((await run(path, '--executable-path', executablePath)).stdout, /1 passed, 0 failed, 0 skipped/);
});

test('runner page, keyboard, mouse, locator, and matcher APIs drive a real browser', live, async (t) => {
  const path = await spec(t, `
    import { test, expect } from '@playwright/test';
    test.use({ colorScheme: 'dark', reducedMotion: 'reduce' });
    const media = query => matchMedia(query).matches;
    test('apis', async ({ page }) => {
      expect(await page.evaluate(media, '(prefers-color-scheme: dark)')).toBe(true);
      expect(await page.evaluate(media, '(prefers-reduced-motion: reduce)')).toBe(true);
      await page.emulateMedia({ colorScheme: 'light' });
      expect(await page.evaluate(media, '(prefers-color-scheme: light)')).toBe(true);
      expect(await page.evaluate(media, '(prefers-reduced-motion: reduce)')).toBe(true);
      await page.emulateMedia({ media: 'print', reducedMotion: null });
      expect(await page.evaluate(media, 'print')).toBe(true);
      expect(await page.evaluate(media, '(prefers-reduced-motion: reduce)')).toBe(false);

      await page.setViewportSize({ width: 400, height: 300 });
      expect(await page.evaluate('[innerWidth, innerHeight]')).toEqual([400, 300]);

      await page.addInitScript(value => { window.injected = value; }, 'yes');
      await page.goto('data:text/html,<title>init</title>');
      expect(await page.evaluate('window.injected')).toBe('yes');

      await page.setContent('<style>body{margin:0}#box{position:absolute;left:10px;top:20px;width:100px;height:50px;color:rgb(255, 0, 0)}'
        + '#box:hover{width:120px}</style><div id="box">box</div><input id="name" style="position:absolute;top:100px">'
        + '<button id="off" disabled style="position:absolute;top:150px">off</button><p id="hidden" style="display:none">x</p>');
      await page.evaluate(() => {
        window.events = [];
        for (const type of ['mousedown', 'mouseup', 'dblclick', 'contextmenu']) {
          addEventListener(type, event => window.events.push(type + ':' + event.button + ':' + event.clientX));
        }
        setTimeout(() => { window.ready = 7; }, 100);
      });
      expect(await (await page.waitForFunction(offset => window.ready && window.ready + offset, 1)).jsonValue()).toBe(8);

      const box = page.locator('#box');
      expect(await box.boundingBox()).toEqual({ x: 10, y: 20, width: 100, height: 50 });
      expect(await page.locator('#hidden').boundingBox()).toBeNull();
      await expect(box).toHaveCSS('width', '100px');
      await box.hover();
      await expect(box).toHaveCSS('width', '120px');
      await expect(box).toHaveCSS('color', /255, 0, 0/);
      await expect(box).not.toHaveCSS('color', 'blue', { timeout: 50 });
      await page.locator('#off').hover({ timeout: 1000 });
      expect(await box.evaluate((element, suffix) => element.id + suffix, '!')).toBe('box!');
      expect(await box.evaluate(element => element.offsetWidth)).toBeGreaterThan(0);

      const input = page.locator('#name');
      await expect(input).not.toBeFocused();
      await input.focus();
      await expect(input).toBeFocused();
      await page.keyboard.type('Ab 1');
      await page.keyboard.insertText(' é');
      await expect(input).toHaveValue('Ab 1 é');

      await page.mouse.click(300, 200);
      await page.mouse.dblclick(301, 200);
      await page.mouse.click(302, 200, { button: 'right' });
      await page.mouse.move(303, 200, { steps: 3 });
      await page.mouse.down();
      await page.mouse.up();
      const events = await page.evaluate('window.events');
      expect(events).toContain('mousedown:0:300');
      expect(events).toContain('dblclick:0:301');
      expect(events).toContain('contextmenu:2:302');
      expect(events.at(-1)).toBe('mouseup:0:303');

      await page.evaluate(() => { document.body.style.height = '2000px'; });
      await page.mouse.wheel(0, 200);
      await expect.poll(() => page.evaluate('scrollY')).toBeGreaterThan(0);
    });
    test('hover removes its target', async ({ page }) => {
      await page.setContent('<button onmouseenter="this.remove(); window.hovered = (window.hovered || 0) + 1">Vanishing</button>');
      await page.locator('button').hover({ timeout: 2000 });
      expect(await page.evaluate('window.hovered')).toBe(1);
    });
    test('waitForFunction rejects a late predicate', async ({ page }) => {
      for (const predicate of [() => new Promise(resolve => setTimeout(resolve, 300, true)), () => new Promise(() => {})]) {
        const message = await page.waitForFunction(predicate, undefined, { timeout: 50 }).then(() => 'passed', error => error.message);
        expect(message).toContain('Timed out waiting for function');
      }
    });
    test('waitForFunction times out', async ({ page }) => {
      await page.waitForFunction(() => false, undefined, { timeout: 50 });
    });
  `);
  const failure = await run(path, '--durations', '--executable-path', executablePath).then(() => assert.fail('expected a failure'), error => error);
  assert.match(failure.stdout, /PASS .* apis \(\d+ ms\)/, failure.stderr);
  assert.match(failure.stderr, /FAIL .* waitForFunction times out \(\d+ ms\)\n.*Timed out waiting for function/);
  assert.match(failure.stdout, /3 passed, 1 failed, 0 skipped/);
});

test('runner filters tests by title and reports a duration for each', async (t) => {
  const path = await spec(t, `
    import { test } from '@playwright/test';
    test.describe('cart', () => {
      test('adds an item', () => {});
      test('removes an item', () => {});
      test.skip('adds nothing', () => {});
    });
    test.only('checkout', () => {});
  `);
  const { stdout } = await run(path, '-g', 'CART adds', '--durations');
  assert.match(stdout, /PASS .* cart › adds an item \(\d+ ms\)/);
  assert.doesNotMatch(stdout, /removes|checkout/);
  assert.match(stdout, /1 passed, 0 failed, 1 skipped/);
  assert.match((await run(path, '--grep', '/removes/', '--workers', '2')).stdout, /1 passed, 0 failed, 0 skipped/);
  assert.equal((await run(path, '--grep', 'cart')).stdout.trim(), '2 passed, 0 failed, 1 skipped');
  await assert.rejects(run(path, '--grep', 'missing'), /No tests found/);
});
