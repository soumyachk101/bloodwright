# Real-project Playwright compatibility

Ten public repositories were selected before seeing Bloodwright results: 11 distinct suites plus a measured Mermaid subset. [projects.json](projects.json) records the pins and configs; [results.json](results.json) records counts, timings, named losses with errors, and diagnostic reruns.

The six new suites ran unmodified with the same config and specs on both runners, replacing `playwright test` with `bloodwright test` and selecting Chromium where required. The existing benchmark used the audit configs and local setup in [real-suites-setup.sh](../../benchmarks/real-suites-setup.sh), including the TodoMVC mirror (fixture URL changed) and Astro's test-utils symlink. This verifies the standalone runner on these Chromium suites, not a universal import swap.

## Results

Cells show **passed / failed / skipped · wall seconds**. All Bloodwright runs and the first five stock rows used **Chrome for Testing 156.0.8078.47**; the other stock runs used the listed Playwright-bundled headless shells. Post-fix subsets are labeled and are not full-suite counts. A dash means no post-fix rerun.

| Suite | Stock browser | Stock | Bloodwright initial | Bloodwright post-fix |
|---|---|---:|---:|---:|
| Playwright TodoMVC | Same Chrome | 24 / 0 / 0 · 4.48 | 24 / 0 / 0 · 1.92 | — |
| Mermaid full DOM | Same Chrome | 63 / 0 / 0 · 22.93 | 63 / 0 / 0 · 21.36 | — |
| Astro Alpine | Same Chrome | 3 / 0 / 0 · 5.42 | 3 / 0 / 0 · 4.40 | — |
| SvelteKit hash routing | Same Chrome | 13 / 0 / 0 · 6.94 | 13 / 0 / 0 · 4.82 | — |
| SvelteKit adapter-node | Same Chrome | 20 / 0 / 0 · 4.95 | 20 / 0 / 0 · 3.26 | — |
| RealWorld banking app | Headless Shell 131.0.6778.33 | 40 / 1 / 0 · 67.73 | 33 / 8 / 0 · 57.48 | 39 / 2 / 0 · 67.59 (full) |
| Vue Router Chromium | Headless Shell 159.0.8154.6 | 82 / 0 / 3 · 53.49 | 82 / 0 / 3 · 37.58 | — |
| SolidStart | Headless Shell 151.0.7922.34 | 47 / 0 / 0 · 42.34 | 47 / 0 / 0 · 34.77 | — |
| Analog Tailwind | Headless Shell 159.0.8154.6 | 2 / 0 / 1 · 8.84 | 1 / 1 / 1 · 5.35 | — |
| Radix UI | Headless Shell 149.0.7827.55 | 294 / 0 / 1 · 173.11 | 293 / 1 / 1 · 121.86 | 40 / 1 / 0 · 47.36 (`popover.spec.ts` only) |
| Slidev | Headless Shell 160.0.8195.19 | 86 / 2 / 0 · 106.57 | 83 / 5 / 0 · 133.69 | 39 / 0 / 0 · 41.85 (four specs, one worker) |

The **Mermaid JSON-fold subset**, already counted in full DOM, passed **6 / 0 / 0** on both runners in the same Chrome (stock **3.63 s**, Bloodwright **2.99 s**). The benchmark's shared-context arm also matched every passing test ID; its wall times are in the JSON. Runs used nvm Node 24. Initial timings are one observation per arm, include runner and server startup, and mix browser builds in the six new suites. They do not establish a speed or memory claim.

## Bloodwright bugs fixed

1. **Nested fixtures.** The runner rejected callbacks such as `({ pages: { formPage, listPage, page } })`. It now resolves the top-level fixture and lets JavaScript destructure its value. Four RealWorld bank-account tests recovered.
2. **Strict click resolution after hover.** Moving the pointer added a matching descendant of the date-picker target. Bloodwright now holds on to the resolved target during click rechecks instead of rerunning strict selection mid-action. Three RealWorld date-range tests recovered; a new click on an already ambiguous locator still fails.
3. **Modifier chords.** `Shift+Space` sent Space with a Shift flag but no Shift keydown or keyup. The runner now emits both modifier events, so Slidev's key tracking sees the chord. Its shortcut test went from 0/3 to 3/3 in isolated repeats.

## Remaining differences and limits

- **RealWorld:** All seven original stock-passing failures passed on rerun. `updates information` failed on stock and on both Bloodwright runs. `pagination works for contact transactions` passed initially on both runners but failed on the post-fix run (expected 3 requests, received 2). The intermittent failure's cause was not established. Counts include the database-seeding setup test.
- **Analog:** `host-apply.spec.ts` reproduced the transparent-background failure on Bloodwright; same-Chrome stock passed the unmodified spec. An instrumented run on both runners observed transparent background and no padding immediately, then the correct styles at the 100 ms sample. The visibility assertion did not wait for the styles to apply.
- **Radix UI:** The original forward-Tab loss passed in the post-fix `popover.spec.ts` run, but is not considered fixed. An instrumented story showed both runners on the same Chrome intermittently focus `before` instead of reaching the iframe-exit sentinel that redirects to `after`; why the sentinel was skipped is unverified. A pre-fix popover rerun instead had a nested-popover close failure (two dialogs instead of one). The post-fix run's reverse-Tab failure then reproduced once in six runs on **each** runner in the same Chrome.
- **Slidev:** The post-fix rerun covered only `basic.spec.ts`, `image-layout.spec.ts`, `navigation.spec.ts`, and `presenter.spec.ts`. Besides the shortcut failure, the initial Bloodwright losses were `basic nav`, the `image-right-string-style` layout assertion, and two presenter sync tests. The first two also failed on same-Chrome stock during diagnosis; the presenter losses did not recur in the focused Bloodwright runs. A separate pre-fix Bloodwright rerun timed out hovering the bottom-left slide link; it passed post-fix. Initial stock-only failures were `marks only the currently visible slide with slidev-page-active` and `joining via bare entry URL or reloading a stale URL keeps other windows in place`. Full-suite post-fix parity was not measured.
- **Browser coverage:** Without `--project=chromium`, the Vue Router config failed before running tests: `bloodwright test does not support these config settings: use.defaultBrowserType`. Firefox, WebKit, and both WebKit HMR projects were excluded. This comparison does not establish one-line compatibility for non-Chromium Playwright configs.
