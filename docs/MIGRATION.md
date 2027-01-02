# Migrate from Playwright

## Pick your path

| If you want to… | Start here |
| --- | --- |
| Run supported Playwright specs without installing Playwright | [Run tests](#run-tests) |
| Send CDP commands without Playwright | [Raw CDP without Playwright](#raw-cdp-without-playwright) |
| Keep your JS/TS or Python Playwright APIs and let Bloodwright launch the browser | [Swap the import](#swap-the-import) |
| Connect to a running browser, including from Java or .NET | [Attach over CDP](#attach-over-cdp) |
| Keep stock Playwright and launch a specific Chromium-family binary | [Override the executable](#override-the-executable) |

The Playwright examples assume your usual test setup. Compatibility depends on the selected browser's CDP and web-platform behavior.

## Run tests

Install locally (Node.js 22.4+) before running `npx`, so it uses Bloodwright's binary instead of the unrelated npm package named `bloodwright`:

```sh
npm install -D bloodwright-core
npx bloodwright test ./tests
```

The [lightweight runner](../packages/bloodwright/README.md#lightweight-runner) supports a subset of Playwright Test: 1005 of 1,010 APIs and behaviors checked, with 1 more partly supported. Some unsupported options are ignored without an error, so check the [coverage report](../evals/playwright-api/README.md) first. For Playwright configs, projects, or unsupported APIs, keep your Playwright setup and use the [adapter](#swap-the-import).

<details>
<summary>Install from source</summary>

To try unreleased JavaScript changes, pack the package from a checkout with `npm pack ./packages/bloodwright`, then install the resulting tarball in your application with `npm install /path/to/bloodwright-core-<version>.tgz`.

To try unreleased Python changes, run `python -m pip install './python[playwright]'` from the repository root. Omit `[playwright]` for raw CDP only.

</details>

## Swap the import

As of 0.3.0, the package root is direct CDP. If you used to import `chromium`, `devices`, or Playwright types from `bloodwright-core`, switch those imports to `bloodwright-core/compat`. Install with `npm install bloodwright-core playwright`. The separate `bloodwright-core/test` entry point for the full Playwright Test adapter is unchanged.

To switch from stock Playwright in JS/TS:

**Before**

```ts
import { chromium } from 'playwright';
const browser = await chromium.launch();
```

**After**

```ts
import { chromium } from 'bloodwright-core/compat';
const browser = await chromium.launch();
```

In Python 3.10+, install with `pip install 'bloodwright[playwright]'` or `uv add 'bloodwright[playwright]'`. Change `playwright.sync_api` to `bloodwright.sync_api` (or `playwright.async_api` to `bloodwright.async_api`). Keep `sync_playwright` or `async_playwright` and your existing launch call. See the [sync quickstart](../python/README.md#playwright-quickstart), or try the async API with Chrome or Chromium on your PATH:

```python
import asyncio
from bloodwright.async_api import async_playwright

async def main():
    async with async_playwright() as p:
        browser = await p.chromium.launch(engine="chromium")
        page = await browser.new_page()
        await page.set_content("<title>Bloodwright quickstart</title>")
        print(await page.title())
        await browser.close()

asyncio.run(main())
```

Java and .NET use the stock bindings: [attach](#attach-over-cdp) or [override the executable](#override-the-executable).

| Launch option (JS / Python) | What it does |
| --- | --- |
| `engine` | `auto` (default) looks for Blood Browser first, then Chrome, Chromium, Edge, or Brave on PATH. Set `blood` or `chromium` to restrict the search. |
| `executablePath` / `executable_path` | Select a binary explicitly. You can also set `BLOODWRIGHT_BROWSER_PATH`. |
| `cdpUrl` / `cdp_url` | Attach instead of launching. Closing the connection doesn't shut down the remote browser. |
| `lowMemory` / `low_memory` | Local Chromium-family launches default to low-memory flags. Set `lowMemory: false` / `low_memory=False` to opt out. |
| `autoplay` | `true` lets audio and video play without a user gesture. Off by default, as in stock Playwright. Chromium-family launches only. |
| `muteAudio` / `mute_audio` | `true` silences audio output; media still plays. Chromium-family launches only. |

Managed Chromium-family launches go through Playwright's own launcher and pipe transport, adding Bloodwright's flags. Only Blood Browser, `cdpUrl`, and launches that open a startup page attach over CDP. Bloodwright always passes Playwright's own automation switches, so pages aren't throttled in the background and headless pages report a mouse-like pointer, as in stock Playwright. Low-memory flags disable background networking, component updates, sync, built-in component extensions, Chromium's field-trial test config, the back/forward cache, and the preloaded omnibox popup. On Linux they also run the network service inside the browser process. Extensions loaded through `args` are unaffected. Your `--enable-features` and `--disable-features` values are merged with the defaults.

A browser Bloodwright launches uses a temporary profile and stops when closed. A managed Chromium-family browser also exits if the launching process dies (in Python, this requires `bash` on Linux or macOS). As in stock Playwright, a managed Chromium-family browser starts without a window or page unless `args` includes a URL or `--app=`. Raw CDP clients can create a page with `Target.createTarget`.

Also as in stock Playwright, `browser.contexts()` (`browser.contexts` in Python) on a managed launch lists only the contexts you create. It includes the browser's default context when `args` opens a page or `ignoreDefaultArgs` removes `--no-startup-window`, and when you attach with `cdpUrl` or `connectOverCDP`.

See [compatibility limits](#compatibility-limits) before migrating other launch options.

## Audio and video

Bloodwright doesn't mute Chrome. By default, Chrome's autoplay policy rejects unmuted `play()` calls and keeps an `AudioContext` suspended until the user interacts with the page. Launch with `autoplay` to test media without that gesture:

```ts
const browser = await chromium.launch({ engine: 'chromium', autoplay: true });
```

```python
browser = p.chromium.launch(engine="chromium", autoplay=True)
```

Sound goes to the machine's audio output, also when headless; add `muteAudio` / `mute_audio` to silence it. Pass `headless: false` / `headless=False` to watch the page (this needs a display). Codec support depends on the browser build: open-source Chromium builds usually lack H.264 and AAC, which Google Chrome includes. These options don't apply to `cdpUrl`; start that browser with `--autoplay-policy=no-user-gesture-required` yourself. Blood Browser ignores them, and its media support depends on upstream.

## Attach over CDP

Supply the HTTP discovery or WebSocket URL of an existing CDP-compatible browser instead of launching one. For example, Blood Browser can expose one with `blood-browser serve --cdp`. Keep debugging endpoints private and use trusted endpoints only.

| Binding | Startup line |
| --- | --- |
| JS/TS | `const browser = await chromium.connectOverCDP(cdpUrl);` |
| Python (sync) | `browser = p.chromium.connect_over_cdp(cdp_url)` |
| Java | `Browser browser = playwright.chromium().connectOverCDP(cdpUrl);` |
| .NET | `var browser = await playwright.Chromium.ConnectOverCDPAsync(cdpUrl);` |

## Override the executable

Keep Playwright's Chromium launcher and point it at an installed Chromium-family executable. The executable must support Playwright's Chromium launch flags and pipe transport. For a WebSocket-only CDP browser, [attach over CDP](#attach-over-cdp) or [swap the import](#swap-the-import).

| Binding | Startup line |
| --- | --- |
| JS/TS | `const browser = await chromium.launch({ executablePath: browserPath });` |
| Python (sync) | `browser = p.chromium.launch(executable_path=browser_path)` |
| Java | `Browser browser = playwright.chromium().launch(new BrowserType.LaunchOptions().setExecutablePath(java.nio.file.Paths.get(browserPath)));` |
| .NET | `var browser = await playwright.Chromium.LaunchAsync(new() { ExecutablePath = browserPath });` |

## Raw CDP without Playwright

Use these clients when you need protocol commands rather than Playwright APIs such as locators. Both support a local launch or an attach; a direct attach accepts a WebSocket or HTTP discovery URL. The direct clients do not accept custom request headers.

Install with `npm install bloodwright-core` or `pip install bloodwright` (no Playwright peer or Python extra needed). `bloodwright-core/direct` remains a backward-compatible alias.

```ts
import { connectDirect } from 'bloodwright-core';
const cdp = await connectDirect(cdpUrl);
try {
  console.log(await cdp.send('Browser.getVersion'));
} finally {
  await cdp.close();
}
```

```python
from bloodwright import connect_direct

with connect_direct(cdp_url) as cdp:
    print(cdp.send("Browser.getVersion"))
```

For local launch, use `launchDirect` / `launch_direct` with the same browser selection options. The JavaScript client emits `event` for CDP events. The synchronous Python client queues events received while waiting for a command. Both Python entry points accept `max_events` (default 256); when the queue fills, it keeps the newest events and increments `client.dropped_events`. Set `max_events=0` to count events without retaining them.

<details>
<summary>Playwright protocol — planned (Phase 4)</summary>

Bloodwright does not yet ship a Playwright-protocol server. With a compatible server, Playwright Test (JS/TS) would use `PW_TEST_CONNECT_WS_ENDPOINT="$ws_url" npx playwright test` without a test-code change. Set `ws_url` to the server's WebSocket endpoint. Other clients would use the stock Playwright calls:

| Binding | Startup line |
| --- | --- |
| JS/TS | `const browser = await chromium.connect(wsUrl);` |
| Python (sync) | `browser = p.chromium.connect(ws_url)` |
| Java | `Browser browser = playwright.chromium().connect(wsUrl);` |
| .NET | `var browser = await playwright.Chromium.ConnectAsync(wsUrl);` |

The Playwright-protocol endpoint is **not** a CDP URL. Match the Playwright client and server protocol versions.

</details>

## Bot detection and user agents

Bloodwright does not hide automation. It adds no stealth patches and does not change the user agent. Sites with bot protection can detect it the same way they detect stock Playwright.

Measured with `bloodwright-core` `0.1.0-alpha.4`, Playwright `1.66.1`, Chromium `161.0.8219.4`, and Blood Browser `0.1.12` on Linux:

| Browser | Default user agent | Other signals |
| --- | --- | --- |
| Chromium, headless | `... HeadlessChrome/161.0.0.0 Safari/537.36`, the same string stock Playwright sends with `channel: 'chromium'` | `navigator.webdriver` is `true` |
| Chromium, `headless: false` | `... Chrome/161.0.0.0 Safari/537.36` | `navigator.webdriver` is `true` |
| Blood Browser | `... Chrome/151.0.0.0 Safari/537.36 blood-browser/0.1`, which no other browser sends | `navigator.webdriver` is `true`, `navigator.userAgentData.brands` is `blood-browser`, the WebGL renderer is `Blood software rasterizer`, there are no plugins, and `window.chrome` is undefined |

The Playwright `userAgent` context option works with both browsers. On Blood Browser it replaces the user agent string but not the client hints brand or the WebGL renderer, so a fingerprinting script can still identify it.

Use Bloodwright on sites you own or are allowed to automate. If a site blocks automation, ask its owner for access or an allowlisted test environment.

## WebDriver BiDi browsers

Bloodwright's own launcher, direct client, CLI, and MCP server speak CDP. Browsers that speak only [WebDriver BiDi](https://w3c.github.io/webdriver-bidi/), such as [Hemoglobin](https://github.com/G-man3207/Hemoglobin), run through the stock Playwright `firefox` export with the `moz-firefox` channel:

```ts
import { firefox } from 'bloodwright-core/compat';
const browser = await firefox.launch({ channel: 'moz-firefox', executablePath: '/path/to/hemo' });
```

```python
from bloodwright.sync_api import sync_playwright

with sync_playwright() as p:
    browser = p.firefox.launch(channel="moz-firefox", executable_path="/path/to/hemo")
```

These launches get no Bloodwright flags, discovery, or `cdpUrl` attach. Playwright's BiDi support is incomplete whatever the browser; check the browser's own list of what is missing over BiDi. Set `BLOODWRIGHT_TEST_BIDI` to a BiDi browser's executable to run the live checks.

## Compatibility limits

- The managed launcher supports `headless`, `args`, `env`, `timeout`, and the browser selection options above. In JS/TS it also supports `slowMo`, `channel`, `chromiumSandbox`, `ignoreDefaultArgs`, `proxy`, and `downloadsPath` ([details](../packages/bloodwright/README.md#launch-options)). Other Playwright-specific launch options and persistent contexts are not managed by Bloodwright. Playwright's JavaScript Firefox and WebKit exports (and Python binding equivalents) remain stock Playwright, including [WebDriver BiDi browsers](#webdriver-bidi-browsers).
- CDP attachment (Blood Browser, `cdpUrl`, startup pages) has lower fidelity than Playwright's native protocol. Stock Playwright supplies the locator, waiting, and assertion logic, but results still depend on the chosen browser's behavior and CDP coverage. Live CI exercises Chrome; validate your own flows on other browsers before switching.
- Blood Browser `0.1.12` loads at most 1,024 ES modules per page, so large unbundled apps (such as Vite dev servers) can fail to load lazy routes. Run those suites on Chrome or Chromium.
- Review the [security limitations](../SECURITY.md) and [parity roadmap](ARCHITECTURE.md).
