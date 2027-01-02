# Native Bloodwright driver

To build from source, install the [Blood 0.0.26 release](https://github.com/anomalyco/blood/releases/tag/v0.0.26)
for Linux x86-64, keeping the executable and bundled `std-store` together.
Native compilation needs Clang 16 or later. `blood.toml` records the driver
and toolchain version; Blood uses [`package.blood`](package.blood) as its
build manifest.

```sh
cd driver
blood check
blood test
blood build -o ./build/bloodwright
./build/bloodwright probe
BLOODWRIGHT_BROWSER_PATH=/path/to/browser ./build/bloodwright probe
```

`probe` resolves the executable override or searches PATH, preferring Blood Browser.
It creates a private profile, launches a headless browser with a loopback-only CDP
listener on an OS-assigned port, and reads the browser's `DevToolsActivePort`.
It requires HTTP 200 and a nonempty `Browser` field from `/json/version`, prints
the version, then stops the browser process group and removes the profile.
The browser can leave its own temporary files outside the profile when stopped.
This first probe requires the port file; it does not implement a stderr
fallback or support attaching to an existing browser. Chrome's sandbox is
left enabled. Use `--no-sandbox` only for trusted local probes on hosts where
the Chrome sandbox cannot run.

## Native CLI client

`driver/install.sh` builds the binary and links it as `~/.local/bin/bloodwright`.
The npm package bundles it for Linux x64/arm64 (glibc 2.34+) and macOS arm64 (macOS
15+). The PyPI distribution provides platform wheels on those same platforms, and
a universal wheel without a native binary elsewhere. Neither package needs a Blood
toolchain at runtime.

Use `bloodwright-core/native` in Node or `bloodwright.find_native_binary()` in Python
to find the binary. Both look at `BLOODWRIGHT_NATIVE_BIN` first, then the bundled
binary, then a local checkout build. Python's direct-CDP APIs continue to work
whether or not a native executable is present.

With a daemon already running, the binary itself serves `open`, `snapshot [--diff]`,
`click [--force]`, `fill`, `type`, `press`, `hover`, `select`, `text`, `eval`, `back`, `forward`,
`reload`, `close`, `--session` and `--help`. Every other command or option, and
the first command that has to start the daemon, runs `node cli.js` with the same
arguments. A build in `driver/` or `driver/build/` finds the checkout's `cli.js` on
Linux and macOS, including when invoked through the installer symlink. Elsewhere set
`BLOODWRIGHT_NODE_CLI` to its path. It only talks to a daemon owned by the same
user. `open --profile <dir>` is forwarded to the Node CLI.

## Native MCP server

`build/bloodwright mcp --native [--warm] [--profile <dir>] [--engine auto|blood|chromium]` serves MCP
over stdio and drives the browser itself over `--remote-debugging-pipe`, without
Node. The npm CLI uses the native server by default if a compatible binary is
available. Otherwise it silently falls back to Node direct CDP (unless
`--native` was explicit, in which case it reports the fallback). Use
`--no-native` or `BLOODWRIGHT_NATIVE=0` to force the Node server. The browser comes from
`BLOODWRIGHT_BROWSER_PATH` or PATH; explicit `--engine blood` searches PATH only for
`blood-browser`. The npm CLI passes the installed Blood Browser program in `BLOODWRIGHT_BLOOD_BROWSER`,
because the `blood-browser` npm puts on PATH is a Node launcher. It runs headless with its sandbox on and gets
a private temporary profile by default. Use `--profile <dir>` or the `browser_open`
`profile` argument to persist cookies and site storage across restarts. Close the
session before changing profiles. With `--warm`, a standby browser and
initial tab are pre-launched on startup so the first `browser_open` skips cold
browser launch. Snapshots use `DOMSnapshot.captureSnapshot` on plain HTML pages
and automatically fall back to `Accessibility.getFullAXTree` when a page uses
unsupported DOM, CSS, or ARIA features. Snapshots stitch cross-site out-of-process
iframe (OOPIF) trees under their owning iframe, including nested frames. Use
snapshot refs to act on elements inside those frames.

Closing a persistent profile through the CLI, the Node or native MCP server, or `launchDirect` waits up to 4 seconds for Chrome to save `localStorage`; Playwright's own `launchPersistentContext` / `launch_persistent_context` does not.

It serves `browser_open`, `browser_snapshot`, `browser_click`, `browser_fill`,
`browser_type`, `browser_text`, `browser_eval`, `browser_batch` (`open`, `click`,
`fill` and `type` steps), `browser_console`, `browser_network`, and `browser_close`.
Blocked clicks report the blocker as `tag#id.class`. Set `force: true` on
`browser_click` or a batch click step to skip disabled and obstruction checks;
the browser still receives mouse input at the target's coordinates.
Set `capture: true` on `browser_open` to record diagnostics from navigation,
or call either diagnostics tool to start capture on demand. Each buffer keeps
the newest 1,000 entries; pass `clear: true` to read and empty it.

It differs from `cli.js` as follows:

- one session (`default`) and one tab; a popup or new tab is not followed
- targets are snapshot refs or CSS selectors, not `text=`
- no `press`, `hover`, `select`, tabs, history, `wait`, screenshots,
  viewport size or color scheme
- `engine` is `auto`, `blood`, or `chromium`; no `executablePath`, `cdpUrl`, `headless` or
  snapshot size options, and snapshots are not truncated
- script errors carry different stack positions
- requests run one at a time

It needs `/bin/sh`, to move the pipes to the descriptors the browser reads, so it
does not run on Windows. Only Linux is tested.

## Capability boundaries

The `bloodwright-core/native-driver` entry point exports `chromium` for
agent workflows. `chromium.launch()` uses the native driver for headless
Chromium when a compatible binary is available, and otherwise uses JS direct
CDP. Set `BLOODWRIGHT_NATIVE=0` or pass `{ native: false }` to force direct CDP.
`browser.backend` reports `'native'` or `'direct'`. This entry point does not
replace the Playwright-compatible SDK or test runner.

The native `driver --native` stdio endpoint supports multiple isolated contexts
and pages per browser, CSS selectors,
JSON-compatible evaluation, and `goto` with `waitUntil: 'load'`. The navigation
response exposes status, URL, and headers, not the complete Playwright response
interface. The locator's ARIA text is generated from the native Chromium
snapshot and can differ from Playwright's formatter; `page.url()` reflects
navigation events processed during driver calls. The adapter defaults to
Playwright's `chromiumSandbox: false`; pass `chromiumSandbox: true` to enable
the sandbox.

For direct JSON-RPC clients, `newContext` returns `{ contextId }` and
`newPage` returns `{ pageId }`. Pass `contextId` to `newPage` and
`closeContext`, and `pageId` to page methods including `closePage`.
Omitting an ID selects the most recently created open context or page.

Discovery needs environment/filesystem access; launch and teardown own the
process handle and profile; the health check needs networking and a clock,
and connects only to the spawned browser's loopback port. The MCP server talks to
its browser over inherited pipes. The package declares
those capabilities plus entropy for the profile name and stdio for CLI output.
These declarations are not an OS sandbox.

Future WebSocket and Playwright protocol layers should receive only the CDP
transport or narrow browser-session interfaces, not inherit filesystem,
environment, or process authority. The driver does not implement those layers
and is not used by the JS/Python SDKs or the Phase 4 benchmarks. The MCP server
speaks only the CDP commands its tools need. The CLI client
also connects to the daemon's Unix socket and runs `node`.
