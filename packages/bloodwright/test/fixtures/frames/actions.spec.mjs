import { createServer } from 'node:http';
import { expect, test } from '@playwright/test';
test('frame actions', async ({ page }) => {
  const server = createServer((q, r) => { r.setHeader('content-type', 'text/html'); const p = server.address().port;
    r.end(q.url === '/' ? `<title>top</title><iframe name=a src="/mid"></iframe><iframe name=b style="margin-top:900px" src="http://localhost:${p}/mid"></iframe>`
      : q.url === '/mid' ? `<title>mid</title><button onclick="this.textContent='hit'">go</button><iframe name=n src="/leaf"></iframe>`
      : `<title>leaf</title><input aria-label=Name><select><option>x<option>y</select><p data-testid=t>P</p><p>Q</p>`); });
  await new Promise(r => server.listen(0, r));
  try {
    await page.goto('http://127.0.0.1:' + server.address().port + '/');
    for (const name of ['a', 'b']) {
      const mid = page.frames().find(f => f.name() === name);
      expect(await mid.title()).toBe('mid');
      await mid.click('button'); expect(await mid.textContent('button')).toBe('hit');
      expect(await (await mid.frameElement()).evaluate(e => e.name)).toBe(name);
      const leaf = mid.childFrames()[0];
      await leaf.fill('input', 'abc'); expect(await leaf.inputValue('input')).toBe('abc');
      await leaf.getByLabel('Name').fill('z'); await expect(leaf.locator('input')).toHaveValue('z');
      expect(await leaf.selectOption('select', 'y')).toEqual(['y']);
      expect(await leaf.textContent('p')).toBe('P'); expect(await leaf.locator('p').count()).toBe(2);
      expect(await leaf.getAttribute('p', 'data-testid')).toBe('t'); await expect(leaf.getByTestId('t')).toBeVisible();
      let e; try { await leaf.textContent('p', { strict: true }); } catch (x) { e = x; } expect(e.message).toMatch(/strict mode/);
      expect(await mid.frameLocator('iframe').getByText('Q').innerText()).toBe('Q');
    }
  } finally { server.close(); }
});
