# ![Bloodwright](docs/assets/banner.png)

A fast, low-resource Playwright alternative built for AI agents.

## Quickstart

`bloodwright-core` pairs with [Blood Browser](https://github.com/context-dot-dev/blood-browser) by default through the optional npm dependency `@context-dot-dev/blood-browser`. If Blood Browser is unavailable, it looks for an installed Chrome or Chromium. Use `--engine chromium` to skip Blood Browser or set `BLOODWRIGHT_BROWSER_PATH` to select a specific executable.

### Node.js and TypeScript

With Node.js 22.4 or later, install the package in your project:

```sh
npm install bloodwright-core
```

Save as `browser.mjs` and run `node browser.mjs`:

```js
import { launchDirect } from 'bloodwright-core';

const cdp = await launchDirect();
try {
  const { product } = await cdp.send('Browser.getVersion');
  console.log(product);
} finally {
  await cdp.close();
}
```

The package root uses Chrome DevTools Protocol (CDP) directly and does not require Playwright. The optional Playwright API adapter lives at `bloodwright-core/compat`.

### CLI

From the same project, open a page, read its accessibility snapshot, and close the session:

```sh
npx bloodwright -s demo open 'data:text/html,<h1>Hello from Bloodwright</h1>' --engine chromium
npx bloodwright -s demo snapshot
npx bloodwright -s demo close
```

The session stays open between commands. The [CLI walkthrough](docs/AGENTS.md#cli-walkthrough-observe-act-verify) shows how to use snapshot refs to fill in a reviewer’s name, approve a release, and verify the result.

![Bloodwright fills the Reviewer field with Ada Lovelace, clicks Approve release, and reads “Approved by Ada Lovelace” from Chrome.](docs/assets/demo.gif)

### MCP

Add the stdio server to your MCP client:

```json
{
  "mcpServers": {
    "bloodwright": {
      "command": "npx",
      "args": ["-y", "--package=bloodwright-core", "bloodwright", "mcp", "--engine", "chromium"]
    }
  }
}
```

Call `browser_open` with `{"url":"https://example.com"}`, then `browser_snapshot` and `browser_close`. Keep `--package=bloodwright-core`: the npm package named `bloodwright` is unrelated.

### Python

With Python 3.10 or later:

```sh
python -m pip install bloodwright
```

```python
from bloodwright import launch_direct

with launch_direct(engine="chromium") as cdp:
    print(cdp.send("Browser.getVersion")["product"])
```

## Capabilities and docs

- **Browser automation:** Launch a local browser or attach to a live CDP endpoint. See the [Node.js API](packages/bloodwright/README.md#use-direct-cdp), [Python SDK](python/README.md), and [tested browser support](docs/BROWSER_SUPPORT.md).
- **Agent workflows:** Use accessibility snapshots and diffs, act on element refs, batch actions, and record local run traces. See the [agent guide](docs/AGENTS.md) and [action and snapshot options](packages/bloodwright/README.md#act-and-observe-in-one-request).
- **Playwright projects:** Try `npx bloodwright test ./tests` with [supported specs](packages/bloodwright/README.md#lightweight-runner). To keep the full Playwright Test runner, use [`bloodwright-core/test`](packages/bloodwright/README.md#playwright-test) with `@playwright/test`. For existing JS or Python scripts, see the [migration guide](docs/MIGRATION.md).
- **Native MCP:** `bloodwright mcp` defaults to the [native Blood driver](driver/README.md) when a compatible binary is available. Prebuilt binaries ship for Linux x64/arm64 (glibc 2.34+) and macOS arm64 (macOS 15+). Without a compatible binary, MCP automatically falls back to Node direct CDP. Pass `--no-native` or set `BLOODWRIGHT_NATIVE=0` to opt out. The driver is separate from Blood Browser; you need neither to use Chrome or Chromium.

## Playwright compatibility

`bloodwright test` runs a subset of Playwright Test. Of 1,010 Playwright `1.66.1` APIs and behaviors checked, it supports 1005, partly supports 1, and lacks 4. At commit `dfdecc9` it passed 512 of the 2,440 Playwright page tests that stock Playwright passes in the same setup.

Some gaps give no error. Read the [coverage report](evals/playwright-api/README.md) before you move a suite. The `bloodwright-core/compat` and `bloodwright-core/test` adapters use your installed Playwright and are not part of these counts.

## Benchmarks

Six open-source suites, 2 workers, medians of five rounds. Each number is Playwright divided by Bloodwright: above 1 favors Bloodwright, below 1 favors Playwright. "Shell" is `chrome-headless-shell`, which Playwright uses by default for headless Chromium. Bloodwright does not select the shell by itself, so the last column of each group compares Playwright on the shell with Bloodwright on full Chrome. Blood Browser was not measured here.

| Suite (tests) | Time, both on shell | Time, both on full Chrome | Time, Playwright on shell vs. Bloodwright on full Chrome | Memory, both on shell | Memory, both on full Chrome | Memory, Playwright on shell vs. Bloodwright on full Chrome |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| TodoMVC (24) | 1.79× | 2.27× | 1.46× | 1.14× | 1.28× | 1.00× |
| Mermaid JSON-fold (6) | 1.30× | 1.32× | 1.14× | **0.95×** | 1.02× | **0.91×** |
| Mermaid full DOM (63) | 1.14× | 1.29× | 1.13× | **0.81×** | **0.80×** | **0.73×** |
| Astro Alpine (3) | 1.03× | 1.10× | 1.04× | 1.04× | 1.11× | **0.97×** |
| SvelteKit hash routing (13) | 1.26× | 1.51× | 1.15× | 1.28× | 1.48× | 1.27× |
| SvelteKit adapter-node (20) | 1.53× | 1.59× | 1.51× | 1.07× | 1.06× | 1.06× |

- **Bloodwright uses more memory on the bold results.** On Mermaid full DOM it peaks at 2,465 MiB on full Chrome, against 1,982 MiB for Playwright on full Chrome and 1,802 MiB on the shell.
- **Speed depends on the suite.** The Astro Alpine difference is within noise.
- **Reliability:** 1 of 42 Bloodwright runs of SvelteKit hash routing on the shell failed.

Measured at commit `dfdecc9` (newer than `0.7.1`) against Playwright `1.66.1` on Chrome for Testing `156.0.8078.47`, on one 4-CPU Linux machine. Memory is peak proportional set size (PSS) of the whole process tree. See the [absolute numbers, raw runs, and limits](benchmarks/README.md#playwrights-default-headless-shell-and-full-chrome). The same page has older synthetic-runner and MCP results, measured on full Chrome.

## Project links

[Architecture](docs/ARCHITECTURE.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Apache 2.0 license](LICENSE)
