# Making the one-line swap fast by default

Research notes with measurements. It ranks what to build, and says where a proposal has shipped since.

## The finding

The documented one-line swaps (`bloodwright-core/compat`, `bloodwright-core/test`, `bloodwright.sync_api`) still load and run installed Playwright. They change launch flags and nothing else, so they cannot be much faster or lighter than Playwright:

- Node: 5% to 19% less wall time on a one-page script, 0% on a long one, 8% to 18% less memory.
- Python: no gain. It is 4% to 5% slower on a one-page script and uses the same memory.

Bloodwright's own engine (`bloodwright-core/runner`, used by `bloodwright test`) runs the same unchanged script about 1.6x to 2x faster with 1.4x to 2x less memory. It is the engine the 1,005 of 1,010 API count describes. The large default-on win is therefore to make the swap import the engine, and keep installed Playwright as the fallback instead of the base.

## What each path runs today

| You write | What runs | Playwright loaded | Own CDP engine |
|---|---|---|---|
| `npx bloodwright test` | Bloodwright runner and engine | No | Yes |
| `import { chromium } from 'bloodwright-core/compat'` | Playwright client, server and launcher; Bloodwright flags | Yes | No |
| `import { test } from 'bloodwright-core/test'` under `npx playwright test` | Playwright Test runner and Playwright browser | Yes | No |
| `from bloodwright.sync_api import sync_playwright` | Python Playwright and its Node driver; Bloodwright flags | Yes | No |
| `bloodwright mcp`, native agent API | Native Blood driver | No | Yes (native) |

## Measurements

One Playwright-API script (`script.mjs`, `script.py`) run unchanged under each import: launch, new context and page, then per iteration `goto`, `getByLabel().fill()`, `getByRole().click()`, `textContent()`, `evaluate()`, `filter().waitFor()`. Medians of 5 to 7 rounds after a warm-up, arm order shuffled per round. Memory is peak total PSS of the whole process tree, browser included. Linux 6.8, 8 CPUs, Node 22.12.0, Python 3.12.16, Playwright 1.66.1 (npm and PyPI), Playwright's Chromium build 1260. Raw rows are in `benchmarks/default-swap/results/`.

This is a synthetic page on localhost. It isolates client and launch cost; it says nothing about slow sites. For real suites see the [benchmarks in the README](../README.md#benchmarks), where the engine ranges from no gain to about 1.8x.

### Node, both on `chrome-headless-shell` (Playwright's default)

| Case | Stock | `compat` | Engine | Engine vs. stock |
|---|---:|---:|---:|---:|
| 1 process, 1 iteration, wall | 506 ms | 469 ms | 249 ms | 2.0x |
| 1 process, 1 iteration, PSS | 291 MiB | 266 MiB | 204 MiB | 1.4x |
| 8 processes, 1 iteration, wall | 791 ms | 709 ms | 440 ms | 1.8x |
| 8 processes, 1 iteration, PSS | 1,271 MiB | 1,072 MiB | 642 MiB | 2.0x |
| 1 process, 50 iterations, wall | 3,796 ms | 3,742 ms | 2,230 ms | 1.7x |
| 1 process, 50 iterations, PSS | 423 MiB | 402 MiB | 288 MiB | 1.5x |

On full Chrome the ratios are 1.6x to 1.8x for time and 1.4x to 1.7x for memory.

### Where the time and memory go (1 process, shell)

| Part | Stock | `compat` | Engine |
|---|---:|---:|---:|
| Import | 290 ms | 220 ms | 58 ms |
| Launch, context, page | 70 ms | 90 ms | 69 ms |
| One iteration | 68 ms | 68 ms | 41 ms |
| Non-browser PSS | 110 MiB | 93 MiB | 40 MiB |
| Browser PSS | 181 MiB | 173 MiB | 164 MiB |

Per call (mean of 50): `fill` 19.3 ms on Playwright and 1.7 ms on the engine; `click` 37 ms and 27 ms; `goto` 6.4 ms and 7.1 ms; reads 2 ms and 1.3 ms.

### Python, both on the shell

| Case | `playwright.sync_api` | `bloodwright.sync_api` | Node engine, for scale |
|---|---:|---:|---:|
| 1 process, 1 iteration, wall | 568 ms | 598 ms | 253 ms |
| 1 process, 1 iteration, PSS | 328 MiB | 322 MiB | 203 MiB |
| 8 processes, 1 iteration, wall | 884 ms | 923 ms | 413 ms |
| 8 processes, 1 iteration, PSS | 1,298 MiB | 1,325 MiB | 640 MiB |
| 1 process, 50 iterations, wall | 3,893 ms | 3,890 ms | 2,301 ms |

Python pays 300 to 400 ms to start Playwright's Node driver and holds about 146 MiB outside the browser (Python plus that driver). Bloodwright's launch wrapper adds 70 to 100 ms on top.

### One shared browser for 8 processes (prototype, shell)

| Arm | Wall | Total PSS | Browser PSS |
|---|---:|---:|---:|
| Stock, 8 browsers | 827 ms | 1,250 MiB | 482 MiB |
| Engine, 8 browsers | 419 ms | 666 MiB | 455 MiB |
| Engine, 1 browser and 8 contexts | 369 ms | 443 MiB | 238 MiB |

That is 2.2x faster and 2.8x less memory than stock. Only trivial pages and 8 clients were tested; one browser process can become the bottleneck with heavier pages.

## Limits that no design removes

- **Chrome is most of the memory.** With the engine, 164 of 204 MiB is the browser. A client that used zero bytes would improve the total by 1.25x at most. Further memory gains come only from fewer browser processes, the shell, or releasing page memory.
- **Navigation is the browser's.** `goto` costs the same on every arm. Suites dominated by page loads and server waits gain little, as the real-suite table shows.
- **3x or more is not supported by any measurement here** for a single process. The shared browser reaches 2.8x memory only with many clients.

## Ranked proposals

### 1. Make the swap import the engine, with Playwright as the fallback

`bloodwright-core/compat` exports the engine's `chromium`. Firefox, WebKit, Android and Electron keep coming from installed Playwright, loaded lazily so a Chromium-only script never pays for it. A launch option the engine does not handle falls back to Playwright for that launch, with a one-line notice.

- **Gain:** the engine column above: 1.6x to 2.0x time, 1.4x to 2.0x memory on this script.
- **Why nothing smaller works:** while Playwright is loaded, its 200 to 290 ms import, 90 to 110 MiB and per-action cost stay. The native transport under Playwright's API saved 3.4% time and 1.2% PSS ([native driver notes](native-driver-prototype.md)).
- **Gate before it becomes the default:** the API count is not behavior parity. The last recorded run passed 512 of 2,440 Playwright page tests, at a commit that predates most of the API work, so it must be re-run. The engine's `fill` at 1.7 ms against Playwright's 19 ms must be shown to perform the same actionability waits; if it skips one, part of that gain is not real. Set a pass-rate threshold on Playwright's page tests and on the six real suites, and flip the default only above it.
- **Risk:** differences that raise no error. Fallback catches unsupported options, not different behavior. Ship an environment variable that forces the Playwright path.

### 2. Use `chrome-headless-shell` by default when headless

The engine launches full Chrome unless told otherwise, while Playwright uses the shell. On this script the engine uses 204 MiB on the shell and 322 MiB on full Chrome (642 and 1,078 MiB at 8 processes), and launches in 69 ms instead of 142 ms. Pick the shell from Playwright's browser cache when it is there, and have `bloodwright install` fetch it.

- **Gain:** about 1.6x less memory and about 70 ms per launch against today's engine default. This is parity with Playwright, not a win over it; without it the engine loses memory to stock in headless runs.
- **Risk:** low. Same browser Playwright already gives these users. Headed runs and explicit `channel` or `executablePath` are unchanged.

### 3. Test suites: the swapped line is the command

`bloodwright-core/test` under `npx playwright test` keeps Playwright's runner in every worker, so even with proposal 1 each worker still pays the runner's import and memory. Mixing the engine's pages into Playwright's runner would also break its built-in trace, screenshot and video fixtures, which hook Playwright's own objects. The full gain for suites needs `npx bloodwright test`, which already reads the same config and specs. Document the swap as one line in `package.json` (`playwright test` to `bloodwright test`), and make an unsupported config key, reporter or fixture re-run that file under Playwright instead of failing.

- **Gain:** the real-suite table in the README: none to about 1.8x.
- **Risk:** medium; same parity gate as proposal 1.

### 4. One browser for all workers in `bloodwright test`

Workers get contexts in one browser instead of a browser each. Contexts are the isolation unit Playwright itself uses between tests, so cookies and storage stay separate.

- **Gain:** at 8 clients, 666 to 443 MiB and 419 to 369 ms (table above).
- **Where it is safe by default:** inside the runner, which owns browser lifetime. Projects with different launch options need one browser per distinct option set.
- **Where it is not:** separate scripts. Sharing there needs a background process that outlives the script, which changes what `browser.close()` means. Keep that explicit.
- **Risk:** medium. A browser crash fails every worker's current test; `browser.contexts()` must show only the caller's contexts; heavy pages were not measured.

- **Status: shipped for `chrome-headless-shell`,** with at most four workers per browser. Full Chrome is left out: its UI thread spends 5 to 10 ms on each navigation, against 2 to 4 ms in the shell, so a suite of 800 short tests took 27.0 s with four workers on one Chrome and 19.0 s on four. Contexts also share the clipboard, so specs that use it get their own browser.

### 5. Python on the engine

The Python binding needs an engine. The native Blood driver exposes about ten page methods, so it cannot back `sync_playwright()`. The practical route is a thin Python client that speaks to the JS engine over a pipe, which reuses the 1,005 implemented APIs. Expected cost per process is Python plus a 40 MiB engine process instead of Python plus a 110 MiB driver, and launch near the engine's 130 ms instead of 400 ms. This was not prototyped, so the numbers are estimates.

- **Independent fix, ship now:** the wrapper's extra 70 to 100 ms per launch makes the Python swap slower than stock today.
- **Risk:** high effort. The Python API surface (sync and async, naming, error types) has to be mapped and checked against Playwright's Python tests.

### 6. Compile cache at every entry point

Calling `module.enableCompileCache()` first in each entry point cut import time from 54 to 38 ms for the engine, 204 to 147 ms for `compat` and 243 to 171 ms for `test` (Node 22.12, second run onward). It needs Node 22.1 or later and is a no-op elsewhere.

- **Gain:** 16 to 70 ms per process. **Risk:** very low.

`bloodwright test` and its workers now do this. See [Startup and click time in the runner](#startup-and-click-time-in-the-runner).

### 7. Release page memory on reuse

Earlier real-suite work found that collecting garbage when a page is reused, with the shell and one browser, reached up to 1.99x less peak memory than Playwright on full Chrome, and that Bloodwright loses memory on the Mermaid suites without it. Not re-measured here.

**Status: shipped** as retiring the page, past a 32 MiB heap or after 50 tests, instead of collecting garbage. See [the measurements](../benchmarks/README.md#shared-browser-and-page-retirement).

### Not worth building for the swap

- **Native transport under the Playwright-compatible API:** 3.4% time, 1.2% PSS. The native driver pays off for MCP and agent processes, which do not load the engine's JS at all.
- **More launch flags on the Playwright-backed path:** that is what `compat` is today, and it is worth 0% to 19%.

## What can be claimed if 1, 2 and 6 ship

For scripts: about 2x faster start-to-finish on short runs and about 1.5x less memory, measured against Playwright's default shell. For suites under `bloodwright test`: none to about 1.8x, depending on how much of the suite is browser work. For many parallel clients with a shared browser: up to about 2.8x less memory. None of these is a universal number, and the parity gate in proposal 1 decides whether any of it can be the default.

## Startup and click time in the runner

Medians on the machine above with `chrome-headless-shell`, arm order shuffled. Startup is the whole command from a warm cache.

| Change | Before | After | Outcome |
|---|---:|---:|---|
| One frame instead of two for a click on a quiet page | 33.3 ms | 16.7 ms per click | Shipped |
| Compile cache, and a `test` command that loads only the runner: 1 file, 1 worker | 338 ms | 316 ms | Shipped |
| The same, 3 files, 3 workers | 512 ms | 452 ms | Shipped |
| `--disable-frame-rate-limit`, two frames | 33.3 ms | 18.2 ms per click | Rejected |
| esbuild bundle on top of the cache, 3 workers | 452 ms | 461 ms | Rejected |
| `Runtime.runIfWaitingForDebugger` in the page setup batch | 18.8 ms | 18.6 ms per page | Rejected |

- **Clicks.** Chrome handles the three mouse events in about 2 ms. The rest was the runner comparing the element's box over two frames, not the input pipeline, as an earlier version of this document said. When the page has no pending timer, frame, scroll or moving animation before and after one frame, and the box is unchanged once resize and intersection observers have run, the click no longer waits for the second frame.
- **Frame-rate flag.** Any page with an animation then uses about two CPU cores instead of less than 0.1 (shell and full Chrome, CSS and canvas), which would slow every other worker.
- **Bundle.** It saves 4 ms with one worker and nothing with three, and would need a build step for the published package.
- **Page setup.** It already sends its commands in one batch. Most of the time is Chrome starting a renderer.

## Ubuntu 23.10 and later

These systems let only approved programs create user namespaces, which Chrome's sandbox needs. Google Chrome is approved and `chrome-headless-shell` is not. Playwright is unaffected because it turns the sandbox off. Bloodwright keeps it on, so it had to use full Chrome there. It now starts the shell with the setuid sandbox helper that an installed Google Chrome, Edge, Brave or Debian Chromium ships, which leaves the sandbox on.

GitHub-hosted Ubuntu 24.04, 4 CPUs, restriction on, medians of 7 rounds, wall time and peak PSS. Raw rows are in `benchmarks/default-swap/results/ubuntu-24.04-sandbox.json`.

| Case | Stock default | Engine before (full Chrome) | Engine now (shell, sandboxed) | `compat` before | `compat` now |
|---|---:|---:|---:|---:|---:|
| 1 process, 1 iteration | 551 ms, 300 MiB | 393 ms, 339 MiB | 259 ms, 212 MiB | 648 ms, 392 MiB | 488 ms, 268 MiB |
| 4 processes, 1 iteration | 1,055 ms, 750 MiB | 874 ms, 675 MiB | 510 ms, 414 MiB | 1,296 ms, 894 MiB | 902 ms, 612 MiB |
| 1 process, 50 iterations | 3,847 ms, 427 MiB | 1,758 ms, 444 MiB | 1,146 ms, 322 MiB | 3,956 ms, 533 MiB | 3,674 ms, 407 MiB |

Turning the sandbox off instead gives 248 ms and 212 MiB, 452 ms and 407 MiB, and 1,101 ms and 320 MiB for the engine.

Two setups have no usable helper:

- **GitHub-hosted runners.** Their image removes the setuid bit from Chrome's helper. The table needed `chown root:root` and `chmod 4755` on `/opt/google/chrome/chrome-sandbox`, which are the package's own permissions.
- **No helper and no full browser, only Playwright's shell.** An AppArmor profile that allows the shell keeps the sandbox, but needs root once.

There, the entry points that replace Playwright (`compat`, `bloodwright-core/test`, `bloodwright test`, and Python's `sync_api` and `async_api`) run the shell without its sandbox and print a warning. A page that exploits a browser bug could then reach everything the user's account can, which is already the case in Playwright. The CLI, MCP and direct APIs keep the sandbox: they use full Chrome, or fail with a message that says why. So does `chromiumSandbox: true`.

The unchanged GitHub image, on another machine, with `compat`. Raw rows are in `benchmarks/default-swap/results/ubuntu-24.04-github-image.json`.

| Case | Stock default | `compat` before (full Chrome) | `compat` now (shell, no sandbox) |
|---|---:|---:|---:|
| 1 process, 1 iteration | 624 ms, 301 MiB | 763 ms, 391 MiB | 549 ms, 265 MiB |
| 4 processes, 1 iteration | 1,206 ms, 719 MiB | 1,508 ms, 867 MiB | 970 ms, 620 MiB |
| 1 process, 50 iterations | 4,070 ms, 424 MiB | 4,725 ms, 531 MiB | 3,952 ms, 406 MiB |

Root, and containers that block user namespaces as Docker does by default, are treated the same way, and there it concerns every Chromium browser. Before launching, Bloodwright checks whether a user namespace can be created, so a container that allows them keeps the sandbox. `compat` in a default Docker container as root, where it did not launch before, over 7 rounds on a development VM:

| Case | Stock default | `compat` now |
|---|---:|---:|
| 1 process, 1 iteration | 502 ms, 302 MiB | 427 ms, 268 MiB |
| 4 processes, 1 iteration | 783 ms, 747 MiB | 649 ms, 620 MiB |
| 1 process, 50 iterations | 3,806 ms, 422 MiB | 3,754 ms, 404 MiB |

## Reproduce

```sh
npm ci --ignore-scripts --prefix packages/bloodwright
node benchmarks/default-swap/bench.mjs --browser <chrome or chrome-headless-shell> \
  [--arms stock,compat,engine,shared,py-stock,py-compat] [--python <python with playwright>] \
  [--parallel 1,4,8] [--iterations 1,50] [--rounds 7] [--output results.json]
```
