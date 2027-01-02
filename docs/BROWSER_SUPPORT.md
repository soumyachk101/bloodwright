# Tested browser support

These results cover Bloodwright's CDP paths, not overall browser or Playwright parity. The live runs used headless Linux x86-64, Node.js 22.12.0, and Python 3.12.16. Remote CDP tests attach to a separate browser process on loopback; they do not establish compatibility with hosted providers.

| Tested browser or driver | Build | JS passed / failed / skipped / timed out | Python passed / failed / skipped | Native probe; integration tests passed / failed |
| --- | --- | --- | --- | --- |
| Chrome | Google Chrome for Testing 156.0.8078.47 | 160 / 0 / 13 / 0 | 30 / 0 / 1 | Passed; 10 / 0 |
| Playwright Chromium | Google Chrome for Testing 161.0.8219.4 (Playwright 1.66.1, revision 1260) | 160 / 0 / 13 / 0 | 30 / 0 / 1 | Passed; 10 / 0 |
| Edge | Microsoft Edge 159.0.4402.72 | 157 / 3 / 13 / 0 | 29 / 1 / 1 | Passed; 10 / 0 |
| Brave | Brave Browser 159.1.101.68 | 164 / 0 / 14 / 0 | 30 / 0 / 1 | Passed; 10 / 0 |
| Blood Browser | 0.1.13 | 147 / 10 / 13 / 3 | 27 / 3 / 1 | Passed; 8 / 2 |
| Native Blood driver | 0.5.1, built with Blood 0.0.26 and Clang 18.1.8 | — | — | 10 driver unit tests passed |

Suite totals include browser-independent tests. The JS suite skips live native tests unless a driver path is set; the dedicated native runs skipped none. Python counts are by test method; the Blood Browser run reported three failure entries from one media method and two errors from other methods.

- **supported** — the named capability passed a live test or a repeatable live check on this build.
- **partial** — a tested subset works; see the stated limitation.
- **unsupported** — the path does not offer this capability by design.
- **untested** — not verified; the reason is stated where it appears.

## Browser × path overview

Statuses describe the basic workflow for each path. See the capability tables for evidence and exceptions.

| Browser or endpoint | [Direct CDP](#direct-cdp) | [Test runner](#test-runner-bloodwright-test) | [CLI](#cli) | [MCP](#mcp) | [Native Blood](#native-blood-driver) |
| --- | --- | --- | --- | --- | --- |
| Chrome | supported | supported | supported | supported | supported |
| Playwright Chromium | supported | supported | supported | supported | supported |
| Edge | supported | supported | supported | supported | supported |
| Brave | supported | supported | supported | supported | supported |
| Blood Browser | supported | supported | partial | partial | partial |
| Remote CDP (`cdpUrl`) | supported | unsupported | supported | supported | unsupported |
| Firefox / WebKit / WebDriver BiDi | unsupported | unsupported | unsupported | unsupported | unsupported |

The optional [`bloodwright-core/compat` and `bloodwright-core/test` Playwright adapters](../packages/bloodwright/README.md#playwright-compatibility) are separate from these five paths. Firefox, WebKit, and WebDriver BiDi are handled through Playwright. The BiDi integration tests use `BLOODWRIGHT_TEST_BIDI`, not `BLOODWRIGHT_TEST_CHROME`.

## Direct CDP

The JS/TS and Python clients expose raw protocol commands, not Playwright locators or assertions. A pipe is available only for a locally spawned browser; attaching uses WebSocket, with optional HTTP discovery.

| Capability | Chrome | Playwright Chromium | Edge | Brave | Blood Browser | Evidence |
| --- | --- | --- | --- | --- | --- | --- |
| Local POSIX pipe launch and evaluation | supported | supported | supported | supported | supported | [launcher.test.js](../packages/bloodwright/test/launcher.test.js): startup page over the direct CDP pipe |
| Local WebSocket launch and browser version query | supported | supported | supported | supported | supported | [launcher.test.js](../packages/bloodwright/test/launcher.test.js): forced WebSocket transport; for Edge, see the [version-neutral check](#repeat-the-edge-direct-cdp-check). |
| Raw CDP navigation, evaluation, PNG screenshot, and accessibility tree | supported | supported | supported | supported | supported | [test_bloodwright.py](../python/tests/test_bloodwright.py): `test_direct_navigation_evaluation_screenshot_accessibility_and_cleanup` |
| Attach over WebSocket via HTTP discovery; close without stopping the browser | supported | supported | supported | supported | supported | [launcher.test.js](../packages/bloodwright/test/launcher.test.js) and [test_bloodwright.py](../python/tests/test_bloodwright.py) remote-attach tests; for Edge, see the [version-neutral check](#repeat-the-edge-direct-cdp-check). |
| Apply `autoplay`/`muteAudio` launch flags | supported | supported | supported | supported | unsupported | [test_bloodwright.py](../python/tests/test_bloodwright.py): `test_direct_launch_applies_media_flags` (flag application, not codec coverage). The Blood Browser engine ignores these options. Attach cannot set launch flags. |
| Launch a headed browser | untested | untested | untested | untested | unsupported | These headless Linux runs did not exercise GUI launch. Blood Browser is headless-only. |

Edge launched and attached successfully. Three JS assertions and one Python assertion expected a `Chrome` product string, but Edge returned `Edg/159.0.4402.72`; the version-neutral check passed.

## Test runner (`bloodwright test`)

The standalone CLI runner launches its own browser and does not expose a remote endpoint option.

| Capability | Chrome | Playwright Chromium | Edge | Brave | Blood Browser | Evidence |
| --- | --- | --- | --- | --- | --- | --- |
| Navigate and interact through locators, keyboard, and mouse | supported | supported | supported | supported | supported | [runner.test.js](../packages/bloodwright/test/runner.test.js) (workflow locators); [runner-api.test.js](../packages/bloodwright/test/runner-api.test.js) (live page and input APIs) |
| Read the configured viewport with `page.viewportSize()` | untested | supported | untested | untested | untested | [runner-api.test.js](../packages/bloodwright/test/runner-api.test.js) covers default, custom and null viewports and resizing. This separate check ran only on Playwright Chromium 159.0.8154.6 on macOS arm64. |
| Use hooks, fresh contexts, and multiple workers | supported | supported | supported | supported | supported | [runner.test.js](../packages/bloodwright/test/runner.test.js): hook order, fresh contexts, and worker results |
| Clean up browser processes, worker processes, and profiles on signals | supported | supported | supported | supported | supported | [runner.test.js](../packages/bloodwright/test/runner.test.js): signal cleanup. |
| Run Playwright-style specs | partial | partial | partial | partial | partial | [runner-api.test.js](../packages/bloodwright/test/runner-api.test.js) exercises the standalone runner's [API subset](../packages/bloodwright/README.md#lightweight-runner), not full Playwright compatibility. See the [measured coverage](../evals/playwright-api/README.md). |

## CLI

This is the Node CLI and its daemon with the default direct CDP driver.

| Capability | Chrome | Playwright Chromium | Edge | Brave | Blood Browser | Evidence |
| --- | --- | --- | --- | --- | --- | --- |
| Open, evaluate, snapshot/diff, click and fill using refs or CSS | supported | supported | supported | supported | supported | [optional-playwright.test.js](../packages/bloodwright/test/optional-playwright.test.js) (packed CLI without Playwright); [daemon-cli.test.js](../packages/bloodwright/test/daemon-cli.test.js) (daemon session and live remote snapshot/eval). Blood Browser also reached these checks before failing later on a scoped snapshot. |
| Batch actions, change tabs, and navigate history | supported | supported | supported | supported | partial | [optional-playwright.test.js](../packages/bloodwright/test/optional-playwright.test.js): Blood Browser passed the batch assertions but failed on a scoped snapshot before the tab/history checks. |
| Preserve sessions across CLI processes and persist a local profile | supported | supported | supported | supported | supported | [daemon-cli.test.js](../packages/bloodwright/test/daemon-cli.test.js): profile persistence and separate CLI invocations. A profile cannot be set when attaching. |
| Recover after daemon SIGKILL and remove orphaned profile directories | supported | supported | supported | supported | supported | [daemon-cli.test.js](../packages/bloodwright/test/daemon-cli.test.js): crash recovery. |
| Inspect console, network, cookies, performance, accessibility, and memory; record traces and heap snapshots | supported | supported | supported | supported | supported | [devtools.test.js](../packages/bloodwright/test/devtools.test.js): CLI DevTools over direct CDP passed on all five. |
| Scope snapshots by selector or viewport; stitch cross-site iframe snapshots | supported | supported | supported | supported | partial | [daemon-cli.test.js](../packages/bloodwright/test/daemon-cli.test.js), [optional-playwright.test.js](../packages/bloodwright/test/optional-playwright.test.js), and the shared [session.test.js](../packages/bloodwright/test/session.test.js). Blood Browser supports plain snapshots but failed these variants. |
| Attach using `open --cdp-url`, snapshot and evaluate; close without stopping the browser | supported | supported | supported | supported | supported | [daemon-cli.test.js](../packages/bloodwright/test/daemon-cli.test.js): live WebSocket CDP attach |

## MCP

This is the Node stdio MCP server with the default direct CDP driver, not `mcp --native`.

| Capability | Chrome | Playwright Chromium | Edge | Brave | Blood Browser | Evidence |
| --- | --- | --- | --- | --- | --- | --- |
| Open, snapshot/diff, click and fill refs, batch, and close | supported | supported | supported | supported | partial | [mcp.test.js](../packages/bloodwright/test/mcp.test.js): live stdio test passed on all five. Blood Browser additionally timed out on one click that navigated in [native-mcp.test.js](../packages/bloodwright/test/native-mcp.test.js)'s comparison with Node MCP. |
| Return a PNG screenshot over MCP | supported | supported | supported | supported | supported | [mcp.test.js](../packages/bloodwright/test/mcp.test.js): PNG response in the live stdio test |
| Scope snapshots by selector or viewport; stitch cross-site iframe snapshots | supported | supported | supported | supported | partial | [session.test.js](../packages/bloodwright/test/session.test.js) tests the session implementation shared by CLI and MCP. Blood Browser supports plain snapshots but failed these variants. |
| Attach with `browser_open` and `cdpUrl`, snapshot, and close without stopping the browser | supported | supported | supported | supported | supported | [mcp.test.js](../packages/bloodwright/test/mcp.test.js): live attach via HTTP discovery |

## Native Blood (`driver/`)

[Native Blood](../driver/README.md) is a driver, not Blood Browser. Its probe owns the browser it launches, and native MCP drives a locally launched browser over a pipe without Node. The native CLI uses the local Node daemon for selected commands and delegates unsupported commands and daemon startup to Node. It delegates `--cdp-url` too, so remote attach is not a native path.

| Capability | Chrome | Playwright Chromium | Edge | Brave | Blood Browser | Evidence |
| --- | --- | --- | --- | --- | --- | --- |
| Launch and query `/json/version` with `probe` | supported | supported | supported | supported | supported | [Repeat the native probe](#how-to-repeat-these-checks); ran successfully on all five. |
| Native CLI commands over the local Node daemon socket | supported | supported | supported | supported | supported | [native-cli.test.js](../packages/bloodwright/test/native-cli.test.js): live CLI parity |
| Native MCP snapshots, actions, diagnostics, profiles, and pre-warm | supported | supported | supported | supported | partial | [native-mcp.test.js](../packages/bloodwright/test/native-mcp.test.js): 6 of 8 passed on Blood Browser. Cross-site nested iframe coverage failed, and the parity test failed when Node MCP timed out while native MCP returned a snapshot. |
| Native MCP hover, select, screenshots, or multiple tabs | unsupported | unsupported | unsupported | unsupported | unsupported | [Native MCP limits](../driver/README.md#native-mcp-server): these tools are not exposed. |

## Known failures from live runs

- **Edge:** `launcher.test.js` (forced WebSocket and HTTP discovery), `optional-playwright.test.js` (packed direct entry), and Python's `test_remote_attach_keeps_browser_running` assert `Chrome` in the CDP product. Edge reports `Edg/159.0.4402.72`. These are branding assertions, not CDP connection failures.
- **Blood Browser:** `DOMSnapshot.captureSnapshot` is missing: scoped CLI snapshots fail, and DOM fast-path and fused scoped snapshot checks fail. The Node session and native MCP tests also fail to stitch cross-site nested iframe content. Node MCP timed out on `Input.dispatchMouseEvent` during a navigation click in parity testing; native MCP returned the new snapshot.
- **Blood Browser media and adapters:** The three JS autoplay tests timed out after 30 seconds; Python playback returned `NotSupportedError`. The optional JS and Python Playwright adapters' launch/cleanup assertions and the separate `bloodwright-core/test` integration failed where `SystemInfo.getProcessInfo` did not return a `browser` entry. The standalone runner's live workflows passed.

## How to repeat these checks

From the repository root, use Node.js 22 and Python 3.10 or newer. Choose the absolute path to an installed browser, and check its `--version` first. Some tests have Chrome-specific assertions; compare failures with the notes above. Use trusted fixtures and no credentials with Blood Browser.

```sh
# JS/TS
(
  cd packages/bloodwright
  npm ci --ignore-scripts
  npm run typecheck && BLOODWRIGHT_TEST_CHROME=/path/to/browser npm test
)

# Python
python3 -m venv ~/.venvs/bloodwright
~/.venvs/bloodwright/bin/python -m pip install './python[playwright]'
BLOODWRIGHT_TEST_CHROME=/path/to/browser ~/.venvs/bloodwright/bin/python -m unittest discover -s python/tests
```

The suites start their own loopback CDP browser for the remote-attach tests. To run only the CLI and MCP attach tests after installing dependencies:

```sh
(
  cd packages/bloodwright
  BLOODWRIGHT_TEST_CHROME=/path/to/browser node --test --test-concurrency=1 \
    --test-name-pattern='(CLI attaches|MCP attaches)' test/daemon-cli.test.js test/mcp.test.js
)
```

For the native checks, install [Blood 0.0.26 and Clang 16+](../driver/README.md) on Linux x86-64. The native CLI and MCP tests need both executable paths:

```sh
(
  cd driver
  blood check
  blood test
  blood build -o ./build/bloodwright
  BLOODWRIGHT_BROWSER_PATH=/path/to/browser ./build/bloodwright probe
)
(
  native="$PWD/driver/build/bloodwright"
  cd packages/bloodwright
  BLOODWRIGHT_TEST_NATIVE_CLI="$native" BLOODWRIGHT_TEST_CHROME=/path/to/browser \
    node --test --test-concurrency=1 test/native-cli.test.js test/native-mcp.test.js
)
```

### Repeat the Edge Direct CDP check

Run from `packages/bloodwright` with Edge installed. This checks the CDP response and that the external process still responds after client close, without assuming a product name.

```sh
BLOODWRIGHT_TEST_CHROME=/path/to/edge node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { connectDirect, launchDirect } from 'bloodwright-core';
import { launchBrowser } from './launcher.js';

const options = { executablePath: process.env.BLOODWRIGHT_TEST_CHROME, timeout: 10_000 };
const local = await launchDirect({ ...options, transport: 'websocket' });
try {
  assert.ok((await local.send('Browser.getVersion')).product);
  console.log('Edge: local direct WebSocket launch and version query passed');
} finally {
  await local.close();
}

const external = await launchBrowser(options);
try {
  const endpoint = 'http://' + new URL(external.endpoint).host;
  const attached = await connectDirect(endpoint, { timeout: 5_000 });
  try {
    assert.ok((await attached.send('Browser.getVersion')).product);
  } finally {
    await attached.close();
  }
  const stillRunning = await connectDirect(endpoint, { timeout: 5_000 });
  try {
    assert.ok((await stillRunning.send('Browser.getVersion')).product);
    console.log('Edge: direct HTTP discovery, attach, close, and reconnect passed');
  } finally {
    await stillRunning.close();
  }
} finally {
  await external.close();
}
JS
```
