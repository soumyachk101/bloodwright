import { CDPClient, connectDirect, launchDirect, type CDPEvent, type ConnectOptions, type LaunchOptions } from 'bloodwright-core';
import { chromium, devices, type Browser } from 'bloodwright-core/compat';
import { expect, test } from 'bloodwright-core/test';
import { attachDevTools } from 'bloodwright-core/devtools';
import { ensureDaemon, getDaemonStatus, sendDaemonRequest, startDaemonServer, stopDaemon } from 'bloodwright-core/daemon';
import * as directAlias from 'bloodwright-core/direct';
import { createMcpServer, startMcpServer, type McpOptions } from 'bloodwright-core/mcp';
import { findNativeBinary, getNativePlatform, NATIVE_PLATFORMS, spawnNativeBinary, supportsNativeBundle } from 'bloodwright-core/native';
import { chromium as nativeChromium, type Browser as NativeBrowser, type LaunchOptions as NativeLaunchOptions } from 'bloodwright-core/native-driver';
import { BrowserPool, reapZombieProfiles, type BrowserLeaseIds, type BrowserPoolOptions, type PoolStatus } from 'bloodwright-core/pool';
import { defineConfig, expect as fastExpect, mergeExpects, mergeTests, request as runnerRequest, runTests, test as fastTest, type APIRequestContext, type Clock, type Page, type Response, type StorageState, type TestInfo } from 'bloodwright-core/runner';
import { chromium as runnerChromium, devices as runnerDevices, type APIResponse, type AttachedBrowser, type DeviceDescriptor, type FrameLocator, type RouteFetchOptions, type RouteFulfillOptions } from 'bloodwright-core/runner';
import { ActionError, SessionManager, type ActionStatus, type SessionSnapshot } from 'bloodwright-core/session';
import { diffSnapshots, formatAriaTree, parseRef } from 'bloodwright-core/snapshot';

export async function check(endpoint: string): Promise<Browser> {
  const connectOptions: ConnectOptions = { timeout: 30_000 };
  const cdp: CDPClient = await connectDirect(endpoint, connectOptions);
  await cdp.send<{ product: string }>('Browser.getVersion');
  cdp.on('event', (event: CDPEvent) => event.method.toUpperCase());
  await cdp.close();
  const launchOptions: LaunchOptions = { engine: 'chromium', lowMemory: false, transport: 'websocket' };
  const local = await launchDirect(launchOptions);
  await local.close();
  const browser = await chromium.launch({ cdpUrl: endpoint });
  await browser.newContext(devices['Desktop Chrome']);
  return browser;
}

export const checkDirectAlias: typeof import('bloodwright-core') = directAlias;

export async function checkPool(daemonDir: string): Promise<PoolStatus> {
  const poolOptions: BrowserPoolOptions = { minBrowsers: 1, healthCheckIntervalMs: 0 };
  const pool = new BrowserPool(poolOptions);
  try {
    await pool.prewarm();
    const lease = await pool.acquire({ contextOptions: { disposeOnDetach: true } });
    await lease.client.send('Runtime.evaluate', { expression: '1' }, lease.sessionId);
    await lease.release();
    await pool.reapZombies();
    await reapZombieProfiles(daemonDir, { signal: AbortSignal.timeout(5_000) });
    return pool.status();
  } finally {
    await pool.close();
  }
}

export async function checkSession(daemonDir: string, url: string): Promise<SessionSnapshot> {
  const manager = new SessionManager({ idleTimeoutMs: 5_000 });
  const { snapshot: opened } = await manager.open({
    url, engine: 'chromium', profile: 'browser-profile', snapshot: 'full', maxNodes: 20, blockMedia: true, maxTabs: 2,
  });
  await manager.resize({ width: 390, height: 844 });
  await manager.emulateMedia({ colorScheme: 'dark' });
  const snapshot = await manager.snapshot({ diff: true, selector: 'main', viewportOnly: true, maxChars: 256 });
  const { outcome } = await manager.click({ target: 'button', force: true, snapshot: 'diff', interactive: true });
  const status: ActionStatus = outcome.status;
  if (status !== 'succeeded') throw new ActionError(outcome.evidence.reason ?? status, outcome);
  const batch = await manager.batch('default', {
    steps: [{ action: 'wait', target: 10 }, { action: 'click', target: 'button', force: true }, { action: 'reload' }], snapshot: 'diff',
  });
  const recovery = await manager.batch(undefined, {
    recovery: true, stopOnError: false,
    steps: [{ action: 'click', target: 'button', readiness: {
      read: ({ workflowId, stepIndex }) => workflowId.length > 0 && stepIndex === 0, maxAttempts: 2, timeoutMs: 100,
    } }],
  });
  for (const outcome of recovery.outcomes) {
    switch (outcome.outcome) {
      case 'completed': break;
      case 'pre-dispatch': String(outcome.reason); break;
      case 'unknown': {
        const reason: 'reconciliation-required' = outcome.reason;
        break;
      }
      default: outcome satisfies never;
    }
  }
  const checkpoint = Object.freeze({ verify: 'stepIndex === 1 && !!document.querySelector("form")' });
  const steps = Object.freeze([
    Object.freeze({ action: 'fill' as const, target: 'input', value: 'synthetic' }),
    Object.freeze({ action: 'click' as const, target: 'button', readiness: Object.freeze({
      read: () => false, maxAttempts: 3, timeoutMs: 1000,
    }) }),
  ]);
  const paused = await manager.batch(undefined, { recovery: true, steps, checkpoint });
  if (paused.checkpoint) {
    const resumed = await manager.batch(undefined, { recovery: true, steps, checkpoint, resume: paused.checkpoint.handle });
    const index: number | undefined = resumed.results[0]?.stepIndex;
  }
  await manager.closeAll();
  const initial = formatAriaTree([], { maxNodes: 20 }).lines;
  diffSnapshots(initial, snapshot.text.split('\n'));
  diffSnapshots(opened?.text.split('\n') ?? [], batch.snapshot?.text.split('\n') ?? []);
  const ref: string | null = parseRef('@e1');
  const server = await startDaemonServer({ daemonDir, idleTimeoutMs: 0, pool: { reapIntervalMs: 0 } });
  const { leaseId } = await sendDaemonRequest<BrowserLeaseIds>('poolAcquire', {}, { daemonDir });
  await sendDaemonRequest('poolRelease', { leaseId }, { daemonDir });
  await getDaemonStatus({ daemonDir });
  await ensureDaemon({ daemonDir });
  const result = await sendDaemonRequest<SessionSnapshot>('snapshot', { ref }, { daemonDir });
  await stopDaemon({ daemonDir });
  await server.stop();
  return result;
}

export async function checkMcp(options: McpOptions, listen = false): Promise<void> {
  const server = listen ? startMcpServer(options) : createMcpServer(options);
  await server.close();
  await server.closed;
}

export async function checkNative(): Promise<number | null> {
  const [platform, arch] = NATIVE_PLATFORMS[0].split('-');
  const target: string = getNativePlatform(platform, arch);
  const binaryPath = findNativeBinary({ platform, arch, includeBundled: supportsNativeBundle() });
  if (!target || !binaryPath) return null;
  return (await spawnNativeBinary(['--help'], { binaryPath })).code;
}

export async function checkNativeDriver(options: NativeLaunchOptions): Promise<NativeBrowser['backend']> {
  const browser = await nativeChromium.launch(options);
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    const response = await page.goto('about:blank', { waitUntil: 'load' });
    const status: number | undefined = response?.status();
    const value: string = await page.evaluate(async (code: number) => String(code), status ?? 0);
    await page.locator('input').fill(value);
    await page.close();
    await context.close();
    return browser.backend;
  } finally {
    await browser.close();
  }
}

export async function checkLaunchOptions(): Promise<void> {
  const browser = await chromium.launch({
    channel: 'chrome', chromiumSandbox: false, ignoreDefaultArgs: ['--disable-sync'], downloadsPath: 'downloads',
    proxy: { server: 'http://127.0.0.1:8000', bypass: '.example.com', username: 'user', password: 'pass' },
  });
  await browser.close();
}

export async function checkDevTools(manager: SessionManager): Promise<number> {
  const browser = await chromium.launch();
  const tools = await attachDevTools(await browser.newPage());
  await tools.capture();
  const { requests } = await tools.network({ clear: true });
  const { lcp } = await tools.lcp();
  await manager.open({ url: 'about:blank', capture: true });
  const { messages } = await manager.console({ clear: true });
  await manager.traceStop({ path: 'trace.json' });
  const { path: runTracePath } = await manager.runTraceStart({ path: 'run.json', includeInputValues: false });
  const { events, summary } = await manager.runTraceStop();
  const traced: number = summary.failed + events + runTracePath.length;
  void traced;
  await browser.close();
  return requests.length + messages.length + (lcp?.time ?? 0);
}

export async function checkRunner(paths: string[]): Promise<number> {
  return (await runTests(paths, { workers: '50%', headless: true, config: 'playwright.config.ts', project: ['chrome'] })).failed;
}

export async function checkRunnerConnect(endpoint: string) {
  await (await runnerChromium.connect(endpoint, { exposeNetwork: '*' })).close();
  await (await runnerChromium.connect({ wsEndpoint: endpoint, exposeNetwork: '<loopback>' })).close();
}

const desktop: DeviceDescriptor = runnerDevices['Desktop Chrome'];

const attachedTest = fastTest.extend<{}, { browser: AttachedBrowser }>({
  browser: [async ({}, use) => {
    const browser = await runnerChromium.connectOverCDP('http://127.0.0.1:9222', { timeout: 1000 });
    try { await use(browser); }
    finally { await browser.close(); }
  }, { scope: 'worker' }],
});
attachedTest('attached browser fixture', async ({ browser, page, context }) => {
  const attachedPage: Page = await browser.newPage();
  await attachedPage.close();
  await page.setContent('<h1>hi</h1>');
  await context.close();
});
export const deviceProject = defineConfig({ projects: [{ name: 'chromium', use: { ...desktop } }] });

export const runnerConfig = defineConfig({
  testDir: 'tests', testMatch: ['**/*.spec.ts', /example/], testIgnore: '**/manual/**',
  timeout: 30_000, expect: { timeout: 2_000 }, grep: /smoke/, grepInvert: [/slow/], retries: 1,
  workers: '50%', fullyParallel: true, forbidOnly: true,
  use: { baseURL: 'http://localhost:4000', headless: true, extraHTTPHeaders: { 'x-test': 'yes' } },
  webServer: [{ command: 'npm start', port: 4000, env: { NODE_ENV: 'test' }, cwd: '.', reuseExistingServer: true }],
  projects: [{ name: 'chrome', use: { storageState: 'fixtures/auth.json' } }],
});

fastTest.describe('lightweight runner types', () => {
  fastTest.use({ viewport: null, colorScheme: 'dark', reducedMotion: 'reduce', storageState: { origins: [] } });
  fastTest.beforeEach(async ({ page }: { page: Page }) => {
    await page.setContent('<button>Run</button>');
  });
  fastTest('types', async ({ page }, info) => {
    fastTest.setTimeout(info.timeout + 500);
    await fastExpect(page.getByRole('button', { name: /Run/ }).first()).not.toBeDisabled();
    fastExpect(await page.evaluate(n => n + 1, 1)).toBe(2);
    await page.keyboard.press('Tab');
    const { result } = await page.send<{ result: { value: string } }>('Runtime.evaluate', { expression: 'document.title' });
    fastExpect(result.value.trim()).toBe('');
    const navigated: Response | null = await page.goto('/users');
    const reloaded: Response | null = await page.reload({ timeout: 1_000 });
    const contentType: string | null | undefined = await reloaded?.headerValue('content-type');
    fastExpect(contentType).toBe(navigated?.headers()['content-type']);
    await page.waitForLoadState('domcontentloaded', { timeout: 1_000 });
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: null });
    await page.setViewportSize({ width: 1, height: 1 });
    const viewport: { width: number; height: number } | null = page.viewportSize();
    fastExpect(viewport?.width).toBe(1);
    await page.addInitScript((name: string) => name, 'x');
    const stylesheet = await page.addStyleTag({ content: 'input { display: block; }' });
    const tag: string = await stylesheet.evaluate(element => element.tagName);
    await stylesheet.dispose();
    fastExpect(tag).toEqual(fastExpect.stringContaining('STYLE'));
    fastExpect([tag]).toEqual(fastExpect.arrayContaining([tag]));
    const clock: Clock = page.clock;
    await clock.install({ time: new Date() });
    await clock.pauseAt('2030-01-01T00:00:00Z');
    await clock.fastForward('00:01');
    await clock.runFor(100);
    await clock.setFixedTime(0);
    await clock.setSystemTime();
    await clock.resume();
    const ready: number = await (await page.waitForFunction((n: number) => n, 1, { timeout: 1 })).jsonValue();
    const object = await page.evaluateHandle(() => ({ count: 1 }));
    const total: number = await page.evaluate(({ object, extra }) => object.count + extra, { object, extra: ready });
    const count: number = await object.evaluate((value, extra) => value.count + extra, total);
    const option = await page.locator('option').elementHandle();
    const matching: boolean = await option.evaluate((element, count) => element.index === count, count);
    void matching;
    await page.mouse.click(1, 2, { button: 'right' });
    await page.keyboard.type('a', { delay: 1 });
    await page.keyboard.insertText('b');
    const target = page.locator('input');
    const markup: string = await target.innerHTML({ timeout: 1_000 });
    fastExpect(markup).toBe('');
    const iframe: FrameLocator = page.frameLocator('iframe').nth(1).frameLocator('iframe');
    const child = page.mainFrame().childFrames()[0];
    await child.click('button', { strict: true, button: 'right' });
    await child.dispatchEvent('button', 'click', {}, { timeout: 1 });
    const chosen: string[] = await child.selectOption('select', 'a');
    await child.getByLabel('Name').fill(chosen[0]);
const childResponse = await child.goto('/page', { waitUntil: 'commit', referer: '/' });
childResponse?.status();
await child.waitForURL(url => url.pathname === '/page', { waitUntil: 'domcontentloaded' });
const size: number = await child.$$eval('p', (nodes, extra: number) => nodes.length + extra, 1);
await (await child.waitForSelector('p')).evaluate(node => node.id);
await (await child.$('p'))?.dispose();
const field = await child.waitForSelector('input');
await field.setChecked(true, { force: true });
await field.waitForElementState('stable', { timeout: 1 });
const shot: Buffer = await field.screenshot({ type: 'jpeg', quality: 50, mask: [page.locator('b')] });
const states: boolean[] = [await field.isChecked(), await page.isEditable('input', { strict: true }), await child.isHidden('input'), shot.length > 0];
(await field.ownerFrame())?.url();
await field.selectOption([field]);
page.frame({ url: /child/ })?.name();
await field.$eval('b', (node, extra: number) => node.id + extra, states.length);
const scriptType: string = await (await child.addScriptTag({ content: String(size) })).evaluate(script => script.type);
    await iframe.owner().contentFrame().getByLabel('Name', { exact: true }).fill('Bloodwright');
    await page.locator('main').frameLocator('iframe').first().getByRole('button', { name: 'Save' }).click();
    const alternatives = target.or(page.locator('textarea'));
    await alternatives.first().scrollIntoViewIfNeeded();
    const values: string[] = await alternatives.evaluateAll((elements: HTMLInputElement[], suffix: string) =>
      elements.map(element => element.value + suffix), '!');
    fastExpect(values).toBeInstanceOf(Array);
    await fastExpect(target).toBeEditable({ editable: true });
    await target.pressSequentially('keys', { delay: 10, timeout: 1_000 });
    await target.setInputFiles([{ name: 'upload.txt', mimeType: 'text/plain', buffer: Buffer.from('test') }]);
    await target.setInputFiles([]);
    await (await target.all())[0]?.press('Enter');
    await target.hover();
    await target.focus();
    const width: number | undefined = (await target.boundingBox())?.width;
    const id: string = await target.evaluate((element: { id: string }, suffix: string) => element.id + suffix, '!');
    await fastExpect(target).toBeFocused();
    await fastExpect(target).toHaveAttribute('hidden');
    await fastExpect(target).toHaveAttribute('id', /go/, { ignoreCase: true });
    await fastExpect(target).toHaveCSS('color', 'red', { pseudo: 'before' });
    await fastExpect(page).toHaveURL(url => url.pathname === '/', { ignoreCase: true });
    // @ts-expect-error Only strings name a class that an element contains.
    await fastExpect(target).toContainClass(/a/);
    await fastExpect(target).not.toBeAttached({ attached: false });
    await fastExpect(() => fastExpect(ready).toBe(1)).toPass({ timeout: 1, intervals: [1] });
    await fastExpect(target).toHaveCSS('color', /rgb/);
    await fastExpect.poll(() => ready, { timeout: 1 }).not.toBeNull();
    fastExpect({ id, width }).toMatchObject({ id });
    const custom = mergeExpects(fastExpect.extend({
      toBeTen(actual: number, slack: number) { return { pass: Math.abs(actual - 10) <= slack, message: () => this.utils.printReceived(actual) }; },
    }));
    custom(10, 'ten').not.toBeTen(0);
    await custom.poll(() => 10, { intervals: [1] }).toBeTen(0);
    await fastExpect(Promise.resolve([id])).resolves.toContainEqual(fastExpect.any(String));
    await fastExpect(Promise.reject(new Error(id))).rejects.toThrowError(id);
    fastExpect.soft.configure({ timeout: 1 })({ id }).toEqual(fastExpect.not.objectContaining({ width }));
    // @ts-expect-error A string is not a number.
    custom('10').toBeTen(0);
    fastExpect(ready).toBeGreaterThan(0);
    fastExpect(ready).toBeGreaterThanOrEqual(1n);
    await fastExpect.poll(() => ready).toBeGreaterThanOrEqual(1);
    fastExpect(ready).toBeLessThan(2);
    fastExpect(ready).toBeLessThanOrEqual(2);
    fastExpect(ready).toBeCloseTo(1, 0);
    fastExpect(ready).toBeDefined();
    fastExpect(undefined).toBeUndefined();
    fastExpect(NaN).toBeNaN();
    fastExpect({ ready }).toStrictEqual({ ready: 1 });
    fastExpect(() => { throw new TypeError(); }).toThrow(TypeError);
  });
});

fastTest('routing and storage types', async ({ browser, context, page, request }) => {
  const pageRequest: APIRequestContext = page.request;
  fastExpect(pageRequest).toBe(context.request);
  await page.route('**/proxy', async route => {
    const options: RouteFetchOptions = {
      url: '/api', method: 'POST', headers: { 'x-example': 'yes' }, postData: { example: true },
      maxRedirects: 0, maxRetries: 1, timeout: 1000,
    };
    const response: APIResponse = await route.fetch(options);
    const fulfillment: RouteFulfillOptions = { response, status: 201, body: await response.body() };
    await route.fulfill(fulfillment);
  });
  await page.route(url => url.pathname === '/api', async (route, request) => {
    if (route.request().isNavigationRequest()) await route.fallback({ headers: request.headers() });
    else if (request.method() === 'POST') await route.fulfill({ status: 200, json: request.postDataJSON() });
    else await route.abort('failed');
  }, { times: 1 });
  await context.route(/api/, route => route.continue({ postData: new Uint8Array(0) }));
  await context.unroute(/api/);
  await context.unrouteAll();
  await page.unroute('**/*');
  await page.unrouteAll();
  const state: StorageState = await context.storageState({ path: 'fixtures/auth.json' });
  const restored = await browser.newContext({ storageState: state });
  await restored.addCookies([{ name: 'a', value: 'b', url: 'https://example.org' }, ...await context.cookies()]);
  await restored.setHTTPCredentials({ username: 'user', password: 'pass', send: 'always' });
  restored.setDefaultNavigationTimeout(1_000);
  (await restored.waitForEvent('close', { timeout: 1 })).pages()[0]?.setDefaultTimeout(5);
  await restored.clearCookies({ name: /session/, domain: 'example.org', path: '/' });
  const standalone: APIRequestContext = await runnerRequest.newContext({ baseURL: 'https://example.org', storageState: state });
  const response = await standalone.post('/api', { data: { signedIn: true } });
  fastExpect(response.headersArray()).toBeDefined();
  await response.dispose();
  await standalone.dispose();
  await request.get('/health/live', { params: { ready: true } });
  await restored.request.get('https://example.org/admin', { maxRedirects: 0 });
  const owned = await browser.newPage({ timezoneId: 'Asia/Tokyo' });
  await owned.close();
  await restored.close();
});

test.use({ bloodwright: { engine: 'chromium', lowMemory: false }, channel: 'chrome' });

const extended = fastTest.extend<{ cart: number[]; splash: boolean }, { worker: number }>({
  worker: [async ({}, use, info) => { await use(info.workerIndex); }, { scope: 'worker' }],
  cart: async ({ worker }, use) => { await use([worker]); },
  splash: [false, { option: true }],
});
extended.use({ splash: true });
const labelsTest = fastTest.extend<{ label: string }>({ label: 'cart' });
const merged = mergeTests(extended, labelsTest);
merged.use({ splash: true });
merged.beforeEach(({ cart, label, worker, page }) => {
  const items: number[] = cart;
  const index: number = worker;
  const title: string = label;
  const mergedPage: Page = page;
  void [items, index, title, mergedPage];
  // @ts-expect-error Merging tests does not add arbitrary fixtures.
  worker.toUpperCase();
});
mergeTests(extended)('one source', ({ cart }) => { cart.push(1); });
mergeTests()('no sources', ({}) => {});
fastTest('details', { tag: '@a', annotation: { type: 'issue' }, lock: 'db' }, () => {
  fastTest.slow();
  fastTest.fixme(fastTest.info().retry > 0, 'flaky');
  fastTest.info().outputPath('a').toUpperCase();
});
fastTest.describe.parallel(() => { fastTest.fail('known', () => fastTest.abort('stop')); });
extended.afterAll(({ worker }, info: TestInfo) => {
  fastExpect(worker).toBe(info.parallelIndex);
});
extended('extended types', ({ cart }, info) => {
  fastExpect(cart[0]).toBe(info.workerIndex);
  fastExpect(info.titlePath.at(-1)).toBe(info.title);
});
extended('page shorthand types', async ({ page }) => {
  await page.click('button', { timeout: 100 });
  const value: string = await page.inputValue('input', { timeout: 100 });
  await page.press('input', value);
});
fastTest('ARIA snapshot types', async ({ page }) => {
  const text: string = await page.ariaSnapshot();
  const [node] = await page.ariaSnapshotJSON({ mode: 'ai', depth: 2, boxes: true });
  const locator = page.getByRef(node.ref ?? '');
  const target: string = await locator.ariaSnapshot({ timeout: 100, signal: new AbortController().signal });
  const role: string = (await locator.ariaSnapshotJSON({ mode: 'default' }))[0].role;
  void [text, target, role];
});
fastTest('context settings and page event types', async ({ page, context, isMobile, browserName }) => {
  const mobile: boolean = isMobile;
  const browser: 'chromium' | 'firefox' | 'webkit' = browserName;
  await context.setOffline(mobile);
  await context.addInitScript(value => { console.log(value); }, browser);
  await page.waitForTimeout(20);
  const download = await page.waitForEvent('download', file => file.suggestedFilename() === 'file.txt');
  const path: string = await download.path();
  await download.saveAs(path);
});

test('types', async ({ page, browser }) => {
  await expect(page.getByRole('button')).toBeVisible();
  await browser.close();
});
