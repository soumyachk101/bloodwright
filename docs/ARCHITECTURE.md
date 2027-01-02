# Architecture and roadmap

Bloodwright targets browsers that expose Chrome DevTools Protocol (CDP), not a single engine. The Phase 2 adapters preserve Playwright APIs by using the stock driver with a locally discovered or remote CDP browser. Raw CDP clients bypass the driver for smaller workloads that don't need the Playwright API. The planned native Blood driver will target CDP backends, including Chrome and Chromium, without relying on a particular browser's implementation.

## Blood and Blood Browser

[Blood](https://github.com/anomalyco/blood) is a pre-alpha systems language that compiles to native binaries and Wasm/WASI. It uses affine ownership without a language-level garbage collector, typed effects and capabilities for expressing authority, and structured concurrency for task lifecycles. Its C ABI lets the project integrate established native libraries. This makes Blood a candidate for small, predictable automation processes, not a guarantee of low memory use or isolation. The upstream ownership checker can still accept some unsafe code, and there are no pre-1.0 compatibility guarantees. The researched platform targets are Linux x86-64 and Apple Silicon macOS, with experimental Windows x86-64 support.

Yahia Bakour's [Blood Browser](https://github.com/context-dot-dev/blood-browser) is an optional low-memory backend. It is a standalone headless browser with its own HTML, DOM, CSS/layout, rendering, and JavaScript engine. Its JavaScript VM has its own garbage collector. A front-end process manages clients and contexts, while each worker runs a browsing-context group. Workers contain crashes but are not sandboxed. The research snapshot cites roughly 71% WPT harness and 67% reftest pass rates; complex sites and edge cases need targeted compatibility work. See the [security policy](../SECURITY.md) for TLS and isolation limits.

## Playwright integration boundary

```text
Current: Playwright API → stock Playwright driver → CDP → selected browser
Current: raw CDP client ─────────────────────────→ CDP → selected browser
Planned: Playwright API → native Blood driver ────→ CDP → selected browser
```

The [Playwright](https://github.com/microsoft/playwright) research inventory counted **34 top-level client/server RPC channels** and **116 distinct Chromium CDP commands across 20 domains**. Those counts are a snapshot, not protocol limits. The adapters launch locally with a temporary profile and a loopback-only ephemeral CDP port, or attach over WebSocket to an existing browser without taking ownership. The future native server targets the higher-level Playwright RPC object model: it replaces the Node.js driver while continuing to talk CDP to different browser backends.

CDP coverage alone is insufficient. Playwright's in-page `InjectedScript` depends on observable DOM, layout, and accessibility behavior for locators, actionability (including stability and hit-target checks), and ARIA snapshots. Compatibility tests must check those semantics and the assertion retry behavior that relies on them, not only whether a command succeeds. See the [migration guide](MIGRATION.md) for both integration seams.

For Python, install the [PyPI package](https://pypi.org/project/bloodwright/) for raw CDP, or add the `playwright` extra for the sync and async adapters. See the [Python package guide](../python/README.md) for installation and examples.

## Benchmark protocol

1. Compare the stock Playwright driver, raw CDP, and eventually the native Blood driver with the **same** Chrome/Chromium binary first to isolate driver cost. Separately, compare browser backends with the same driver and fixture. Cover blank tabs, scripted SPA navigation, and repeated `ariaSnapshot` calls where supported. Match host, versions, inputs, flags, concurrency, and rendering settings; report the workload and run count.
2. Run each full stack in an isolated cgroup and report peak memory (Linux cgroup v2 `memory.peak`). At equivalent checkpoints, collect proportional set size (PSS) from `/proc/<pid>/smaps_rollup` for the process tree and tabulate browser, driver, and client separately. Do not compare summed RSS across multi-process browsers: shared pages can be counted more than once. Peak cgroup memory and point-in-time PSS answer different questions.
3. Repeat startup and workload measurements and report latency alongside memory, including enough data to see variation. Publish the fixtures and commands so another contributor can reproduce the results.

## Roadmap

| Phase | Deliverables |
| --- | --- |
| **1. Repository foundation** | Publish the project scope, contribution and disclosure policies, migration paths, license, and secret-scanning CI. |
| **2. SDK and benchmarks (released in `0.1.0`)** | JS/TS and Python adapters and raw CDP clients for Chrome-family browsers, Blood Browser, and remote CDP endpoints, plus the agent CLI and MCP server. Chrome tests cover launch, attach, and cleanup. The [benchmark harness](../benchmarks/README.md) reproduces memory and latency comparisons, and the [parity eval](../evals/parity/README.md) checks Playwright behavior on Chromium in CI. |
| **3. Parity and computer use (current)** | Cover the Chromium CDP inventory, locators and actionability, assertion retries, ARIA snapshots and element references, bounding boxes, network routing, initialization scripts and exposed functions, screenshots, and PDF. Test capabilities across backends and fix or upstream gaps. The [coverage report](../evals/playwright-api/README.md) lists what the standalone runner lacks. |
| **4. Production hardening and native RPC** | Implement Playwright RPC in Blood for stock clients and Playwright Test without depending on the Node.js driver. Use audited TLS for native connections. Address the optional Blood Browser backend's worker isolation separately from the framework's own security. |
| **Later: WebDriver BiDi backends** | Add BiDi alongside CDP in the launcher, direct client, CLI, and MCP server so BiDi-only browsers such as [Hemoglobin](https://github.com/G-man3207/Hemoglobin) get Bloodwright's launch controls. Until then they run through stock Playwright's `firefox` with the `moz-firefox` channel. |
