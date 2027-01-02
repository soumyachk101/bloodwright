# Benchmarks

## Shared browser and page retirement

What `bloodwright test` does by default since it shares the headless shell between workers and replaces a page that holds
over 32 MiB or has served 50 tests. Cells are Playwright `1.66.1` → Bloodwright before → Bloodwright after, with four workers, the
default on this 8-CPU machine. Before is `83b810a`, after is `16e50f8`. The harness, browsers, Node and memory metric are those of
the section below, with medians of five rounds. No run failed.

| Suite (tests) | Time, headless shell | Memory, headless shell | Time, full Chrome | Memory, full Chrome |
| --- | ---: | ---: | ---: | ---: |
| Playwright TodoMVC (24) | 1.97 → 1.04 → 1.07 s | 1,064 → 710 → 622 MiB | 3.06 → 1.26 → 1.26 s | 1,422 → 906 → 904 MiB |
| Mermaid JSON-fold (6) | 2.23 → 1.48 → 1.61 s | 1,249 → 926 → 817 MiB | 2.59 → 1.87 → 1.83 s | 1,714 → 1,211 → 1,229 MiB |
| Mermaid full DOM (63) | 11.11 → 9.25 → 10.11 s | 1,567 → 2,481 → 1,023 MiB | 13.36 → 9.72 → 10.65 s | 1,977 → 2,254 → 1,393 MiB |
| Astro Alpine (3) | 3.55 → 2.90 → 2.81 s | 1,758 → 1,405 → 1,433 MiB | 3.79 → 2.96 → 2.96 s | 2,027 → 1,616 → 1,606 MiB |
| SvelteKit hash routing (13) | 4.06 → 3.10 → 3.15 s | 1,302 → 875 → 834 MiB | 4.64 → 3.40 → 3.44 s | 1,671 → 1,084 → 1,092 MiB |

- **Memory:** Mermaid full DOM went from 1.58× Playwright's memory to 0.65× on the shell, and from 1.14× to 0.70× on full Chrome.
- **Cost:** Mermaid full DOM takes about 9% longer than before on both browsers, because almost every test there gets a new page. It
  is still faster than Playwright.
- **Sharing full Chrome** (`--share-browser`) saves more memory, but made TodoMVC 22% slower. That is why only the shell is shared by default.

[Raw results](shared-browser-results.json) include every round and the `--share-browser` runs.

## Commit `70c0ada` against Playwright `1.66.1`

One 8-CPU Linux machine, Node `24.22.3`, Chrome for Testing `156.0.8078.47` and its headless shell, which is Playwright's
default. Both tools always ran on the same browser. Cells are medians of five rounds in random order after one discarded
warmup, as Playwright → Bloodwright. Ratios are Playwright divided by Bloodwright, so below 1× Bloodwright is worse.
Memory is the peak PSS of the whole process tree, including Chrome. Time and memory come from separate runs.

### Real suites

Path: `bloodwright test`, two workers, no retries. This path does not use the native driver. No run failed.

| Suite (tests) | Time, full Chrome | | Memory, full Chrome | | Time, headless shell | | Memory, headless shell | |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Playwright TodoMVC (24) | 5.03 → 2.17 s | 2.32× | 885 → 626 MiB | 1.41× | 3.71 → 1.97 s | 1.88× | 697 → 531 MiB | 1.31× |
| SvelteKit hash routing (13) | 6.78 → 4.71 s | 1.44× | 1,163 → 832 MiB | 1.40× | 5.86 → 4.64 s | 1.26× | 1,000 → 828 MiB | 1.21× |
| SvelteKit adapter-node (20) | 5.11 → 3.44 s | 1.49× | 767 → 722 MiB | 1.06× | 4.68 → 3.18 s | 1.47× | 770 → 722 MiB | 1.07× |
| Mermaid JSON-fold (6) | 5.04 → 3.72 s | 1.36× | 1,628 → 1,616 MiB | 1.01× | 4.63 → 3.85 s | 1.20× | 1,444 → 1,454 MiB | 0.99× |
| Mermaid full DOM (63) | 28.65 → 24.06 s | 1.19× | 1,894 → 2,335 MiB | 0.81× | 27.61 → 23.11 s | 1.19× | 1,672 → 2,147 MiB | 0.78× |
| Astro Alpine (3) | 6.86 → 5.26 s | 1.30× | 1,495 → 1,221 MiB | 1.22× | 5.84 → 5.60 s | 1.04× | 1,323 → 1,116 MiB | 1.19× |

- **Losses:** Mermaid full DOM uses about a quarter more memory. Mermaid JSON-fold uses the same memory.
- **Astro Alpine:** the time ranges overlap on both browsers, so treat its speed as no difference.

### Parallel agents

Each agent starts its own process and browser, opens a local page, fills a field, clicks, reads the result, takes a
snapshot, and closes. Time covers all of that for all agents together, so startup dominates it. Longer sessions will
show a smaller ratio.

| Path | Agents | Time, full Chrome | | Memory, full Chrome | | Time, headless shell | | Memory, headless shell | |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Native MCP vs. Playwright MCP | 1 | 1,938 → 257 ms | 7.54× | 381 → 183 MiB | 2.09× | 1,747 → 133 ms | 13.10× | 313 → 164 MiB | 1.91× |
| Native MCP vs. Playwright MCP | 4 | 2,225 → 339 ms | 6.57× | 1,243 → 537 MiB | 2.32× | 1,891 → 176 ms | 10.77× | 843 → 314 MiB | 2.68× |
| Native MCP vs. Playwright MCP | 8 | 3,009 → 611 ms | 4.92× | 2,328 → 947 MiB | 2.46× | 2,340 → 277 ms | 8.44× | 1,551 → 504 MiB | 3.08× |
| Native MCP vs. Playwright MCP without its wait | 1 | 903 → 257 ms | 3.51× | 383 → 183 MiB | 2.09× | 743 → 133 ms | 5.57× | 313 → 164 MiB | 1.91× |
| Native MCP vs. Playwright MCP without its wait | 4 | 1,187 → 339 ms | 3.50× | 1,242 → 537 MiB | 2.31× | 901 → 176 ms | 5.13× | 844 → 314 MiB | 2.69× |
| Native MCP vs. Playwright MCP without its wait | 8 | 2,000 → 611 ms | 3.27× | 2,326 → 947 MiB | 2.46× | 1,263 → 277 ms | 4.56× | 1,548 → 504 MiB | 3.07× |
| Node native driver vs. `playwright-core` | 1 | 627 → 264 ms | 2.37× | 339 → 211 MiB | 1.61× | 506 → 201 ms | 2.52× | 269 → 195 MiB | 1.38× |
| Node native driver vs. `playwright-core` | 4 | 962 → 408 ms | 2.36× | 1,098 → 629 MiB | 1.74× | 719 → 232 ms | 3.10× | 693 → 409 MiB | 1.69× |
| Node native driver vs. `playwright-core` | 8 | 1,522 → 624 ms | 2.44× | 2,043 → 1,106 MiB | 1.85× | 1,070 → 440 ms | 2.43× | 1,268 → 668 MiB | 1.90× |
| Node direct session vs. `playwright-core` | 1 | 627 → 309 ms | 2.03× | 339 → 210 MiB | 1.61× | 506 → 211 ms | 2.40× | 269 → 194 MiB | 1.39× |
| Node direct session vs. `playwright-core` | 4 | 962 → 443 ms | 2.17× | 1,098 → 632 MiB | 1.74× | 719 → 271 ms | 2.65× | 693 → 412 MiB | 1.68× |
| Node direct session vs. `playwright-core` | 8 | 1,522 → 682 ms | 2.23× | 2,043 → 1,112 MiB | 1.84× | 1,070 → 535 ms | 2.00× | 1,268 → 674 MiB | 1.88× |

- **Use the rows without the wait for speed claims.** Playwright MCP waits 500 ms after each action by default, in case the
  page reacts. `--timeout-settle 0` turns that off. It is about one second of
  each default Playwright time.
- **Loss against our own direct path:** for 15 tasks in one Node process, the native driver was slower per command than the
  direct session: 620 ms against 541 ms on full Chrome, 507 ms against 459 ms on the shell.
- **Older claim:** the prototype's 2.60× and 2.11× at eight agents compared native MCP with the driver that Playwright's
  Python client starts. The same comparison now gives 2.68× and 2.16× on full Chrome. Those are different
  kinds of client, so the MCP rows above are the fairer comparison.

[Raw results](main-vs-playwright-results.json) include every round and the browser hashes. The harness commits in it change
only `benchmarks/`. To reproduce, set up the suites and build the native driver, then run:

```sh
node benchmarks/real-suites.mjs --root /path/to/suites --browser /path/to/chrome --shell /path/to/chrome-headless-shell --memory
node benchmarks/native-driver-bench.mjs --chrome /path/to/browser --output memory.json
node benchmarks/native-driver-bench.mjs --chrome /path/to/browser --no-memory --output time.json
```

## Playwright's default headless shell and full Chrome

Playwright runs headless Chromium tests on `chrome-headless-shell` by default, a smaller build than full Chrome.
Bloodwright does not select the shell by itself: without Blood Browser, it runs an installed Chrome or Chromium. This
section measures six open-source suites on both browsers, not on Blood Browser. Every other
Chromium comparison on this page ran both tools on full Chrome. All six speedups below are smaller on the shell, so do
not read the other sections as results against Playwright's default.

Bloodwright `dfdecc9` (newer than `0.7.1`), Playwright `1.66.1`, Chrome for Testing `156.0.8078.47` and its headless
shell, Node `24.22.0`, Linux, 4 CPUs, 2 workers, no retries. Cells are medians (min–max) of five rounds after one
discarded warmup. Ratios are Playwright divided by Bloodwright: above 1 favors Bloodwright, below 1 favors Playwright.

### Wall time (seconds)

| Suite (tests) | Playwright, shell (default) | Bloodwright, shell | Playwright, full Chrome | Bloodwright, full Chrome | Both on shell | Both on full Chrome | Playwright on shell vs. Bloodwright on full Chrome |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| TodoMVC (24) | 2.97 (2.91–3.05) | 1.66 (1.65–1.72) | 4.62 (4.58–4.74) | 2.03 (1.88–2.37) | 1.79× | 2.27× | 1.46× |
| Mermaid JSON-fold (6) | 3.89 (3.88–3.98) | 2.99 (2.94–3.03) | 4.50 (4.42–4.52) | 3.41 (3.34–3.55) | 1.30× | 1.32× | 1.14× |
| Mermaid full DOM (63) | 23.92 (23.75–25.07) | 21.02 (20.51–21.84) | 27.34 (27.07–27.75) | 21.11 (20.78–22.32) | 1.14× | 1.29× | 1.13× |
| Astro Alpine (3) | 4.34 (4.31–4.48) | 4.22 (4.11–5.64) | 4.57 (4.46–4.67) | 4.16 (4.06–5.28) | 1.03× | 1.10× | 1.04× |
| SvelteKit hash routing (13) | 5.97 (5.72–7.29) | 4.72 (4.44–5.36) | 7.85 (7.24–8.77) | 5.19 (4.58–5.24) | 1.26× | 1.51× | 1.15× |
| SvelteKit adapter-node (20) | 5.51 (5.37–5.58) | 3.60 (3.42–3.75) | 5.83 (5.74–5.94) | 3.66 (3.53–3.70) | 1.53× | 1.59× | 1.51× |

- **Astro Alpine:** the ranges overlap on both browsers, so treat this as no difference.
- **SvelteKit adapter-node:** Playwright's time moved by more than a second between batches. Separate trace runs of the
  same suite gave 1.33× on the shell and 1.34× on full Chrome.

### Peak memory (MiB)

Peak PSS of the whole process tree, including the suite's app server, sampled about every 50 ms. Bold marks suites
where Bloodwright used more memory.

| Suite (tests) | Playwright, shell (default) | Bloodwright, shell | Playwright, full Chrome | Bloodwright, full Chrome | Both on shell | Both on full Chrome | Playwright on shell vs. Bloodwright on full Chrome |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| TodoMVC (24) | 691 (686–699) | 604 (595–609) | 888 (869–898) | 691 (683–699) | 1.14× | 1.28× | 1.00× |
| Mermaid JSON-fold (6) | 1,514 (1,505–1,524) | 1,601 (1,596–1,605) | 1,699 (1,687–1,704) | 1,671 (1,656–1,706) | **0.95×** | 1.02× | **0.91×** |
| Mermaid full DOM (63) | 1,802 (1,739–1,900) | 2,215 (2,201–2,318) | 1,982 (1,935–2,046) | 2,465 (2,262–2,505) | **0.81×** | **0.80×** | **0.73×** |
| Astro Alpine (3) | 1,301 (1,287–1,319) | 1,246 (1,239–1,296) | 1,495 (1,440–1,526) | 1,341 (1,332–1,343) | 1.04× | 1.11× | **0.97×** |
| SvelteKit hash routing (13) | 1,040 (1,031–1,041) | 812 (804–821) | 1,213 (1,198–1,222) | 818 (813–822) | 1.28× | 1.48× | 1.27× |
| SvelteKit adapter-node (20) | 698 (683–709) | 653 (640–662) | 694 (673–695) | 656 (650–660) | 1.07× | 1.06× | 1.06× |

- **Mermaid:** Bloodwright reuses a page between tests, and Chrome does not release the old page's memory. In
  three-round prototype runs on full Chrome, turning reuse off cut Bloodwright's full DOM peak to 1,673 MiB. No release
  has that change.
- **SvelteKit adapter-node:** memory peaks during the app build, before a browser starts.

### Failures

Bloodwright on the headless shell failed 1 of its 42 SvelteKit hash routing runs with `Inspected target navigated or
closed`: an assertion that overlaps a navigation is not retried. No other run of the four configurations failed.

### Evidence and limits

[runs.jsonl](headless-shell/runs.jsonl) has every run, and `node benchmarks/headless-shell/summarize.mjs` prints the two
tables and the failure count from it. [bench.mjs](headless-shell/bench.mjs) is the harness as it ran, with that machine's
paths; the suites come from [real-suites-setup.sh](real-suites-setup.sh). [prototype.patch](headless-shell/prototype.patch)
holds the page-reuse experiments.

Six suites on one Linux machine do not predict the result for another suite, platform, or worker count.

## Memory and latency benchmark

Use Linux with readable `/proc/<pid>/smaps_rollup`, Node 22, and Chrome for Testing. Set
`BLOODWRIGHT_BENCH_CHROME` to that executable (defaults to `google-chrome` on PATH).
For all five configurations, install Blood Browser on PATH or set
`BLOODWRIGHT_BENCH_BLOOD` to its executable. If Blood Browser is not found, both Blood
configurations are listed as skipped.

```sh
npm ci --ignore-scripts --prefix packages/bloodwright
node benchmarks/run.mjs --smoke
node benchmarks/run.mjs --runs 5 --json results.json --markdown results.md
```

`--smoke` runs all three workloads once for each of the three Chrome configurations.
The default is three runs per configuration/workload. The reports use medians of
successful trials; JSON includes individual timings, PSS, RSS, private and committed
memory, and sampled process counts. Failed trials are reported and produce exit status 1; usage/setup errors
produce status 2.

- **Blank tab:** time to launch the browser and open a configured page, excluding
  Node process startup and cleanup. Verify the page is blank.
- **SPA navigation:** navigate from the local landing page to the form fixture,
  enter text, toggle a checkbox, and verify the form state with DOM evaluation.
  This is a synthetic navigation/form workload, not a complete SPA.
- **Computer-use loop:** five rounds of accessibility snapshot, PNG screenshot,
  coordinate click, and DOM evaluation. Check the button name, screenshot
  signature and size, and click counter. This does not run a model.

The workloads have no external page dependencies and use the parity fixture server
on loopback. Every trial has a fresh worker, browser/profile and 800×600 page.
The workloads use the same fixture input and invariants, not identical wire calls
(e.g. Playwright ARIA snapshot vs. raw CDP AX tree). Playwright's stock defaults
differ from the Bloodwright low-memory launch; that comparison is end to end,
not driver-only. Within each Bloodwright browser
pair, executable and launch flags match. Chrome runs with its sandbox disabled,
as in stock Playwright by default;
run the harness only with trusted local fixtures.

Browser startup PSS samples the browser process tree. Total PSS also includes the
fresh Node worker (including Playwright's driver when used), not the parent runner
or fixture server. Each sample sums four metrics over the process tree:

- **PSS:** resident memory with shared pages apportioned across processes.
- **RSS:** resident memory with shared pages counted once per process, so it
  overstates multi-process browsers such as Chrome.
- **Private:** resident pages no other process maps (USS).
- **Committed:** `VmData` + `VmStk` from `/proc/<pid>/status`, private writable
  address space whether or not it is resident. This is the closest per-process
  Linux analog to Windows commit charge (Private Bytes), not the same counter:
  Linux overcommits, so allocators that reserve large writable regions upfront
  score high here even when little of it is touched.

Exited processes are omitted. Each peak column is the largest value of that metric
across startup, workload samples at roughly 50 ms intervals, and steady, so peaks
can come from different samples; brief spikes or processes that reparent between
samples can be missed. Steady is sampled after the workload
and before cleanup; for a blank tab, startup, peak and steady are the same sample.

Expect browser memory to dominate, with direct CDP potentially reducing client
overhead. Browser startup and PNG encoding can dominate latency; this harness
does not attribute causality to any one component. Run on an idle host and record
browser versions, runtime, CPU/memory constraints and trial spread. Trial order
reverses on alternate runs. Three runs are a baseline, not enough on their own for
a comparative performance claim under pstack's five-alternating-run checklist.

## Agent-task cost on stock Chrome

The [harness](agent-task-cost.mjs) runs five loopback-only tasks: Dashboard
CRUD, E-commerce Cart, Settings Wizard, Modal Confirmation, and Multi-page
Handoff. It compares Bloodwright MCP, Bloodwright's stateful CLI, and
Playwright MCP (Playwright's own agent tools). All three run headless against
the same stock Chrome executable, with each tool's own launch defaults.
Each attempt starts with a fresh profile and process tree. Arms run serially
and rotate their starting order each round.

### Scripted ref driver

This is the default driver. No model, API key, or network service is required.

From the repo root on Linux with Node 22.4+, Python 3, and stock Chrome:

```sh
npm ci --ignore-scripts --prefix packages/bloodwright
npm install --prefix /tmp/bw-bench-deps --no-audit --no-fund --save-exact \
  @playwright/mcp@0.0.88 gpt-tokenizer@4.1.2
node benchmarks/agent-task-cost.mjs --smoke
node benchmarks/agent-task-cost.mjs --runs 5 --output benchmarks/agent-task-cost-results.json
```

Use `--chrome /path/to/chrome` to select a specific binary instead of
`google-chrome` on PATH, or `--deps` to select another npm prefix. Smoke mode
runs Dashboard CRUD and Multi-page Handoff once per arm and exits nonzero if
any attempt fails.

The fixed driver finds each action target by its accessible name and role in
the returned accessibility snapshot, and submits the actual tool ref. It
also reads the handoff code from the second page's snapshot. Bloodwright
requests a fresh full snapshot on initial navigation and after following
links to new pages, then requests diffs for same-page updates. Playwright
uses the snapshot returned with an action when available, otherwise it asks
for one. A trial succeeds only if the fixture HTTP server receives and
validates the completion payload and the expected page visits. A missing
ref, tool error, timeout, or failed verification scores as a failure without
a retry.

- **Time** is wall-clock time from cold tool startup through server
  verification or failure. It excludes profile/fixture setup, post-run
  tokenization, and teardown.
- **Memory** is independently sampled peak PSS and summed RSS for the
  tool and its browser process tree, including reparented children but
  excluding the harness and fixture server. There is a 20 ms delay between
  samples, so short peaks can be missed. Memory-time uses peak PSS times
  wall-clock seconds (MiB·s), not integrated memory.
- **Page tokens** count what the driver sees: each MCP text block or CLI
  stdout/stderr stream, including generated code, metadata and error text
  when returned. Each is tokenized separately with `o200k_base`; requests,
  tool schemas, initialization, transport framing, and cleanup are excluded.
- **Cost** applies illustrative rates of $2.50 per million page tokens and
  $0.05 per GiB-hour: `pageTokens / 1e6 × $2.50 + MiB·s / (1024 × 3600) × $0.05`.
  Cost per 1,000 successes is the sum of all attempt costs divided by the
  success count, then multiplied by 1,000. Effective time, memory-time and
  tokens use the same denominator. Failures count toward all of the sums and
  medians; with no successes the effective values are null. The rates are a
  scoring model, not actual spend or a claim about model billing.

#### Measured results

Five rounds on an Ubuntu 22.04.5 x64 VM (Linux `6.8.0-1060-aws`, 4 logical
Intel Xeon CPUs, 15,984 MiB RAM) with Node `22.12.0` and Python `3.10.12`.
The run passed the Chrome for Testing `156.0.8078.47` binary directly with
`--chrome`, bypassing the host's PATH wrapper. Bloodwright ran from source
at `374acc6` (`0.6.2`, where successful Node MCP action outcomes are returned
in `structuredContent` rather than duplicated in `content[0].text`); Playwright
MCP `0.0.88` used Playwright `1.67.0-alpha-2026-12-17`. The
[raw JSON](agent-task-cost-results.json) contains exact versions, rates,
summaries and all 75 trial rows.

| Arm | Successes | Median ms | Median peak PSS (MiB) | Median peak RSS (MiB) | Median MiB·s | Median page tokens | USD / 1,000 successes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Bloodwright MCP | 25/25 (100%) | 377 | 203.6 | 778.6 | 75.8 | 909 | $2.113 |
| Bloodwright CLI | 25/25 (100%) | 971 | 222.4 | 834.4 | 214.8 | 899 | $2.085 |
| Playwright MCP | 25/25 (100%) | 3,251 | 349.0 | 1,124.7 | 1,133.7 | 3,104 | $6.608 |

| Arm | Effective ms / success | Effective MiB·s / success | Effective tokens / success |
| --- | ---: | ---: | ---: |
| Bloodwright MCP | 397.4 | 80.9 | 844.8 |
| Bloodwright CLI | 1,004.2 | 222.8 | 832.6 |
| Playwright MCP | 3,344.8 | 1,163.1 | 2,636.8 |

Neither Bloodwright arm lost to Playwright MCP on the aggregate metrics or
per-task medians in this run; all three tied on completion. The Bloodwright
CLI lost to Bloodwright MCP on time, peak PSS, peak RSS, and memory-time,
but MCP returned more tokens and scored slightly higher in modeled cost.
Tokens account for most of the score at these rates. Playwright includes
generated code and other metadata alongside its snapshots, so the token
gap measures whole responses, not just the accessibility trees. These
results cover short, cold, scripted tasks on stock Chrome only. They do
not establish model accuracy, general-purpose savings, or performance on
Blood Browser.

### Model-driven (`gemini-3.5-flash-lite`)

Gemini receives a plain-language goal and calls `snapshot`, `click`,
`fill`, and `done` at temperature 0. The harness returns actual tool
responses and lets the model recover from tool errors within 15 turns.
Bloodwright gives the model a full snapshot on the first read and after
navigation and diffs for same-page updates; Playwright provides its native
snapshots and action responses. The same server-side verification, not
Gemini's `done` claim, decides success.

After installing the dependencies above, make `GEMINI_API_KEY` available
in the environment through your secret manager. This mode sends the
synthetic fixture goals and tool responses to Gemini and makes billable API
calls. Reproduce the 45-trial run from the repo root:

```sh
: "${GEMINI_API_KEY:?Set GEMINI_API_KEY in your environment first}"
node benchmarks/agent-task-cost.mjs --driver model --model gemini-3.5-flash-lite \
  --runs 3 --max-turns 15 --chrome /path/to/chrome \
  --output benchmarks/agent-task-cost-model-results.json
```

The live run used the same Chrome for Testing `156.0.8078.47` binary,
VM, Node, and Playwright MCP versions as the scripted run, with the
Bloodwright `0.6.2` source at `374acc6`. The
[raw model JSON](agent-task-cost-model-results.json) records all 45 trials.
None of the tool responses hit the 64 KiB limit for model feedback.

Wall time here includes Gemini API time. Gemini tokens are from the API's
`usageMetadata` for all turns; output includes thinking tokens when
reported. Page tokens still measure tool responses using `o200k_base` and
do not enter the model-driven cost formula. The score uses reference rates
of $0.30 per million input tokens, $2.50 per million output tokens, and
$0.05 per GiB-hour of peak-PSS memory-time. These are scoring assumptions,
not a statement of current Gemini rates or actual charges. As in the
scripted driver, every attempt contributes to cost, including failures.

#### Aggregate results

Times, memory, turns, and token columns are medians over 15 attempts per
arm. Token columns are medians computed independently, so the median total
need not equal the sum of the input and output medians.

| Arm | Successes | Time (ms) | Peak PSS (MiB) | Peak RSS (MiB) | MiB·s | Page tokens | Gemini input | Gemini output | Gemini total | Turns | Modeled USD / 1,000 successes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Bloodwright MCP | 15/15 (100%) | 5,258.0 | 204.6 | 780.2 | 1,091.1 | 646 | 8,938 | 152 | 9,138 | 11 | $3.222686 |
| Bloodwright CLI | 15/15 (100%) | 5,430.6 | 221.7 | 834.6 | 1,224.1 | 758 | 10,717 | 144 | 10,926 | 10 | $3.297398 |
| Playwright MCP | 15/15 (100%) | 6,530.2 | 345.2 | 1,120.2 | 2,249.5 | 1,829 | 10,489 | 136 | 10,611 | 8 | $4.384170 |

| Arm | Effective ms / success | Effective MiB·s / success | Effective page tokens / success | Effective Gemini total tokens / success |
| --- | ---: | ---: | ---: | ---: |
| Bloodwright MCP | 5,326.5 | 1,089.6 | 724.4 | 9,467.9 |
| Bloodwright CLI | 6,127.0 | 1,355.0 | 734.7 | 9,658.5 |
| Playwright MCP | 7,474.7 | 2,570.9 | 1,653.3 | 13,331.7 |

**Aggregate tradeoffs:** Both Bloodwright arms lost to Playwright MCP on
median turns (11 and 10 vs. 8) and median Gemini output tokens (152 and 144
vs. 136); Bloodwright CLI also had slightly higher median Gemini input and
total tokens than Playwright MCP (10,717 / 10,926 vs. 10,489 / 10,611),
though much lower effective Gemini total tokens per success (9,658.5 vs.
13,331.7). Compared with Bloodwright MCP, the CLI lost on median and effective
time, memory-time, peak PSS/RSS, page tokens, Gemini input/total tokens, and
modeled cost, while using fewer median turns (10 vs. 11) and median Gemini
output tokens (144 vs. 152).

#### Per-task results

Each row passed 3/3 attempts. Times, memory, tokens, and turns are medians;
cost is total modeled cost divided by successes, scaled to 1,000.

| Task | Arm | Time (ms) | Peak PSS (MiB) | Peak RSS (MiB) | MiB·s | Page tokens | Gemini input | Gemini output | Gemini total | Turns | Modeled USD / 1,000 successes |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Dashboard CRUD | Bloodwright MCP | 5,258.0 | 207.5 | 786.2 | 1,091.1 | 1,147 | 13,469 | 152 | 13,621 | 11 | $4.435654 |
| Dashboard CRUD | Bloodwright CLI | 5,430.6 | 224.6 | 837.3 | 1,224.1 | 1,131 | 12,137 | 144 | 12,281 | 10 | $4.017480 |
| Dashboard CRUD | Playwright MCP | 6,097.7 | 345.2 | 1,120.2 | 2,104.9 | 1,998 | 10,489 | 122 | 10,611 | 7 | $3.477689 |
| E-commerce Cart | Bloodwright MCP | 6,811.5 | 205.5 | 781.2 | 1,411.9 | 1,000 | 14,844 | 235 | 15,079 | 14 | $5.062400 |
| E-commerce Cart | Bloodwright CLI | 8,349.6 | 222.3 | 837.3 | 1,851.1 | 990 | 14,935 | 235 | 15,170 | 14 | $5.086690 |
| E-commerce Cart | Playwright MCP | 9,430.0 | 345.6 | 1,123.0 | 3,256.7 | 2,111 | 23,065 | 235 | 23,300 | 12 | $8.578691 |
| Settings Wizard | Bloodwright MCP | 5,777.7 | 204.4 | 780.2 | 1,176.1 | 646 | 8,938 | 200 | 9,138 | 12 | $3.199918 |
| Settings Wizard | Bloodwright CLI | 7,316.8 | 220.6 | 832.5 | 1,614.1 | 758 | 10,717 | 218 | 10,926 | 13 | $3.938581 |
| Settings Wizard | Playwright MCP | 8,784.7 | 343.0 | 1,118.2 | 3,017.0 | 1,829 | 15,089 | 192 | 15,278 | 10 | $5.042514 |
| Modal Confirmation | Bloodwright MCP | 4,164.2 | 198.7 | 773.8 | 831.3 | 438 | 4,280 | 107 | 4,387 | 8 | $1.562648 |
| Modal Confirmation | Bloodwright CLI | 4,827.6 | 216.9 | 827.9 | 1,046.9 | 424 | 4,308 | 107 | 4,415 | 8 | $1.573738 |
| Modal Confirmation | Playwright MCP | 6,530.2 | 334.7 | 1,104.5 | 2,185.8 | 1,082 | 7,308 | 108 | 7,416 | 8 | $2.320397 |
| Multi-page Handoff | Bloodwright MCP | 4,452.0 | 204.6 | 779.2 | 910.9 | 391 | 4,973 | 138 | 5,111 | 9 | $1.852808 |
| Multi-page Handoff | Bloodwright CLI | 5,046.4 | 220.7 | 834.6 | 1,113.6 | 377 | 5,009 | 140 | 5,149 | 9 | $1.870503 |
| Multi-page Handoff | Playwright MCP | 6,434.6 | 349.6 | 1,124.6 | 2,249.5 | 1,100 | 7,098 | 136 | 7,234 | 8 | $2.501559 |

- **Against Playwright MCP:** Both Bloodwright arms took more turns on every
  task except Modal Confirmation (tied at 8). Both lost on Gemini input,
  output, total tokens, and cost for Dashboard CRUD, and on Gemini output
  tokens for Settings Wizard and Multi-page Handoff.
- **Bloodwright CLI vs. MCP:** The CLI lost on median time, peak PSS/RSS, and
  memory-time for all five tasks, and on Gemini input/total tokens and modeled
  cost for four tasks (winning on Dashboard CRUD, where MCP took 11 turns vs.
  the CLI's 10). MCP returned slightly more median page tokens than the CLI on
  four tasks (all except Settings Wizard).

These runs measure five local fixtures with one model and one Chrome build.
They do not establish a general success rate or billing forecast.

## Stateful CLI and MCP comparison

On Linux, use Node 22.4+, Python 3 (for a Linux child subreaper), and a headless
Chrome for Testing binary with a working sandbox. From the repo root:

```sh
npm ci --ignore-scripts --prefix packages/bloodwright
npm install --prefix /tmp/bw-bench-deps --no-audit --no-fund --save-exact \
  agent-browser@0.45.1 @playwright/mcp@0.0.88 gpt-tokenizer@4.1.2
node benchmarks/cli-mcp-bench.mjs --smoke --chrome /path/to/chrome
node benchmarks/cli-mcp-bench.mjs --chrome /path/to/chrome
```

Omit `--chrome` to use the pinned Chrome for Testing binary on the original
benchmark host; `--deps` overrides the temporary npm prefix. Full runs write
`benchmarks/cli-mcp-results.json` with versions, every trial, and per-task
medians of three runs. Use `--output` to choose a different report path.

The four arms drive the same local Dashboard CRUD, E-commerce Cart, and
Settings Wizard steps using stable CSS targets, with four explicit snapshot
checkpoints and final form-state verification per task. This is a scripted
tool comparison, not a model or autonomous-agent benchmark. Each trial uses a
fresh profile and tool process or daemon; arms run serially in varying order.
All use the same headless browser binary, but tool defaults (browser flags,
waits, and response formatting) differ. Bloodwright uses its source checkout
and diff-only snapshots; agent-browser uses a baseline followed by its native
`diff snapshot`; Playwright MCP uses explicit full snapshots and its default
action responses, including any automatic page updates it returns.

- **Tokens:** exact `o200k_base` counts summed separately for each CLI output
  stream or MCP text block; excludes commands, schemas, RPC framing, and
  cleanup. This is tool-output volume, not a model provider's billable tokens.
- **Latency:** tool startup/initialization through the final snapshot;
  excludes fixture setup, tokenization, post-task verification, and teardown.
- **Memory:** independently observed peak PSS and peak summed RSS in MiB, from
  `/proc/<pid>/smaps_rollup` sampled with a 20 ms delay between samples. Includes
  tool subprocesses, reparented daemons, and all Chrome descendants; excludes
  the fixture, sampler, and supervisor. This is not a cgroup memory peak:
  sampling can miss short spikes, and summed RSS double-counts shared pages.
  Prefer PSS for cross-tool comparison.

Three runs are descriptive, not enough to establish a general performance
ranking. Results are specific to the fixtures, host, and tool versions.

## Fused snapshots vs. stock Playwright

On Linux with Node 22.4+, readable `/proc/<pid>/smaps_rollup`, and Chrome on PATH:

```sh
npm ci --ignore-scripts --prefix packages/bloodwright
node benchmarks/fused-vs-playwright.mjs --json /tmp/fused-results.json
```

Set `BLOODWRIGHT_BENCH_CHROME` to use a particular Chrome binary for both arms.
The harness alternates arm order over three runs per quadrant by default
(`--runs 1` for a smoke run). Optional JSON records all trials and host/browser
metadata. The local HTTP fixtures have roughly 30 or 3,000 semantic nodes, with
6 or 750 cards and local SVGs; both arms run the same 2- or 20-action form
workflow and verify the final ordered commits. Each trial starts a fresh worker
and browser/profile. The Bloodwright worker runs a copy of the local package
without the optional Playwright peer to guarantee direct CDP.

- **Bloodwright:** one fused full baseline at open, then a fused diff per action
  for small tasks or two ten-action batches with one diff each for long tasks.
  Heavy pages use an 80-node snapshot budget and media blocking.
- **Stock Playwright:** default Chromium launch, an initial full body ARIA
  snapshot, and another full body ARIA snapshot after every action.
- **Metrics:** median wall time from browser launch through the last snapshot,
  excluding verification and cleanup; peak sampled PSS of the worker and browser
  processes (roughly 50 ms cadence); logical action/navigation and observation
  requests, including the baseline but not setup or verification; and total
  UTF-8 snapshot text size, including the baseline but excluding JSON framing.
  Round trips are API operations, not counts of CDP messages.

This compares two end-to-end workflows, not equally detailed output or the effect
of a single optimization. Memory peaks and timings vary by host; run on an idle
machine for comparison. Both headless launchers run without a sandbox, so use
trusted local fixtures only.

## Real Playwright Test suites

`suite.mjs` times a whole test suite under several configurations, so you can check
a speed or memory claim on your own app. Each configuration is a shell command; runs
alternate the order (A B C, then C B A) and each run's process group is stopped
before the next, so leftover dev servers can't leak into it. It reports elapsed
time, peak PSS of the browser processes the command started, and Playwright's
passed/failed/flaky counts plus `Test timeout of …ms exceeded` errors.

```sh
node benchmarks/suite.mjs --runs 5 --cwd /path/to/app \
  --config 'playwright=npx playwright test' \
  --config 'bloodwright-chromium=cd ../app-bloodwright && npx playwright test' \
  --json suite.json --markdown suite.md --logs suite-logs
```

For the Bloodwright configurations, use a second checkout of the app with
`@playwright/test` imports swapped for `bloodwright-core/test`, and pass
`bloodwright: { engine: 'chromium' }` (or `executablePath`) in `use` so auto-detect
can't pick Blood Browser. A test that times out is still counted once as failed, so
compare elapsed time only when both configurations pass the same tests. Record the
app commit, Node, browser builds and paths, `bloodwright-core` version, worker
count, CPU count and RAM with the results.

<a id="real-open-source-suites-parity-verified"></a>

## Earlier runs of the same suites on full Chrome

Both tools ran on full Chrome here, not on Playwright's default headless shell. For that comparison, see
[the section above](#playwrights-default-headless-shell-and-full-chrome).

[real-suites.mjs](real-suites.mjs) times six pinned suites under stock Playwright `1.66.1` and two Bloodwright
checkouts, each standalone and with `--share-browser`. Every run must exit cleanly and pass exactly the tests that
stock Playwright passed (by project, file, and full title), or the benchmark aborts. To reproduce it on Linux:

```sh
npm ci --ignore-scripts --prefix packages/bloodwright
bash benchmarks/real-suites-setup.sh /path/to/suites
node benchmarks/real-suites.mjs --root /path/to/suites --browser /path/to/chrome --baseline /path/to/other/bloodwright --json results.json
```

`--baseline` is optional and needs its own `npm ci`. Each round runs every arm once in a new random order, because in a
fixed order an arm can inherit a bias from the one before it. With a baseline, each round also runs it a second time, as
`before-again`. A second table compares arms round by round: treat a change as real only when it is clearly larger than
the one between the two baseline runs. Use more `--runs` for small changes.

These are median wall times (min–max) from runner spawn to close over five rounds after one discarded warmup. They
predate the random order and used a rotating one, with two workers and no retries, on
Node `24.22.0`, 4 CPUs, and headless Chrome for Testing `156.0.8078.47`. "Before" is commit
`af51cc6`; "after" adds the click and web-server changes described below.

| Suite (tests) | Stock Playwright | Bloodwright before | Bloodwright after | Change | After vs. stock | After, `--share-browser` vs. stock |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Playwright TodoMVC (24) | 4.82 s (4.71–5.01) | 2.24 s (2.20–2.32) | 1.92 s (1.90–1.97) | −14.3% | 2.51× | 2.27× |
| Mermaid JSON-fold (6) | 4.54 s (4.50–4.62) | 3.53 s (3.46–3.68) | 3.43 s (3.40–3.55) | −2.9% | 1.32× | 1.29× |
| Mermaid full DOM (63) | 28.05 s (27.61–28.30) | 21.20 s (21.04–21.48) | 21.39 s (21.07–21.52) | +0.9% | 1.31× | 1.29× |
| Astro Alpine (3) | 4.48 s (4.43–4.54) | 4.11 s (4.05–4.12) | 4.13 s (4.06–4.21) | +0.4% | 1.09× | 1.10× |
| SvelteKit hash routing (13) | 6.66 s (6.55–6.86) | 4.63 s (4.54–4.71) | 4.49 s (4.47–4.64) | −3.1% | 1.48× | 1.44× |
| SvelteKit adapter-node (20) | 4.54 s (4.48–4.58) | 3.36 s (3.34–3.47) | 3.34 s (3.30–3.53) | −0.8% | 1.36× | 1.38× |

- **Clicks (TodoMVC).** After moving the mouse, a click waited two more animation frames (about 33 ms) whenever the
  page had `:hover` styles that could affect layout, or any running animation. It now skips those frames only when the
  box is unchanged with `:hover` applied, no hover listener is registered, no page timer or frame is pending, and
  every running animation changes only colours. The visibility, enabled, two-frame stability, and hit-test checks
  before the mouse moves, and the position and hit-test checks after it, still run. As before, a click whose hover
  provably cannot affect layout skips the post-move check; a colour transition no longer rules that out.
- **Web servers.** Test workers boot while `webServer` starts, and readiness is polled every 25 ms instead of 100 ms.
- **No measurable change.** The Mermaid full DOM and Astro differences are within run-to-run noise. Those suites spend
  their time loading pages and building the app, which costs the same under any runner. The adapter-node and
  JSON-fold ranges overlap too, so treat those gains as indicative.

[Raw results](real-suites-speed-results.json) include every run, the test ids, pinned commits, and the browser SHA-256.

### Memory (Bloodwright `0.7.1`)

Stock Playwright `1.66.1` and Bloodwright `0.7.1` (standalone and
`--share-browser`) ran on Ubuntu 22.04.5 x64 with Node `24.22.0` and the same
headless Chrome for Testing `156.0.8078.47` binary. Each suite ran five rounds
with two workers, no retries, and a rotating order of the three runners.
Every run exited successfully, with no failures or skips, and matched the
expected passing test identities by project, relative file path, and full title.

Wall time is measured from runner spawn to close. Peak memory is sampled whole
process-tree proportional set size (PSS) using [memory.mjs](memory.mjs), with a
50 ms delay between samples as in the synthetic runner benchmark. Speedup is
stock median wall time divided by the arm's median; PSS delta is the percentage
change from stock median peak PSS (negative means lower memory).

| Suite | Runner | Median wall (ms) | Min–max (ms) | Speedup vs. stock | Median peak PSS (MiB) | PSS delta vs. stock |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Playwright TodoMVC (24 tests) | Stock Playwright | 5,264.9 | 5,059.9–5,336.3 | 1.00× | 894.6 | 0.0% |
| Playwright TodoMVC (24 tests) | Bloodwright standalone | 2,305.5 | 2,282.2–2,338.7 | 2.28× | 682.9 | −23.7% |
| Playwright TodoMVC (24 tests) | Bloodwright `--share-browser` | 2,479.0 | 2,449.7–2,578.5 | 2.12× | 581.5 | −35.0% |
| Mermaid JSON-fold (6 tests) | Stock Playwright | 4,468.4 | 4,467.3–4,564.1 | 1.00× | 1,627.5 | 0.0% |
| Mermaid JSON-fold (6 tests) | Bloodwright standalone | 3,362.7 | 3,336.6–3,474.7 | 1.33× | 1,621.3 | −0.4% |
| Mermaid JSON-fold (6 tests) | Bloodwright `--share-browser` | 3,449.6 | 3,388.6–3,531.1 | 1.30× | 1,522.3 | −6.5% |
| Astro Alpine (3 tests) | Stock Playwright | 4,806.8 | 4,734.7–4,977.4 | 1.00× | 1,483.0 | 0.0% |
| Astro Alpine (3 tests) | Bloodwright standalone | 4,327.7 | 4,257.3–4,439.0 | 1.11× | 1,342.0 | −9.5% |
| Astro Alpine (3 tests) | Bloodwright `--share-browser` | 4,356.6 | 4,237.7–5,173.3 | 1.10× | 1,251.8 | −15.6% |

- [Playwright TodoMVC](https://github.com/microsoft/playwright/tree/caf60ae7e953a04aca123fe2a356d2b2d7a81c00/examples/todomvc):
  the demo was mirrored locally, and its URL in the test fixture was redirected
  to the mirror. The fixture server ran outside the timed process tree.
- [Mermaid JSON-fold](https://github.com/mermaid-js/mermaid/blob/8816152368322bfe6c617ceeafe4269b9c83e7ee/e2e/dom/json-fold.spec.ts):
  only this spec was timed, including the local app server started by the runner.
- [Astro Alpine integration](https://github.com/withastro/astro/tree/28d9f3450e121d9a8656df593c9e5519c06ce93e/packages/integrations/alpinejs):
  local app startup was timed. A checkout-local `test/test-utils.js` symlink to
  `test-utils.ts` let Bloodwright resolve the upstream import without changing tests.

[Raw results](real-suites-results.json) include per-run measurements, test
identities, commands, pinned commits and the browser SHA-256. These are timings
for three selected workloads, not a general real-suite speedup. App and server
startup can leave less room for runner-level savings.

## Rival comparison

`rival-comparison.mjs` runs four MCP workloads (dashboard, store, a 500-row table, and a loop over all
three) and 40 specs on 4 workers, default and `--share-browser`, against one pinned browser binary on Linux:

```sh
npm ci --ignore-scripts --prefix packages/bloodwright
node benchmarks/rival-comparison.mjs --browser /path/to/chrome --runs 7 --json results.json
```

Arms alternate each round, every trial checks the resulting page or server state, and any failed check
aborts the run. The report records the browser version and SHA-256, commit, versions, and method.
`--baseline <cli.js>` adds another checkout of Bloodwright, or a server with the same tool names and
`test` flags, as an arm; no rival is bundled. Stock Chrome and Blood Browser results belong in separate reports.
Recorded results are in [rival-comparison-results.json](rival-comparison-results.json): stock Chrome
(`156.0.8078.47`), Bloodwright `0.6.2` (`374acc6`), 7 alternating runs per workload.

### Bloodwright `0.6.2` test runner comparison

[runner-bench.mjs](runner-bench.mjs) compares `bloodwright test`, `bloodwright test --share-browser`,
the Bloodwright Playwright Test adapter (`bloodwright-core/test`), and stock Playwright `1.66.1`
on the same deterministic Playwright specs against the same Chrome for Testing `156.0.8078.47`
binary (full Chrome, not Playwright's default headless shell), headless with the sandbox on, with Node `22.12.0` on a 4-CPU Linux x64 VM (Ubuntu 22.04.5 LTS).

This is a synthetic benchmark: the 80 near-identical specs all drive one small
local taskboard page. Runner startup overhead dominates this workload, so the
results do not describe general real-suite speedup.

```sh
npm ci --ignore-scripts --prefix packages/bloodwright
node benchmarks/runner-bench.mjs --runs 5 --json benchmarks/runner-results.json
```

Each cell shows the median of five alternating runs: wall time / total process-tree
PSS (browser plus Node). All trials passed. Full per-run numbers and metadata are in
[runner-results.json](runner-results.json).

| Workload | `bloodwright test` | `bloodwright test --share-browser` | Bloodwright adapter | Stock Playwright `1.66.1` |
| --- | ---: | ---: | ---: | ---: |
| 6 specs, 1 worker | **756 ms / 268 MiB** | — | 3,132 ms / 457 MiB | 3,350 ms / 519 MiB |
| 6 specs, 2 workers | **842 ms** / 453 MiB | 853 ms / **355 MiB** | 2,266 ms / 711 MiB | 2,774 ms / 822 MiB |
| Synthetic: 80 identical-page specs, 4 workers | **2.96 s** / 923 MiB | 4.67 s / **651 MiB** | 11.78 s / 1,266 MiB | 16.95 s / 1,438 MiB |

On this synthetic 80-spec workload, `bloodwright test` was 5.73× faster and used 36% less memory than stock
Playwright `1.66.1` (and 3.98× faster / 27% less memory than the adapter); with `--share-browser`,
it was 3.63× faster and used 55% less memory than stock Playwright.
