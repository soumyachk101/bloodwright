# Playwright API coverage

This measures `bloodwright test`, the standalone runner that works without Playwright, on `main` at commit `982e9f4` against Playwright `1.66.1`. `main` can have runner APIs that the latest npm release lacks. It does not measure the `bloodwright-core/compat` and `bloodwright-core/test` adapters, which run on an installed Playwright.

**Of 1,010 public APIs and behaviors checked, Bloodwright supports 1005, partly supports 1, and lacks 4.**

On Playwright's own page tests, run at commit dfdecc9, 512 of the 2,440 that pass on stock Playwright pass on Bloodwright (21%).

## Counts by area

<!-- counts:start -->

| Area | Supported | Partial | Missing | Total |
|---|---:|---:|---:|---:|
| Locators and selectors | 110 | 0 | 0 | 110 |
| Page and page objects | 201 | 0 | 0 | 201 |
| Frames and handles | 105 | 0 | 0 | 105 |
| Network and API requests | 101 | 0 | 0 | 101 |
| Context, browser, launch | 163 | 0 | 4 | 167 |
| Assertions | 81 | 0 | 0 | 81 |
| Test declarations, testInfo, fixtures | 77 | 0 | 0 | 77 |
| Config, projects, use options, loading | 110 | 1 | 0 | 111 |
| CLI and reporters | 57 | 0 | 0 | 57 |
| **Total** | **1005** | **1** | **4** | **1010** |

<!-- counts:end -->

When a parent such as `Frame` (60 entries) or `ElementHandle` (37) has no usable entry point, all its members count as missing, so they weigh more in the count than in real suites.

## Run the checks

You need Node.js 22.12 or later, `openssl`, and Chrome or Chromium. From the repository root:

```sh
npm ci --ignore-scripts --prefix packages/bloodwright
(cd packages/bloodwright && npx playwright install ffmpeg)
node evals/playwright-api/run.mjs --strict
```

This runs the same checks on stock Playwright and on Bloodwright, and prints the share of the mapped APIs that Bloodwright fully supports. With `--strict` it exits 1 if an API in [supported.txt](supported.txt) regressed, or if a check fails on stock Playwright and so proves nothing. Failed checks that matter for that decision run up to three times.

- **One API:** `--only Locator.click` runs the checks whose id contains that text and prints each result.
- **Another commit:** `--ref dfdecc9` checks Bloodwright as it was at that commit. It reproduces the first published counts: 272 supported, 89 partial, 649 missing.
- **Faster:** `--engine bloodwright` skips stock Playwright.

## Add a newly supported API

1. Implement it, then run its checks with `--only`. All of them must pass.
2. Add checks for behavior the existing ones miss. Each check must also pass on stock Playwright.

Do not edit the counts or `supported.txt`. After a merge, CI on `main` adds newly supported APIs to `supported.txt` and rewrites the counts in this report, the READMEs and the migration guide, so parallel pull requests do not conflict. If an API should no longer count as supported, remove its line from `supported.txt` in the same pull request.

Checks live in two places. Any new file in either is picked up, so a new file also avoids conflicts:

- [checks](checks): page-level checks, `P('Class.member#aspect', async ({ page, context, browser, S }) => { ... })`, where `S` is the address of the fixture server.
- [projects](projects): checks that run a small test project through the command line, for test declarations, config, CLI flags and reporters.

The id before `#` must be in [apis.json](apis.json), the list of the mapped APIs.

## Intended differences

Bloodwright differs from Playwright 1.66.1 here on purpose, so `UseOption.reuseContext` counts as partial. All three apply only with `reuseContext: true`:

- **State between tests:** Playwright carries granted permissions, offline mode and the headers of `context.setExtraHTTPHeaders()` into the next test. Bloodwright clears them.
- **Shared browsers:** with `connectOptions`, Playwright's server keeps the page for the next worker or run that connects. Bloodwright keeps it only for the tests of one worker's connection. No check covers this one.
- **Playwright servers:** in a browser of a Playwright server, a test whose `viewport`, `userAgent`, `screen` or media options differ from the previous test's gets a new page. Playwright keeps the page. No check covers this one.

## Gaps most likely to break real suites

This section and the next describe commit dfdecc9. Later commits close some of these gaps; the list of [every API](#every-api) is current.

| # | Gap | What happens today |
|---|---|---|
| 1 | Selectors beyond CSS: XPath, `>>` chains, `:visible`, `:nth-match()`, `id=` | Throws a syntax or "unsupported engine" error |
| 2 | `filter()` and `locator()` with `has`, `hasNot`, `hasNotText`, `visible` | **Option is ignored**, so the locator matches too much |
| 3 | `locator(sel, { hasText })` | **Option is ignored** |
| 4 | `getByRole` with `checked`, `disabled`, `expanded`, `level`, `pressed`, `selected`, `includeHidden`, `description` | **Option is ignored** |
| 5 | `locale`, `permissions`, `userAgent`, `isMobile`, `launchOptions`, `ignoreHTTPSErrors` and similar | **Accepted, no effect** |
| 6 | `page.on()` for request, download, popup, worker | Handler never runs |
| 7 | `page.waitForSelector()` | Not a function |
| 8 | `clear()`, `blur()`, `selectText()`, `setChecked()`, `tap()` | Not a function |
| 9 | `force: true` | Still waits for the covered element and times out |
| 10 | `testInfo` beyond title, file, retry, timeout and indexes; `test.info()` | Undefined |
| 11 | `test.slow`, `test.fixme`, `test.fail`, `test.info` | Not a function; can stop the whole file from loading |
| 12 | `toBeInViewport`, `toHaveRole`, `toHaveAccessibleName`, `toHaveValues` and similar | Not a function |
| 13 | `expect.any`, `expect.objectContaining` and similar | Not a function |
| 14 | `expect().resolves` and `.rejects` | Undefined |
| 15 | `reporter` in the config; `--reporter` | Config value has no effect; the flag is rejected |
| 16 | `context.cookies()`, `addCookies()` | Not a function |
| 17 | `globalSetup`; project `dependencies` | **Never run / order not kept**, without an error |
| 18 | Trace, screenshot and video on failure | **Accepted, no file is written** |
| 19 | `toHaveScreenshot`, `toMatchSnapshot` | Not a function |

## Gaps that can give a wrong pass

Bloodwright gives no error in these cases, so check for them before you trust a passing suite.

- **Ignored locator options:** see rows 2 to 4 above.
- **`trial: true`:** really clicks the element.
- **`page.evaluate()` with a `Date`:** returns `{}`, and a `Date` argument does not arrive as a `Date`.
- **Config keys with no effect:** `shard` runs every test on every shard. `failOnFlakyTests`, `maxFailures` and `repeatEach` also do nothing.
- **Project `teardown`:** ran before the tests that depend on its setup.
- **`browserName: 'firefox'` and `channel`:** the tests run on the given Chromium anyway.

Three more defects stop or break suites that use supported-looking calls:

- **Strict page methods:** `page.click('button')` throws when two elements match. Playwright uses the first.
- **URL globs:** `page.waitForURL('**/b')` times out. A RegExp or function works.
- **Worker crash:** an unhandled rejection or `process.exit` ends the whole run with no results. Playwright fails that test and continues.

## Cross-check with Playwright's own page tests

The tests in Playwright's `tests/page` were bundled outside its repository. Of 2,658 tests, stock Playwright passed 2,440, skipped 27 and failed 191. Most of those 191 need image baselines, internal helpers or matchers that the bundle did not include. The table covers only the 2,440 that passed.

| Result on Bloodwright | Tests |
|---|---:|
| Passed | 512 |
| Failed | 1,376 |
| Started and never finished | 35 |
| Did not run | 517 |

- **Did not run:** mostly files that failed to load, or tests that ask for the missing `headless` fixture. `expect-builtins` and `expect-boolean` account for 364. The shim may have caused 36, in `page-request-fulfill` and `page-request-intercept`.
- **Not a real-suite pass rate:** these tests use old handle APIs heavily. `page.$`, `page.$eval` and `page.evaluateHandle` alone are the first error in 376 failures.
- **Shim:** missing runner calls such as `test.fixme` and `test.slow` were filled in so the tests could load.

## How each API was checked

- **Supported** means every check passes, **partial** means some do, **missing** means none do.
- **Signature only:** a few checks for interactive or rare APIs, such as `Debugger.next`, only prove that the method exists.
- **Left out of the counts:** Android and Electron methods, plain data fields and the single device names.

The [page-tests](page-tests) directory holds the scripts for the cross-check above, which use the paths of the original machine, and Bloodwright's results. The stock Playwright output was not kept. The 512 passes can be recounted from `results-dfdecc9.ndjson`; the 2,440 baseline and the split of the other results cannot.

## Every API

<!-- apis:start -->

### Missing (4)

- **(export):** `firefox`, `webkit`, `_electron`, `_android`

### Partial (1)

| API | Failed checks |
|---|---|
| `UseOption.reuseContext` | carries-permissions-offline-and-headers |

### Supported (1005)

- **Locator:** `click`, `dblclick`, `hover`, `tap`, `check`, `uncheck`, `setChecked`, `fill`, `focus`, `press`, `type`, `selectOption`, `setInputFiles`, `dispatchEvent`, `getAttribute`, `innerHTML`, `innerText`, `textContent`, `inputValue`, `isChecked`, `isDisabled`, `isEditable`, `isEnabled`, `isHidden`, `isVisible`, `screenshot`, `boundingBox`, `scrollIntoViewIfNeeded`, `selectText`, `page`, `count`, `all`, `allInnerTexts`, `allTextContents`, `first`, `last`, `nth`, `and`, `or`, `filter`, `locator`, `within`, `visible`, `normalize`, `describe`, `description`, `toString`, `blur`, `clear`, `pressSequentially`, `dragTo`, `drop`, `elementHandle`, `elementHandles`, `evaluate`, `evaluateAll`, `evaluateHandle`, `waitForFunction`, `highlight`, `hideHighlight`, `waitFor`, `ariaSnapshot`, `ariaSnapshotJSON`, `contentFrame`, `frameLocator`, `getByAltText`, `getByLabel`, `getByPlaceholder`, `getByTitle`, `getByText`, `getByTestId`, `getByRole`
- **FrameLocator:** `getByAltText`, `getByLabel`, `getByPlaceholder`, `getByTitle`, `getByText`, `getByTestId`, `getByRole`, `frameLocator`, `locator`, `first`, `last`, `nth`, `owner`
- **SelectorEngine:** `css`, `css-has-text`, `css-text`, `css-text-is`, `css-visible`, `css-has`, `css-is`, `css-nth-match`, `css-right-of`, `xpath`, `xpath-prefix`, `text`, `text-quoted`, `chained`, `nth=`, `visible=`, `id=`, `data-testid=`, `role=`, `role-pressed`, `comma`, `star`, `internal-has`
- **Selectors:** `setTestIdAttribute`, `register`
- **Page:** `click`, `dblclick`, `hover`, `tap`, `check`, `uncheck`, `setChecked`, `fill`, `focus`, `press`, `type`, `selectOption`, `setInputFiles`, `dispatchEvent`, `getAttribute`, `innerHTML`, `innerText`, `textContent`, `inputValue`, `isChecked`, `isDisabled`, `isEditable`, `isEnabled`, `isHidden`, `isVisible`, `dragAndDrop`, `getByAltText`, `getByLabel`, `getByPlaceholder`, `getByTitle`, `getByText`, `getByTestId`, `getByRole`, `frameLocator`, `locator`, `getByRef`, `goto`, `setContent`, `content`, `title`, `url`, `evaluate`, `evaluateHandle`, `addScriptTag`, `addStyleTag`, `waitForFunction`, `waitForLoadState`, `waitForURL`, `waitForNavigation`, `waitForSelector`, `waitForTimeout`, `$`, `$$`, `$eval`, `$$eval`, `goBack`, `goForward`, `reload`, `context`, `mainFrame`, `frames`, `frame`, `isClosed`, `close`, `opener`, `bringToFront`, `viewportSize`, `setViewportSize`, `emulateMedia`, `addInitScript`, `exposeFunction`, `exposeBinding`, `setDefaultTimeout`, `setDefaultNavigationTimeout`, `setExtraHTTPHeaders`, `screenshot`, `pdf`, `ariaSnapshot`, `ariaSnapshotJSON`, `consoleMessages`, `clearConsoleMessages`, `pageErrors`, `clearPageErrors`, `requests`, `requestGC`, `workers`, `video`, `addLocatorHandler`, `removeLocatorHandler`, `waitForRequest`, `waitForResponse`, `waitForEvent`, `pause`, `event:close`, `event:console`, `event:crash`, `event:domcontentloaded`, `event:load`, `event:dialog`, `event:download`, `event:frameattached`, `event:framenavigated`, `event:framedetached`, `event:pageerror`, `event:popup`, `event:request`, `event:requestfinished`, `event:requestfailed`, `event:response`, `event:worker`, `event:websocket`, `event:filechooser`, `once`, `off`, `removeListener`, `removeAllListeners`, `[Symbol.asyncDispose]`, `request`, `route`, `unroute`, `unrouteAll`, `routeFromHAR`, `routeWebSocket`, `event:dialogclosed`, `cancelPickLocator`, `hideHighlight`, `pickLocator`
- **Keyboard:** `press`, `type`, `insertText`, `down`, `up`
- **Mouse:** `click`, `dblclick`, `move`, `down`, `up`, `wheel`
- **Touchscreen:** `tap`
- **Dialog:** `accept`, `dismiss`, `message`, `type`, `defaultValue`, `page`, `auto-dismiss`
- **ConsoleMessage:** `text`, `type`, `args`, `location`, `page`, `timestamp`, `worker`
- **Download:** `path`, `saveAs`, `suggestedFilename`, `url`, `page`, `failure`, `delete`, `createReadStream`, `cancel`
- **FileChooser:** `setFiles`, `isMultiple`, `page`, `element`
- **Worker:** `evaluate`, `evaluateHandle`, `url`, `event:close`, `event:console`, `waitForEvent`
- **WebStorage:** `getItem`, `setItem`, `items`, `removeItem`, `clear`
- **Coverage:** `startJSCoverage`, `stopJSCoverage`, `startCSSCoverage`, `stopCSSCoverage`
- **Clock:** `install`, `fastForward`, `runFor`, `pauseAt`, `resume`, `setFixedTime`, `setSystemTime`
- **Screencast:** `start`, `stop`, `showActions`, `hideActions`, `showOverlays`, `hideOverlays`, `showChapter`, `showOverlay`
- **WebMCP:** `tools`, `callTool`
- **Video:** `path`, `saveAs`, `delete`
- **Frame:** `click`, `dblclick`, `hover`, `tap`, `check`, `uncheck`, `setChecked`, `fill`, `focus`, `press`, `type`, `selectOption`, `setInputFiles`, `dispatchEvent`, `getAttribute`, `innerHTML`, `innerText`, `textContent`, `inputValue`, `isChecked`, `isDisabled`, `isEditable`, `isEnabled`, `isHidden`, `isVisible`, `dragAndDrop`, `getByAltText`, `getByLabel`, `getByPlaceholder`, `getByTitle`, `getByText`, `getByTestId`, `getByRole`, `frameLocator`, `locator`, `goto`, `setContent`, `content`, `title`, `url`, `evaluate`, `evaluateHandle`, `addScriptTag`, `addStyleTag`, `waitForFunction`, `waitForLoadState`, `waitForURL`, `waitForNavigation`, `waitForSelector`, `waitForTimeout`, `$`, `$$`, `$eval`, `$$eval`, `name`, `parentFrame`, `childFrames`, `page`, `isDetached`, `frameElement`
- **ElementHandle:** `click`, `dblclick`, `hover`, `tap`, `check`, `uncheck`, `setChecked`, `fill`, `focus`, `press`, `type`, `selectOption`, `setInputFiles`, `dispatchEvent`, `getAttribute`, `innerHTML`, `innerText`, `textContent`, `inputValue`, `isChecked`, `isDisabled`, `isEditable`, `isEnabled`, `isHidden`, `isVisible`, `screenshot`, `boundingBox`, `scrollIntoViewIfNeeded`, `selectText`, `$`, `$$`, `$eval`, `$$eval`, `waitForSelector`, `waitForElementState`, `contentFrame`, `ownerFrame`
- **JSHandle:** `evaluate`, `evaluateHandle`, `jsonValue`, `asElement`, `getProperty`, `getProperties`, `dispose`, `[Symbol.asyncDispose]`
- **WebSocket:** `url`, `isClosed`, `event:framereceived`, `event:framesent`, `event:close`, `event:socketerror`, `waitForEvent`
- **WebSocketRoute:** `send`, `onMessage`, `close`, `url`, `protocols`, `onClose`, `connectToServer`, `[Symbol.asyncDispose]`
- **APIRequestContext:** `get`, `post`, `put`, `patch`, `delete`, `head`, `fetch`, `opt:data`, `opt:form`, `opt:multipart`, `opt:params`, `opt:headers`, `opt:failOnStatusCode`, `opt:maxRedirects`, `opt:timeout`, `opt:ignoreHTTPSErrors`, `opt:maxRetries`, `opt:signal`, `storageState`, `dispose`, `[Symbol.asyncDispose]`, `cookies`, `addCookies`, `clearCookies`, `tracing`, `cookie-sharing`
- **APIRequest:** `newContext`
- **APIResponse:** `json`, `text`, `body`, `headers`, `headersArray`, `ok`, `status`, `statusText`, `url`, `dispose`, `[Symbol.asyncDispose]`, `serverAddr`, `securityDetails`, `timing`
- **Request:** `url`, `method`, `headers`, `allHeaders`, `headersArray`, `headerValue`, `postData`, `postDataBuffer`, `postDataJSON`, `resourceType`, `isNavigationRequest`, `frame`, `response`, `existingResponse`, `failure`, `serviceWorker`, `sizes`, `timing`, `redirectedFrom`, `redirectedTo`
- **Response:** `url`, `status`, `statusText`, `ok`, `headers`, `allHeaders`, `headersArray`, `headerValue`, `headerValues`, `body`, `text`, `json`, `finished`, `frame`, `request`, `fromServiceWorker`, `serverAddr`, `securityDetails`, `httpVersion`
- **Route:** `abort`, `continue`, `fallback`, `request`, `fetch`, `fulfill`
- **BrowserContext:** `addCookies`, `cookies`, `clearCookies`, `grantPermissions`, `clearPermissions`, `setGeolocation`, `setOffline`, `setExtraHTTPHeaders`, `setHTTPCredentials`, `setDefaultTimeout`, `setDefaultNavigationTimeout`, `addInitScript`, `exposeFunction`, `exposeBinding`, `newPage`, `pages`, `browser`, `close`, `isClosed`, `newCDPSession`, `serviceWorkers`, `backgroundPages`, `storageState`, `setStorageState`, `waitForEvent`, `[Symbol.asyncDispose]`, `event:page`, `event:console`, `event:dialog`, `event:request`, `event:response`, `event:requestfinished`, `event:requestfailed`, `event:weberror`, `event:serviceworker`, `event:download`, `event:pageclose`, `event:pageload`, `event:framenavigated`, `event:frameattached`, `event:framedetached`, `event:dialogclosed`, `route`, `unroute`, `unrouteAll`, `routeFromHAR`, `routeWebSocket`, `removeAllListeners`, `event:backgroundpage`, `event:close`
- **CDPSession:** `send`, `event:T`, `detach`, `event:close`
- **WebError:** `error`, `page`, `location`
- **BrowserContextOptions:** `acceptDownloads`, `baseURL`, `bypassCSP`, `colorScheme`, `contrast`, `forcedColors`, `reducedMotion`, `deviceScaleFactor`, `extraHTTPHeaders`, `geolocation`, `hasTouch`, `httpCredentials`, `ignoreHTTPSErrors`, `isMobile`, `javaScriptEnabled`, `locale`, `locateOnlyVisible`, `offline`, `permissions`, `proxy`, `recordHar`, `recordVideo`, `screen`, `serviceWorkers`, `storageState`, `strictSelectors`, `timezoneId`, `userAgent`, `viewport`, `clientCertificates`, `logger`
- **DeviceDescriptor:** `spread`
- **devices:** `catalog`
- **Browser:** `newContext`, `newPage`, `contexts`, `isConnected`, `version`, `browserType`, `newBrowserCDPSession`, `event:context`, `startTracing`, `stopTracing`, `close`, `event:disconnected`, `removeAllListeners`, `bind`, `unbind`, `[Symbol.asyncDispose]`
- **BrowserType:** `launch`, `launchPersistentContext`, `launchServer`, `connect`, `connectOverCDP`, `name`, `executablePath`
- **LaunchOptions:** `args`, `headless`, `timeout`, `slowMo`, `chromiumSandbox`, `env`, `downloadsPath`, `ignoreDefaultArgs`, `channel`, `proxy`, `tracesDir`, `artifactsDir`, `handleSIGINT`, `handleSIGTERM`, `handleSIGHUP`, `logger`
- **(export):** `request`, `selectors`, `errors`, `mergeExpects`, `mergeTests`
- **Tracing:** `start`, `stop`, `startChunk`, `stopChunk`, `group`, `groupEnd`, `startHar`, `stopHar`
- **Credentials:** `install`, `create`, `get`, `delete`
- **Debugger:** `pausedDetails`, `requestPause`, `resume`, `next`, `runTo`, `event:pausedstatechanged`
- **BrowserServer:** `event:close`, `close`, `kill`, `process`, `wsEndpoint`, `[Symbol.asyncDispose]`
- **ConnectOverCDPOptions:** `headers`, `slowMo`, `isLocal`, `noDefaults`, `artifactsDir`
- **GenericAssertions:** `toBe`, `toBeCloseTo`, `toBeDefined`, `toBeFalsy`, `toBeGreaterThan`, `toBeGreaterThanOrEqual`, `toBeInstanceOf`, `toBeLessThan`, `toBeLessThanOrEqual`, `toBeNaN`, `toBeNull`, `toBeTruthy`, `toBeUndefined`, `toContain`, `toContainEqual`, `toEqual`, `toHaveLength`, `toHaveProperty`, `toMatch`, `toMatchObject`, `toStrictEqual`, `toThrow`, `toThrowError`, `resolves`, `rejects`
- **AsymmetricMatchers:** `any`, `anything`, `arrayContaining`, `arrayOf`, `closeTo`, `objectContaining`, `stringContaining`, `stringMatching`, `not`
- **Expect:** `soft`, `message`, `poll`, `extend`, `configure`, `toPass`
- **LocatorAssertions:** `toBeAttached`, `toBeChecked`, `toBeDisabled`, `toBeEditable`, `toBeEmpty`, `toBeEnabled`, `toBeFocused`, `toBeHidden`, `toBeInViewport`, `toBeVisible`, `toContainClass`, `toContainText`, `toHaveAccessibleDescription`, `toHaveAccessibleErrorMessage`, `toHaveAccessibleName`, `toHaveAttribute`, `toHaveClass`, `toHaveCount`, `toHaveCSS`, `toHaveId`, `toHaveJSProperty`, `toHaveRole`, `toHaveText`, `toHaveValue`, `toMatchAriaSnapshot`, `toHaveValues`, `failure-message`, `toHaveScreenshot`
- **PageAssertions:** `toHaveTitle`, `toHaveURL`, `toMatchAriaSnapshot`, `toHaveScreenshot`
- **APIResponseAssertions:** `toBeOK`
- **SnapshotAssertions:** `toMatchSnapshot`
- **ExpectMatcherUtils:** `matcherHint`, `printDiffOrStringify`, `printExpected`, `printReceived`, `printWithType`, `diff`, `stringify`
- **TestType:** `only`, `()`, `skip`, `fixme`, `fail`, `slow`, `setTimeout`, `abort`, `info`, `step`, `beforeAll`, `beforeEach`, `afterEach`, `afterAll`, `extend`, `expect`, `use`, `describe`, `describe.skip`, `describe.fixme`, `describe.only`, `describe.serial`, `describe.parallel`, `describe.configure`
- **TestInfo:** `title`, `titlePath`, `line`, `file`, `column`, `fn`, `workerIndex`, `retry`, `parallelIndex`, `repeatEachIndex`, `status`, `expectedStatus`, `annotations`, `attachments`, `errors`, `tags`, `locks`, `testId`, `timeout`, `duration`, `config`, `project`, `snapshotDir`, `outputDir`, `snapshotSuffix`, `snapshotPath`, `error`, `outputPath`, `attach`, `setTimeout`, `skip`, `fixme`, `fail`, `slow`
- **TestStepInfo:** `annotations`, `attach`, `skip`, `titlePath`
- **WorkerInfo:** `project`, `config`, `workerIndex`, `parallelIndex`
- **Fixture:** `page`, `context`, `browserName`, `request`, `playwright`, `browser`
- **Isolation:** `unhandled-rejection`, `exit`, `worker-restart-after-failure`, `timeout-pending-action`, `leaked-context`
- **UseOption:** `viewport`, `contrast`, `reducedMotion`, `colorScheme`, `forcedColors`, `deviceScaleFactor`, `locale`, `timezoneId`, `userAgent`, `permissions`, `hasTouch`, `bypassCSP`, `ignoreHTTPSErrors`, `screen`, `contextOptions`, `acceptDownloads`, `serviceWorkers`, `clientCertificates`, `locateOnlyVisible`, `headless`, `channel`, `browserName`, `defaultBrowserType`, `isMobile`, `launchOptions`, `proxy`, `storageState`, `extraHTTPHeaders`, `baseURL`, `httpCredentials`, `offline`, `javaScriptEnabled`, `testIdAttribute`, `connectOptions`, `screenshot`, `trace`, `video`, `navigationTimeout`, `geolocation`, `actionTimeout`
- **TestConfig:** `grep`, `grepInvert`, `timeout`, `retries`, `repeatEach`, `workers`, `fullyParallel`, `forbidOnly`, `maxFailures`, `expect`, `testMatch`, `testIgnore`, `testDir`, `globalSetup`, `globalTeardown`, `webServer`, `metadata`, `name`, `outputDir`, `preserveOutput`, `quiet`, `reportSlowTests`, `globalTimeout`, `respectGitIgnore`, `retryStrategy`, `snapshotDir`, `snapshotPathTemplate`, `tag`, `updateSnapshots`, `updateSourceMethod`, `ignoreSnapshots`, `failOnFlakyTests`, `captureGitInfo`, `build`, `reporter`, `tsconfig`, `shard`
- **TestProject:** `name`, `use`, `dependencies`, `teardown`, `retries`, `timeout`, `repeatEach`, `fullyParallel`, `testIgnore`, `testMatch`, `testDir`, `metadata`, `outputDir`, `expect`, `snapshotDir`, `snapshotPathTemplate`, `ignoreSnapshots`, `respectGitIgnore`, `workers`, `grep`, `grepInvert`, `webServer`, `default`
- **Loader:** `ts-extensionless`, `cjs-require`, `ts-index-dir`, `ts-param-props`, `ts-decorators`, `json-import`, `jsx-type-module-js`, `namespace-enum`, `type-import`, `import-playwright`
- **CLI:** `--grep-invert`, `--workers`, `--grep`, `--retries`, `--timeout`, `--list`, `--max-failures`, `--project`, `-x`, `--repeat-each`, `--forbid-only`, `--fully-parallel`, `--pass-with-no-tests`, `--shard`, `--global-timeout`, `--quiet`, `--output`, `--no-deps`, `--update-snapshots`, `--ignore-snapshots`, `--trace`, `--tsconfig`, `--fail-on-flaky-tests`, `--browser`, `--shuffle`, `--test-list`, `--only-changed`, `--last-failed`, `file-filter`, `file:line`, `--reporter`
- **Reporter:** `onBegin`, `onTestBegin`, `onTestEnd`, `onStepBegin`, `onStepEnd`, `onStdOut`, `onStdErr`, `onEnd`, `onExit`, `printsToStdio`, `preprocess`, `onError`
- **Suite:** `allTests`, `entries`, `project`, `titlePath`
- **TestCase:** `ok`, `outcome`, `titlePath`
- **TestRun:** `exclude`, `fail`, `fixme`, `mode`, `skip`, `skipSharding`
- **TestStep:** `titlePath`

<!-- apis:end -->
