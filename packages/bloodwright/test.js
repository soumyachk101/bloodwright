import { launch, withBloodwright } from './launch.js';
import { loadPeer } from './playwright-peer.js';

const { chromium: testChromium, test: base, ...runner } = loadPeer('@playwright/test');
export const {
  _android, _baseTest, _electron, _utilityTest, defineConfig, devices, errors, expect,
  firefox, mergeExpects, mergeTests, request, selectors, webkit,
} = runner;
export const chromium = withBloodwright(testChromium, { replacesPlaywright: true });

// Launches through the runner's own `playwright` so tracing, screenshots, and `use` options keep applying.
// The `proxy` use option of the running test or hook, which outranks a launch proxy.
let useProxy;

export const test = base.extend({
  _bloodwrightProxy: [async ({ proxy }, use) => {
    useProxy = proxy;
    await use();
  }, { auto: 'all-hooks-included' }],
  bloodwright: [{}, { option: true, scope: 'worker' }],
  browser: [async ({ playwright, browserName, headless, channel, launchOptions, connectOptions, bloodwright }, use) => {
    let browser;
    if (connectOptions) {
      browser = await playwright[browserName].connect(connectOptions.wsEndpoint, {
        ...connectOptions,
        launchOptions: { ...launchOptions, headless, channel },
      });
    } else if (browserName !== 'chromium') {
      browser = await playwright[browserName].launch();
    } else {
      const options = { ...launchOptions, ...bloodwright, headless };
      if (channel !== undefined) options.channel = channel;
      browser = await launch(playwright.chromium, options, { replacesPlaywright: true, useProxy: () => useProxy });
    }
    await use(browser);
    await browser.close({ reason: 'Test ended.' });
  }, { scope: 'worker', timeout: 0 }],
});

export default test;
