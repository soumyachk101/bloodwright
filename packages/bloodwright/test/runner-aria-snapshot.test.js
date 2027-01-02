import { parity } from './fixtures/parity.js';

parity('page and locator ARIA snapshots render text, JSON, boxes and depth', `
  test('snapshots', async ({ page }) => {
    await page.setContent('<main><ul><li><button class="one">Save</button></li></ul></main>');
    const root = page.locator('main');
    expect(await page.ariaSnapshot()).toBe(await root.ariaSnapshot());
    expect(await page.ariaSnapshotJSON()).toEqual(await root.ariaSnapshotJSON());
    log(await root.ariaSnapshot({ depth: 1 }));
    log(await page.locator('button').ariaSnapshotJSON());
    const [node] = await page.locator('button').ariaSnapshotJSON({ boxes: true });
    expect(node.box.width).toBeGreaterThan(0);
    expect(await page.locator('button').ariaSnapshot({ boxes: true })).toContain('[box=');
    await page.setContent('');
    expect(await page.ariaSnapshot()).toBe('');
    expect(await page.ariaSnapshotJSON()).toEqual([]);
    log('empty');
  });
`, {});

parity('AI snapshots resolve shadow and cross-origin nested frame references', `
  test('references', async ({ page }) => {
    await page.setContent('<section id="outside"><button>Outside</button></section><div id="shadow"></div><iframe></iframe>');
    await page.locator('#shadow').evaluate(element => {
      element.attachShadow({ mode: 'open' }).innerHTML = '<button>Shadow</button>';
    });
    const frame = page.frameLocator('iframe');
    const url = 'data:text/html,' + encodeURIComponent('<button>Inside</button><iframe srcdoc="<button>Nested</button>"></iframe>');
    await page.locator('iframe').evaluate((element, url) => { element.src = url; }, url);
    await frame.frameLocator('iframe').getByRole('button', { name: 'Nested' }).waitFor();
    const find = (nodes, name) => nodes.reduce((found, node) => found || (typeof node === 'object' &&
      (node.name === name ? node : find(node.children || [], name))), undefined);
    const tree = await page.ariaSnapshotJSON({ mode: 'ai' });
    const refs = Object.fromEntries(['Outside', 'Shadow', 'Inside', 'Nested'].map(name => [name, find(tree, name).ref]));
    expect(refs.Inside).toMatch(/^f\\d+e\\d+$/);
    expect(refs.Nested).toMatch(/^f\\d+e\\d+$/);
    const yaml = await page.ariaSnapshot({ mode: 'ai' });
    for (const [name, ref] of Object.entries(refs)) {
      expect(yaml).toContain('[ref=' + ref + ']');
      expect(await page.getByRef(ref).innerText()).toBe(name);
    }
    expect(await page.locator('aria-ref=' + refs.Nested).textContent()).toBe('Nested');
    expect((await frame.getByRole('button', { name: 'Inside' }).ariaSnapshotJSON({ mode: 'ai' }))[0].ref).toBe(refs.Inside);
    await page.getByRef(refs.Shadow).evaluate(element => element.remove());
    expect(await page.getByRef(refs.Shadow).count()).toBe(0);
    await page.locator('#outside button').ariaSnapshot();
    expect(await page.getByRef(refs.Outside).count()).toBe(0);
    expect(await page.getByRef(refs.Inside).count()).toBe(1);
    await page.locator('iframe').evaluate(element => element.remove());
    await expect(page.getByRef(refs.Inside).count()).rejects.toThrow(/Invalid frame in aria-ref selector/);
    log('refs resolved and invalidated');
  });
`, { log: ['refs resolved and invalidated'] });

parity('ARIA snapshots enforce strictness, wait for locators and honor cancellation', `
  test('errors', async ({ page }) => {
    await page.setContent('<button>First</button><button>Second</button>');
    await expect(page.locator('button').ariaSnapshotJSON()).rejects.toThrow(/strict mode violation/);
    await expect(page.locator('#missing').ariaSnapshot({ timeout: 100 })).rejects.toThrow(/timeout|timed out/i);
    await expect(page.locator('#missing').ariaSnapshotJSON({ mode: 'ai' })).rejects.toThrow(/does not match any element/);
    await expect(page.ariaSnapshot({ signal: AbortSignal.abort() })).rejects.toThrow(/aborted/i);
    await page.evaluate(() => setTimeout(() => document.body.insertAdjacentHTML('beforeend', '<button id="late">Late</button>'), 150));
    expect(await page.locator('#late').ariaSnapshot({ timeout: 1500 })).toBe('- button "Late"');
    log('strictness, timeout, abort and retry');
  });
`, { log: ['strictness, timeout, abort and retry'] });
