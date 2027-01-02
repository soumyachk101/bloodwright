# bloodwright-core

**Stable `0.7.2`.**

Run browser tests and automate over direct CDP with Chrome, Chromium, Edge, Brave, [Blood Browser](https://github.com/context-dot-dev/blood-browser), or another CDP-compatible browser. Playwright is not required.

## Run tests

Requires Node.js 22.4+ and an installed CDP-compatible browser.

```sh
npm install -D bloodwright-core
npx bloodwright test ./tests
```

Install locally before running `npx bloodwright` so it uses this package's binary, not the unrelated npm package named `bloodwright`. The [lightweight runner](#lightweight-runner) supports a subset of Playwright specs.

## Use direct CDP

Run `npm install bloodwright-core` to add it as a runtime dependency.

```ts
import { launchDirect } from 'bloodwright-core';

const cdp = await launchDirect({ engine: 'chromium' });
try {
  console.log(await cdp.send('Browser.getVersion'));
} finally {
  await cdp.close();
}
```

Omit `engine` to use Blood Browser by default. The optional npm dependency `@context-dot-dev/blood-browser` supplies its native binary on supported platforms. If Blood Browser is unavailable, headless launches use `chrome-headless-shell` from Playwright's browser cache, as Playwright does; run `npx bloodwright install` to download it. Headed launches, launches with a `profile` or an extension, and machines without the shell use Chrome, Chromium, Edge, or Brave. `channel`, `executablePath`, and `BLOODWRIGHT_BROWSER_PATH` always win. Set `engine: 'chromium'` (CLI: `--engine chromium`) to skip Blood Browser, set `executablePath` or `BLOODWRIGHT_BROWSER_PATH` to select a binary, or pass `cdpUrl` to attach to a running browser.

`bloodwright-core/direct` remains a backward-compatible alias. For Playwright APIs, use the [optional compatibility adapter](#playwright-compatibility). The CLI and MCP use direct CDP by default and accept snapshot refs, CSS selectors, and `text=` selectors.

The package is ES modules only: on Node.js older than 22.12, set `"type": "module"` in your `package.json`.

## Act and observe in one request

Replace the example URL and selectors with those for your app.

```sh
bloodwright open https://example.test/form --block-media --max-tabs 3 --snap --max-nodes 80
bloodwright click 'button' --snap-diff --max-nodes 80 --json
bloodwright batch '[{"action":"fill","target":"input","value":"Ada"},{"action":"press","target":"input","key":"Enter"}]' --snap
bloodwright snapshot --max-nodes 80 --max-chars 4000 --selector main --viewport-only
```

- `--snap` adds a full snapshot to a mutation's response; `--snap-diff` compares with the latest compatible snapshot for that tab, falling back to a full snapshot if there is no matching baseline or the diff does not fit the budget. Use the same snapshot options across calls to keep the baseline compatible. These flags work with `open`, `click`, `fill`, `type`, `press`, `hover`, `select`, `back`, `forward`, and `reload`.
- `batch` accepts a JSON array of those actions and `wait`. Steps run in order without interleaving with other requests for that session. It stops at the first error and reports the zero-based step index; add `--snap` or `--snap-diff` to observe the final state after a successful batch. If the action succeeds but the snapshot fails (for example, the action removes the scoped element), the response preserves the action result and reports `snapshotError`.
- Snapshot limits and filters work on standalone and fused snapshots: `--max-nodes` and `--max-chars` bound the returned text, `--selector` scopes it to the first matching CSS element in the main document, and `--viewport-only` omits nodes without a box intersecting the viewport. A truncation marker signals omission; only included refs can be used. Output budgets do not bound Chrome's full accessibility-tree collection.
- `open --block-media` blocks browser requests classified as images, fonts, or media before navigation and leaves scripts enabled. It is opt-in because it can change page rendering.
- `open --max-tabs N` or `BLOODWRIGHT_MAX_TABS` sets a cap enforced by Bloodwright tab creation, evicting the least recently active tab other than the new active tab. Daemon sessions expire after 15 idle minutes by default; set `BLOODWRIGHT_IDLE_TIMEOUT_MS` to override session expiry (`0` disables per-session expiry). Queued and active requests keep a session alive.
- `resize <width> <height>` sets the viewport in CSS pixels and `color-scheme light|dark` sets `prefers-color-scheme`. Both apply to every open tab until the session closes, also after `open` relaunches the browser. A new popup that the page opens can load before the settings are applied; switching to it with `tab switch` applies them. `resize 390 844` checks a phone-width layout. The device pixel ratio is 1, and touch and the mobile user agent are not emulated.

MCP equivalents are `browser_open` with `blockMedia` and `maxTabs`, `browser_snapshot` with `maxNodes`, `maxChars`, `selector`, and `viewportOnly`, `browser_resize` with `width` and `height`, `browser_emulate_media` with `colorScheme`, and the mutating tools with `snapshot: "full"` or `"diff"` plus the same snapshot options. `browser_batch` takes `steps` (up to 64), the same snapshot options, and optional `stopOnError: false` to continue and record errors per step.

### Action outcomes

The CLI (`--json`), Node and native MCP servers, and Node `SessionManager` expose the same `outcome` contract for browser actions. An outcome contains `status` (`succeeded`, `failed` or `uncertain`), `retrySafe` and `evidence` with the action, dispatch status, target and URLs when available, and the failure reason when applicable. A plain `select` returns `{ values, outcome }`. Node errors throw `ActionError` with `.outcome`; CLI JSON and MCP action errors return `{ error, outcome }`.

Only a confirmed pre-dispatch failure is safe to retry. Never automatically repeat a completed action or one whose result was lost after dispatch. A successful browser action is not proof of a site's business result: verify a submission or payment by observing the resulting state. Batches report outcomes for the batch and each attempted step. With the optional Playwright driver, failures after delegation are conservatively uncertain because Playwright does not expose the exact command dispatch boundary.

### Same-session batch checkpoints

The JavaScript `SessionManager` accepts a separately enabled in-memory checkpoint on an already open Chromium page. The caller retains the frozen plan and checkpoint settings. Use an explicit synchronous, repeatable local readiness read where a temporary pre-dispatch interruption can occur.

```js
const checkpoint = Object.freeze({
  budgetMs: 20_000,
  maxAttempts: 4,
  verify: 'stepIndex === 1 && document.querySelector("#name")?.value === "Example"',
});
const steps = Object.freeze([
  Object.freeze({ action: 'fill', target: '#name', value: 'Example' }),
  Object.freeze({
    action: 'click', target: '#submit',
    readiness: Object.freeze({
      read: () => isLocalFixtureReady(), maxAttempts: 4, timeoutMs: 500,
    }),
  }),
]);
const options = { recovery: true, checkpoint, steps };
const first = await manager.batch('default', options, signal);
if (first.checkpoint) {
  await waitForLocalFixture({ signal }); // Caller-owned and bounded.
  const resumed = await manager.batch('default', { ...options, resume: first.checkpoint.handle }, signal);
  // A second pause requires the new handle from resumed.checkpoint.
}
```

The trusted `verify` expression must be synchronous, read-only and return exactly `true` for the original `stepIndex` about to resume. Use it to check the application state that makes dispatch safe. Bloodwright checks the live browser, page and main document around that observation. A remote page can still change as an action is dispatched. Use this API only with trusted automation inputs and observable postconditions.

Copy neither the settings nor the steps for resume. The handle is an opaque in-process object and is consumed by one matching call. An intervening operation on the session, document replacement, browser disconnect, session close, abort or expiry invalidates a paused workflow. A cached snapshot reference cannot be used as a target. Checkpoint mode supports fill, click, hover, select, type, press and wait, with metadata-only results. Navigation steps, snapshots and active run tracing are outside this mode. It stops on an unknown or permanent failure even if `stopOnError` is false.

`results` contains verified completion indices in order. `outcomes` adds the current interruption or unknown outcome. A temporary incomplete read with attempts left returns a paused handle. Completed indices are skipped during resume. Stale handles reject with `invalid-checkpoint`, and invalid configuration rejects with `invalid-checkpoint-options`. Abort rejects with the caller's reason. A deadline during an action produces an unknown outcome. Reconciliation is required for unknown outcomes.

The manager retains up to 32 paused checkpoints across all sessions. `checkpointMaxEntries` can reduce that capacity to an integer from 1 through 32. At capacity the oldest paused record is evicted. A claimed record leaves the paused store before execution. Each plan is capped at 256 steps. Paused retention ends at the earlier of the original execution deadline and a finite TTL from the first pause. The TTL defaults to five minutes and can be reduced with `ttlMs`. The monotonic execution budget defaults to 60 seconds and includes time queued and paused. `maxAttempts` defaults to 8 and includes the first call. Valid ranges are 1–300000 ms for TTL, 1–60000 ms for total budget and 1–100 attempts. Resuming cannot renew these limits.

Checkpoints keep only local identity and completion metadata. The caller owns the frozen inputs, and prior raw values and observations are never reconstructed. Recovery never automatically replays completed or uncertain actions. Application-level exactly-once delivery requires an application-level contract.

The CLI and MCP drive the browser over direct CDP. For other Playwright selectors (`role=`, `>>`, `:has-text()`, XPath) or Playwright's actionability waits, install the optional `playwright` package and set `BLOODWRIGHT_DRIVER=playwright`. The direct driver matches CSS in the main document only, does not wait for a moving element to stop, and rejects an obscured click at once. `text=Sign in` matches case-insensitive substrings, `text="Sign in"` the exact text, and `text=/sign\s+in/i` a regular expression. The CLI daemon reads it when the daemon starts. `bloodwright mcp --warm` launches the default browser at startup, so the first `browser_open` with the same launch options does not wait for it; the browser closes with the server.

```ts
import { SessionManager } from 'bloodwright-core/session';

const manager = new SessionManager({ maxTabs: 3, idleTimeoutMs: 60_000 });
try {
  await manager.open({ url: 'https://example.com', snapshot: 'full', maxNodes: 80 });
  const result = await manager.batch('default', {
    steps: [{ action: 'reload' }, { action: 'wait', target: 'h1' }],
    snapshot: 'diff', maxNodes: 80,
  });
  console.log(result.error ?? result.snapshotError ?? result.snapshot?.text);
} finally {
  await manager.closeAll();
}
```

The programmatic API also accepts `blockMedia` and `maxTabs` on `open` and accepts snapshot options on standalone `snapshot()` and mutating methods. Outside the daemon, idle expiry defaults to off unless set via the constructor or environment.

## Local agent run traces

```js
await manager.runTraceStart({ session: 'debug', path: 'artifacts/run.json' });
try {
  await manager.open({ session: 'debug', url: 'https://example.com', snapshot: 'full' });
  await manager.click({ session: 'debug', target: '@e999' });
} finally {
  const { path, events, summary } = await manager.runTraceStop({ session: 'debug' });
  console.log(path, events, summary);
}
```

The versioned JSON records completed operations in order, including sanitized inputs, errors, action outcomes, requested observations, and page changes. A batch is one event with nested entries for attempted steps. The summary counts all completed events by status; `actions` counts top-level events with an action outcome. `snapshotChanged` is `null` when no comparable snapshot was captured. The file is initialized at start and replaced after each event, so you can inspect it before stopping. Only one trace can be active per session; `close()` and `closeAll()` finalize active traces.

Redaction is on by default. `includeInputValues: true` includes fill, type and eval values with secret-pattern scrubbing still enabled; `redact: false` disables scrubbing. Review a trace before sharing it, since arbitrary page text and unknown secret formats cannot reliably be identified. See the [agent guide](../../docs/AGENTS.md#local-agent-run-traces) for CLI and MCP usage. Local run traces are distinct from the DevTools performance trace below.

## Lightweight runner

`npx bloodwright test ./tests --workers 2 --executable-path /path/to/chrome` runs a subset of Playwright specs without loading Playwright. Of 1,010 Playwright `1.66.1` APIs and behaviors checked on `main` at commit `982e9f4`, it supports 1005, partly supports 1, and lacks 4. Some unsupported options are ignored without an error, so read the [coverage report](https://github.com/raihankhan-rk/bloodwright/blob/main/evals/playwright-api/README.md) before you move a suite. It redirects ESM imports of `@playwright/test` and `bloodwright-core/test`, runs headlessly by default, and gives every test a fresh context. By default it uses half of the CPU cores as workers, as Playwright does; a run that needs only one worker stays in the CLI process.

This runner supports the `page`, `context`, and `browser` fixtures, custom test- and worker-scoped fixtures through `test.extend()`, `testInfo`, `test.skip()`, `fixme()`, `fail()`, `slow()`, `abort()` and `info()`, tags and annotations, CSS and basic DOM role/text locators, and hooks. Use `test.use()` for `viewport`, `baseURL`, `colorScheme`, `reducedMotion`, `headless`, `extraHTTPHeaders`, `storageState`, `geolocation`, `permissions`, `userAgent`, `javaScriptEnabled`, `locale`, `offline`, `deviceScaleFactor`, `hasTouch`, `isMobile`, `screen`, `httpCredentials`, `navigationTimeout`, `actionTimeout`, `acceptDownloads`, `bypassCSP`, `contrast`, `forcedColors`, `serviceWorkers`, `locateOnlyVisible`, `reuseContext`, `contextOptions`, and `ignoreHTTPSErrors`. `launchOptions`, `channel` and `connectOptions` also work, but not inside `test.describe()`, as in Playwright. A file's `launchOptions` replaces the config's. Keep using `playwright test` with the adapter for Playwright APIs and config options outside this subset.

With `reuseContext: true`, tests in a worker share a page as in Playwright, with three intended differences. Bloodwright clears granted permissions, offline mode and the headers of `context.setExtraHTTPHeaders()` before the next test, while Playwright carries them over. In a browser shared through `connectOptions`, Bloodwright keeps the page only within one worker's connection, while Playwright also keeps it for the next worker or run that connects. With a Playwright server, a test whose `viewport`, `userAgent`, `screen` or media options differ from the previous test's gets a new page.

A config, project, `use` or context option this runner does not support stops the run when it could change a result, such as `webServer.ignoreHTTPSErrors`. Specs load as in Playwright: TypeScript, JSX, CommonJS, decorators, `tsconfig` paths and `build.external`. Custom reporters run as in Playwright, and so do its `list`, `line`, `dot`, `failures`, `github`, `json`, `junit`, `html`, `blob`, `perfetto` and `null` reporters. `bloodwright merge-reports` merges the blob reports of shards, and `bloodwright show-report` opens an HTML report. Without a `reporter` setting, tests are reported with `list`, or `dot` when `CI` is set. `--reporter summary` prints only failures and a line with the counts. Settings that only change output, such as `updateSourceMethod` and the `coverage` reporter, are listed in a warning and ignored.

With multiple workers and a config file, tests in each spec stay together unless `fullyParallel` is enabled. Without a config, that is also the default; once you pass `--workers`, independent tests are assigned to the next available worker and specs with `beforeAll` or `afterAll` stay together. A spec with `test.describe.serial()` always stays on one worker in declaration order. After a failed test, the other tests continue in a new worker process, as in Playwright. The rest of a serial suite is skipped, and the suite retries as a whole.

The supported subset includes:

- Page: `emulateMedia` (`colorScheme`, `reducedMotion`, `media`), `viewportSize`, `setViewportSize`, `addInitScript`, `waitForFunction`, `mouse`, `touchscreen.tap`, and `keyboard.press`, `down`, `up`, `type`, and `insertText`.
- Frames and handles: `page.mainFrame()` and `page.frames()`. A frame has locators, navigation and waits (`goto()`, `waitForURL()`, `waitForNavigation()`, `waitForLoadState()`, `waitForSelector()`), `content()`, `setContent()`, `title()`, `addScriptTag()`, `addStyleTag()`, `frameElement()`, `$()`, `$$()`, `$eval()`, `$$eval()`, `evaluate()`, `evaluateHandle()`, `waitForFunction()`, and the actions and reads that take a selector, such as `frame.click()`. `ElementHandle` has the same actions, reads and queries, and `waitForElementState()`, `screenshot()` and `ownerFrame()`. `JSHandle` has its whole Playwright API, and `evaluateHandle()` also works on pages and locators. This covers `@axe-core/playwright`.
- Routing: `page.route()` and `context.route()` accept globs, regexes, or URL predicates. Handlers can `fulfill()`, `continue()`, `abort()`, or `fallback()`. Remove them with `unroute()` or `unrouteAll()`.
- Storage state: `context.storageState({ path, indexedDB, opfs })` captures cookies and local storage for every origin the context visited, plus IndexedDB and OPFS on request. Restore it with `browser.newContext({ storageState })`, `test.use({ storageState })`, config `use.storageState`, or `context.setStorageState()`. Session storage is not included, and the `credentials` option throws.
- Context state: `cookies()`, `addCookies()`, `clearPermissions()`, `setExtraHTTPHeaders()`, `setHTTPCredentials()`, `setDefaultTimeout()` and `setDefaultNavigationTimeout()` work as in Playwright.
- Clock: `page.clock.install`, `fastForward`, `runFor`, `pauseAt`, `resume`, `setFixedTime`, and `setSystemTime`. The fake clock persists across page navigations.
- Locator: `hover`, `focus`, `evaluate`, `boundingBox`, `pressSequentially`, `all`, and `setInputFiles`, alongside the actions and queries declared in the package types.
- Value assertions: every Playwright value matcher and asymmetric matcher, `not`, `resolves`, `rejects`, `expect.soft`, `expect.poll`, `expect.extend`, `expect.configure`, `expect(callback).toPass`, custom messages, and `mergeExpects`, with Playwright's comparison rules and failure messages. Snapshot and screenshot matchers are not included.
- Web assertions: every Playwright locator, page and API response assertion with its options, including `toHaveRole`, `toHaveAccessibleName`, `toHaveJSProperty`, `toHaveURL` with a predicate, and `toBeOK`, with Playwright's rules and failure messages. A strict mode error lists the matching elements without suggesting locators for them. `toMatchAriaSnapshot` takes a template string, not a snapshot file.
- TypeScript: `enum` and `const enum` declarations work in specs and imported TypeScript modules without extra Node flags.

`page.viewportSize()` synchronously returns the configured `{ width, height }` (1280 × 720 by default). With `test.use({ viewport: null })` it returns `null` until you call `page.setViewportSize()`. It takes no arguments and does not measure the browser window.

With more than one worker and `chrome-headless-shell`, up to four workers share one browser process. Every test still has its own BrowserContext, and workers reach the browser through the runner's private CDP pipe, so no debugging port opens. Projects share a browser when their launch options are equal. Some things stay separate:

- Full Chrome gets one browser per worker, because tests that mostly navigate ran 20% to 45% slower when they shared it.
- The clipboard, browser traces and browser-level CDP commands belong to a whole browser. A spec that mentions one of them, itself or in a project file it imports, runs in a browser of its worker's own. Code in `node_modules` is not checked.
- If a test ends the shared browser, the tests it interrupted in other workers run again with a browser of their own, without using up a retry. Tests in a serial suite count as failed instead.

`--no-share-browser` gives every worker its own browser, and `--share-browser` makes all workers share one, with any Chromium browser and without the clipboard check.

Between tests, a worker passes its page on to the next test when nothing in it needs a fresh one. It replaces the page after 50 tests, or once the page's heap is over 32 MiB, because a kept page also keeps memory of earlier tests.

An unhandled rejection, an error thrown in a timer, or a `process.exit()` fails the test that caused it, and the rest of the run continues. If a worker process dies, its running test fails (or is retried) and a new worker runs the remaining tests. With one worker, tests run in the CLI process, so a native crash still ends the run.

### Use an existing Chromium CDP browser

Override the worker-scoped `browser` fixture to attach the lightweight runner to a trusted CDP browser you started separately:

```ts
import { chromium, test as base } from '@playwright/test';

export const test = base.extend({
  browser: [async ({}, use) => {
    const endpoint = process.env.BLOOD_BROWSER_CDP_URL;
    if (!endpoint) throw new Error('Set BLOOD_BROWSER_CDP_URL');
    const browser = await chromium.connectOverCDP(endpoint, { timeout: 5000 });
    try {
      await use(browser);
    } finally {
      await browser.close();
    }
  }, { scope: 'worker' }],
});
export { expect } from '@playwright/test';
```

The default `context` and `page` fixtures use the override and create an isolated context for each test. Each worker has its own connection. `browser.close()` closes contexts made through that connection and detaches. The external process and any unrelated pages or contexts keep running. The runner also detaches its worker's attachments during cleanup, including when fixture setup or teardown throws.

Pass a browser-level `ws:` or `wss:` URL, or an `http:` or `https:` discovery URL for `/json/version` on the same host and port. Discovery rejects redirects. The optional timeout must be a positive integer in milliseconds and defaults to 30,000. A failed attachment fails the fixture without falling back to a local launch. URL user information and fragments are rejected.

The lightweight export supports `chromium.connectOverCDP(endpoint, { timeout })`. It exposes `newContext()`, `newPage()`, and `close()` on the returned browser. For explicit lightweight types, import `chromium`, `test`, and `type AttachedBrowser` from `bloodwright-core/runner` and use `base.extend<{}, { browser: AttachedBrowser }>(...)`. This API excludes custom connection headers, Playwright protocol connections, Firefox, WebKit, and pre-existing context enumeration. Spec import errors still fail collection for the run.

Pass `--grep <pattern>` (`-g`) to run only tests whose describe and test titles match. A plain pattern is a case-insensitive regular expression; `/pattern/flags` uses the given flags. Pass `--durations` to print every result with its duration.

The runner looks for `playwright.config.{ts,mts,js,mjs,cjs}` in the current directory. Pass `--config <path>` (`-c`) to use a different file or directory. A config can use `defineConfig` from `@playwright/test` or `bloodwright-core/runner`. Supported options are `testDir`, `testMatch`, `testIgnore`, `timeout`, `expect.timeout`, `expect.toPass`, `workers` (number or percentage), `retries`, `retryStrategy`, `repeatEach`, `maxFailures`, `globalTimeout`, `failOnFlakyTests`, `shard`, `tag`, `grep`, `grepInvert`, `forbidOnly`, `fullyParallel`, `globalSetup`, `globalTeardown`, `metadata`, `outputDir`, `preserveOutput`, `snapshotDir`, `snapshotPathTemplate`, `respectGitIgnore`, `use`, `webServer`, and `projects` with `dependencies`, `teardown` and their own `workers` and `webServer`. Use `--project <name>` to select a project (repeat it to select multiple projects); its dependencies run too, unless you pass `--no-deps`. Run `bloodwright --help` for the Playwright flags that `test` takes, such as `--shard`, `--retries`, `--last-failed` and `file:line`. Project and test-level `use` settings override the top-level defaults; explicit CLI launch flags take precedence.

The programmatic `runTests()` entry point supports one run per process. Start a new process for each run so imported setup modules execute again.

### DevTools diagnostics

`bloodwright-core/devtools` wraps standard CDP domains for console, network, cookie, performance, accessibility, and memory debugging. It accepts a Playwright Chromium page or a lightweight runner page.

```ts
import { attachDevTools } from 'bloodwright-core/devtools';

const devtools = await attachDevTools(page);
await devtools.capture(); // record from here on, across navigations
await page.goto('https://example.com');

console.log(await devtools.console()); // logs, uncaught errors, and browser issues
console.log(await devtools.network()); // headers, including Cookie and Set-Cookie
console.log(await devtools.cookies()); // includes HttpOnly cookies
console.log(await devtools.lcp()); // LCP timing breakdown and element issues
console.log(await devtools.a11y()); // accessibility tree, missing names, low contrast
console.log(await devtools.memory());
await devtools.heapSnapshot('page.heapsnapshot');
await devtools.startTrace();
await page.reload();
await devtools.stopTrace('trace.json'); // open in the DevTools Performance panel
await devtools.detach();
```

The CLI has the same tools for a named session:

```sh
bloodwright open https://example.com --capture
bloodwright console [--clear]
bloodwright network [--clear]
bloodwright cookies [--all] [--clear]
bloodwright perf
bloodwright a11y
bloodwright memory
bloodwright heap-snapshot page.heapsnapshot
bloodwright trace start
bloodwright reload
bloodwright trace stop trace.json
```

Console and network history starts with `open --capture` or the first `console` or `network` command, and keeps the latest 1,000 entries each. `network --clear` keeps requests still in flight. `cookies --clear` deletes the listed cookies: the current page's, or with `--all` every cookie in the context. Add `--json` for full records. Use a separate `--session` for a clean profile with its own cookies.

Network records, cookies, traces, and heap snapshots can contain credentials; handle the output as sensitive. The contrast check is a heuristic for text on solid backgrounds, not a full accessibility audit. These wrappers are tested on Chrome and Chromium. Blood Browser support depends on [blood-browser#833](https://github.com/context-dot-dev/blood-browser/issues/833); domains it rejects are listed in `unsupported`.

To connect to a running browser:

```ts
import { connectDirect } from 'bloodwright-core';

const cdp = await connectDirect(cdpUrl);
try {
  console.log(await cdp.send('Browser.getVersion'));
} finally {
  await cdp.close();
}
```

Use `launchDirect()` to start a local browser instead. It uses a private CDP pipe on POSIX and WebSocket on Windows. Pass `{ transport: 'websocket' }` to opt into WebSocket locally. Connecting to an existing browser with `cdpUrl` or `connectDirect()` still uses WebSocket.

## Playwright compatibility

Run `npm install bloodwright-core playwright` and use `import { chromium } from 'bloodwright-core/compat'` to keep Playwright's APIs. This adapter uses your installed Playwright; the [API counts](#lightweight-runner) cover only the standalone runner. Full Playwright parity has not been established. For speed and memory, including the suites where Bloodwright uses more, see the [benchmarks](https://github.com/raihankhan-rk/bloodwright/blob/main/benchmarks/README.md#playwrights-default-headless-shell-and-full-chrome).

### Launch options

`chromium.launch` also accepts these options; others throw.

- `channel`: run an installed `chrome`, `msedge` (and their `-beta`, `-dev`, `-canary` builds), or `chromium` (from `npx playwright install chromium`). `executablePath` takes precedence.
- `chromiumSandbox`: `false` adds `--no-sandbox`. Unlike Playwright, the sandbox is on by default. Ubuntu 23.10 and later blocks the sandbox of browsers it does not know, so there `chrome-headless-shell` uses the sandbox helper that comes with Google Chrome, Edge, Brave, or Debian's Chromium, or the one in `CHROME_DEVEL_SANDBOX`. The sandbox cannot start at all without a usable helper there (GitHub-hosted runners have none), as root, or in a container that blocks user namespaces, as Docker does by default. In those cases it depends on the entry point. `bloodwright test`, `bloodwright-core/test`, and `bloodwright-core/compat` run the browser without its sandbox, as Playwright does, and print a warning: a page that exploits a browser bug can then reach everything that the user's account or the container can. The CLI, the MCP server, and the direct APIs keep the sandbox: they use a browser that can start it, or fail with advice. Set `chromiumSandbox: true` to require the sandbox everywhere.
- `ignoreDefaultArgs`: `true` or a list of flags to drop from Bloodwright's defaults. The CDP and profile flags it needs are always kept.
- `proxy`: `{ server, bypass, username, password }`. Credentials apply to contexts created with `browser.newContext` or `browser.newPage`, not the browser's default context.
- `downloadsPath`: directory for downloaded files. Playwright also keeps its temporary artifacts there.
- `autoplay`: `true` lets audio and video play without a user gesture.
- `muteAudio`: `true` silences audio output; media still plays.

`autoplay` and `muteAudio` are Bloodwright options for Chromium-family launches. See [audio and video](https://github.com/raihankhan-rk/bloodwright/blob/main/docs/MIGRATION.md#audio-and-video).

### Playwright Test

To keep the full Playwright Test runner, install `@playwright/test` as a dev dependency, import `test` and `expect` from `bloodwright-core/test`, and run `npx playwright test`. Chromium projects launch through Bloodwright; Firefox and WebKit projects use stock Playwright. Set Bloodwright's options with `use: { bloodwright: { engine: 'chromium' } }`.

See the [migration guide](https://github.com/raihankhan-rk/bloodwright/blob/main/docs/MIGRATION.md) and the [repository](https://github.com/raihankhan-rk/bloodwright) for more. Licensed under Apache 2.0.
