# Use Bloodwright with agents

## Agent Skill

Install the [Bloodwright skill](../skills/bloodwright/SKILL.md) with the [`skills` CLI](https://skills.sh):

```sh
npx skills add raihankhan-rk/bloodwright --skill bloodwright
```

The skill drives the `bloodwright` command line and explains how to install it.

## CLI walkthrough: observe, act, verify

![Agent workflow demo on stock Chrome](assets/agent-workflow-demo.gif)

Give your agent this task: approve the release checklist as **Ada Lovelace**, verify the confirmation, and save a trace. The CLI keeps the same browser session open across commands. This demo needs Node.js 22.4+ and stock Chrome on your PATH as `google-chrome`, but no Playwright or web server.

Install `bloodwright-core@0.7.2` from npm in a scratch directory. No repository checkout is needed.

```sh
demo_dir=$(mktemp -d)
cd "$demo_dir"
npm install bloodwright-core@0.7.2
export BLOODWRIGHT_BROWSER_PATH=google-chrome
export BLOODWRIGHT_DAEMON_DIR="$PWD/daemon"
```

Keep `bloodwright-core` installed locally: the unscoped `bloodwright` npm package is unrelated.

```sh
npx bloodwright -s demo run-trace start ./agent-run.json
npx bloodwright -s demo open 'data:text/html,<title>Release checklist</title><h1>Release checklist</h1><label>Reviewer <input id="reviewer"></label><button onclick="const name = document.getElementById(&quot;reviewer&quot;).value.trim(); if (name) { this.nextElementSibling.textContent = &quot;Approved by &quot; + name; this.textContent = &quot;Approved&quot;; this.disabled = true; }">Approve release</button><p role="status">Pending</p>' --engine chromium
npx bloodwright -s demo snapshot --interactive
npx bloodwright -s demo snapshot
npx bloodwright -s demo fill e3 'Ada Lovelace'
npx bloodwright -s demo click e4 --json
npx bloodwright -s demo snapshot --diff
npx bloodwright -s demo text '[role=status]'
npx bloodwright -s demo run-trace stop
npx bloodwright -s demo close
```

The interactive snapshot finds the controls. The full snapshot includes **Pending** and sets the baseline for the diff; use its latest refs, `e3` for **Reviewer** and `e4` for **Approve release**. The click reports `outcome.status: "succeeded"` and `retrySafe: false`. The diff shows the disabled **Approved** button and the new status; the separate text check prints `Approved by Ada Lovelace`.

`run-trace stop` finalizes `./agent-run.json` with the observations, changes, and action outcomes. In this demo the filled name is redacted in the saved trace, even in the recorded confirmation. See [local agent run traces](#local-agent-run-traces) and [action outcomes](#action-outcomes) for details.

## Action outcomes

Open, click, fill, type, press, hover, select, back, forward, reload and wait return an `outcome` with `status`, `retrySafe` and `evidence`. Read it in CLI `--json` output, in `structuredContent.outcome` on successful Node MCP responses (and in the JSON text on MCP errors, batches, and native MCP responses), or on the Node `SessionManager` result (on errors, read `ActionError.outcome`). MCP action errors also set `isError`; CLI action errors exit nonzero.

| Status | Retry safe? | Meaning |
| --- | --- | --- |
| `succeeded` | No | The browser completed the action. This does not prove that the site accepted a submission or completed a payment. |
| `failed` | Yes | The action was stopped before its side-effecting command took effect, such as an unknown ref or a navigation that could not connect. Fix the cause before retrying. |
| `uncertain` | No | The command may have taken effect, but confirmation was lost. A navigation that returns HTTP 204 or starts a download can reach the server without loading a page. Check the page, receipt or server-side record before acting again. Treat a missing response the same way. |

Evidence identifies the `action`, the `target` when supplied, and whether the action reached dispatch. A wait or a direct CDP history action with no destination can succeed without dispatching a side effect. Successful actions include the recorded page URL when known, and `urlBefore` and `navigated` when both URLs are available. Errors include a `reason`. A fused snapshot can fail separately: a `snapshotError` does not mean the action failed.

Batches include an outcome per attempted step and one for the batch. If any step dispatched a side effect, the batch is not safe to replay after a later step fails, even if that step alone is safe to retry.

## Local agent run traces

Start a trace before the run, using the same named session for every command:

```sh
bloodwright -s debug run-trace start ./artifacts/run.json
bloodwright -s debug open https://example.com --snap
bloodwright -s debug click @e999  # deliberately fails: inspect the trace afterward
bloodwright -s debug run-trace stop
```

The local JSON file is updated after each completed operation, including errors. It contains input, action outcomes and failure reasons, snapshots or text the agent requested, and before/after page URLs and titles. Request `snapshot`, `--snap`, or `--snap-diff` to capture visible state; tracing does not take extra snapshots or embed screenshot pixels. A session close finalizes its trace; if the process exits unexpectedly, completed events remain on disk.

The Node MCP server exposes `browser_run_trace_start` with `path` and optional `session`, `redact`, and `includeInputValues`, and `browser_run_trace_stop` with optional `session`. Start paths must be inside the MCP output directory. Recognized secrets are scrubbed by default, and fill/type/eval values are omitted. Treat traces as sensitive anyway: arbitrary page text or unrecognized secrets can still appear. Use `--include-input-values` or `--no-redact` only for controlled local runs. This is separate from CDP performance tracing (`trace start` / `trace stop`).

## MCP server

The server runs over stdio and needs a CDP-compatible browser, but not Playwright. The npm launcher needs Node.js 22.4+ and starts the native Blood server by default when available. Use snapshot refs or CSS selectors with either backend; use `--no-native` to select the Node server for `text=` selectors and other Node-only tools. Add it to your MCP client:

```json
{
  "mcpServers": {
    "bloodwright": {
      "command": "npx",
      "args": ["-y", "--package=bloodwright-core", "bloodwright", "mcp"]
    }
  }
}
```

Keep `--package=bloodwright-core`: the unscoped `bloodwright` package on npm is a different project. Set `BLOODWRIGHT_BROWSER_PATH` in the server's `env` to choose a browser.

MCP navigation accepts only HTTP, HTTPS, and `about:blank` by default; CDP endpoints accept HTTP(S) and WS(S). Set `BLOODWRIGHT_MCP_ALLOW_UNSAFE_URLS=1` only for a trusted client that needs additional schemes. Screenshot and run trace output stays under the server's working directory unless you set `BLOODWRIGHT_MCP_OUTPUT_DIR` to a different directory. Use a directory that untrusted local users cannot modify. A request line can be at most 1 MiB, a batch can contain at most 32 requests, and the server rejects new requests when 16 are in flight.

Run the server only for trusted clients. URL and output-path checks are not a browser or OS sandbox; executable paths and CDP endpoints remain privileged configuration.

Blood Browser is preferred when installed. It uses unaudited TLS, so do not give it credentials; see the [security policy](../SECURITY.md).

## Registry listings

| Registry | Metadata |
| --- | --- |
| [Smithery](https://smithery.ai) | [`smithery.yaml`](../smithery.yaml) |
| [Glama](https://glama.ai/mcp/servers) | [`glama.json`](../glama.json) |
| [mcp.so](https://mcp.so) | No manifest file; submit the repository URL and the client configuration above. |
