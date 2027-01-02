// One Playwright-API script; only the import differs between arms.
// Usage: node script.mjs <stock|compat|engine> <url> <iterations>
const started = performance.now();
const [arm, url, iterations = '1'] = process.argv.slice(2);
// Resolved from the checkout: 'playwright', 'bloodwright-core/compat' and 'bloodwright-core/runner'.
const pkg = new URL('../../packages/bloodwright/', import.meta.url);
const spec = { stock: new URL('node_modules/playwright/index.mjs', pkg).href, compat: new URL('compat.js', pkg).href, engine: new URL('runner.js', pkg).href, shared: new URL('runner.js', pkg).href }[arm];
const { chromium } = await import(spec);
const imported = performance.now();
const options = {};
if (arm === 'stock' && process.env.BENCH_EXECUTABLE) options.executablePath = process.env.BENCH_EXECUTABLE;
// 'shared' is a prototype of a broker: every process gets its own context in one already running browser.
const browser = arm === 'shared' ? await chromium.connectOverCDP(process.env.BENCH_CDP) : await chromium.launch(options);
const context = await browser.newContext();
const page = await context.newPage();
const launched = performance.now();
for (let i = 0; i < Number(iterations); i++) {
  await page.goto(url);
  await page.getByLabel('New task').fill('Task ' + i);
  await page.getByRole('button', { name: 'Add task' }).click();
  const summary = await page.locator('#summary').textContent();
  if (summary !== '3 tasks') throw new Error('unexpected summary: ' + summary);
  const count = await page.evaluate(() => document.querySelectorAll('li').length);
  if (count !== 3) throw new Error('unexpected count: ' + count);
  await page.getByRole('listitem').filter({ hasText: 'Task ' + i }).waitFor();
}
const worked = performance.now();
if (process.env.BENCH_HOLD) await new Promise(resolve => setTimeout(resolve, Number(process.env.BENCH_HOLD)));
if (arm === 'shared') await context.close();
await browser.close();
const closed = performance.now();
console.log(JSON.stringify({ importMs: imported - started, launchMs: launched - imported, workMs: worked - launched, closeMs: closed - worked - Number(process.env.BENCH_HOLD ?? 0) }));
