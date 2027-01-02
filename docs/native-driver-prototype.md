# Native Blood driver prototype

The prototype keeps the benchmark's Playwright API calls unchanged while a thin JS adapter forwards them to a Blood JSON-RPC process. It supports one context and page at a time and a subset of Playwright behavior; see the [driver README](../driver/README.md). The standalone native MCP arm runs without a Node process per agent.

## Reproduce

```sh
BLOOD_CC=/usr/bin/clang-18 bash scripts/build-native-driver.sh driver/build/bloodwright
node benchmarks/native-driver-bench.mjs --chrome google-chrome
```

The [harness](../benchmarks/native-driver-bench.mjs) needs Linux, Python 3, and the installed package dependencies. The run used Ubuntu 22.04 (Linux 6.8, 8 CPUs), Chrome for Testing 156.0.8078.47, Playwright 1.66.1, and Node 22.12.0. All arms used the same local Todo/form fixture and Chrome executable, with their own default launch flags and snapshot implementations. Each arm had one warmup, then five measured rounds at N=1 and N=4 and three at N=8 and N=16; arm order was shuffled.

The harness samples descendant PSS from `/proc/<pid>/smaps_rollup`. It sums non-Chrome PSS **within each sample before taking the peak**, rather than subtracting independent peaks. The shared harness process is excluded. Driver-only samples contain all N drivers and no Chrome; driver readiness is the time until all N respond to the protocol handshake. The output is generated locally at `benchmarks/native-driver-results.json`.

## Results

All values are medians. Wall time includes Chrome launch and shutdown. Suite command time excludes launch and teardown but still includes browser work. PSS is in MiB.

### 15-test Playwright-API suite

Each test navigates, fills and submits the form, verifies text and an evaluated value, and checks an ARIA snapshot.

| Arm | Wall ms | Command ms | Peak total PSS | Peak non-Chrome PSS |
|---|---:|---:|---:|---:|
| Stock Playwright | 1562.0 | 1135.7 | 396.6 | 106.5 |
| Bloodwright JS direct-CDP | 714.8 | 487.0 | 228.4 | 32.6 |
| Bloodwright JS + native Blood | 690.8 | 503.3 | 225.7 | 26.8 |

### Parallel Playwright-API Node agents

Each Node process launches its own browser, performs one form task and checks a snapshot, then closes.

| N | Arm | Wall ms | Peak total PSS | Peak non-Chrome PSS |
|---:|---|---:|---:|---:|
| 1 | Stock Playwright | 526.4 | 337.3 | 88.4 |
| 1 | JS direct-CDP | 247.6 | 205.7 | 30.5 |
| 1 | JS + native Blood | 221.9 | 205.3 | 26.6 |
| 4 | Stock Playwright | 727.5 | 1086.6 | 325.7 |
| 4 | JS direct-CDP | 339.5 | 611.2 | 80.5 |
| 4 | JS + native Blood | 299.9 | 608.8 | 76.3 |
| 8 | Stock Playwright | 1199.2 | 2005.9 | 624.3 |
| 8 | JS direct-CDP | 581.7 | 1072.8 | 149.3 |
| 8 | JS + native Blood | 530.2 | 1066.9 | 130.3 |

### Parallel standalone drivers

Stock uses a Playwright `run-driver` process per agent. The Bloodwright arms use Node MCP and native MCP, respectively. N=16 measured startup only.

| N | Arm | Ready ms, no Chrome | Driver-only peak PSS | Wall ms | Peak total PSS | Peak non-Chrome PSS during task |
|---:|---|---:|---:|---:|---:|---:|
| 1 | Stock Playwright | 225.5 | 85.2 | 523.7 | 336.8 | 87.1 |
| 1 | Node MCP | 42.2 | 26.3 | 273.3 | 205.9 | 27.2 |
| 1 | Native MCP | 5.5 | 1.3 | 207.6 | 180.1 | 1.5 |
| 4 | Stock Playwright | 238.6 | 308.5 | 743.3 | 1086.5 | 315.5 |
| 4 | Node MCP | 49.7 | 74.0 | 388.5 | 610.4 | 89.6 |
| 4 | Native MCP | 13.1 | 1.7 | 309.7 | 536.2 | 2.3 |
| 8 | Stock Playwright | 322.9 | 588.9 | 1253.9 | 1997.7 | 603.8 |
| 8 | Node MCP | 67.0 | 123.9 | 607.6 | 1068.9 | 134.1 |
| 8 | Native MCP | 21.6 | 2.3 | 482.1 | 944.6 | 3.4 |
| 16 | Stock Playwright | 577.7 | 1145.4 | — | — | — |
| 16 | Node MCP | 113.0 | 217.0 | — | — | — |
| 16 | Native MCP | 40.3 | 3.3 | — | — | — |

## What to port

- **Prioritize the standalone agent driver:** Keep the process lifecycle, CDP transport, and core agent commands in Blood so agents do not need their own Node runtime. At N=16 the native MCP arm was 2.8× faster to become ready and used 66× less driver-only PSS than Node MCP (14.3× faster and 349× less than stock). At N=8 with Chrome running, it was 1.26× faster and used 12% less total PSS than Node MCP (2.60× faster and 53% less PSS than stock). The benchmark measures these components together, not each component's contribution.
- **Do not broadly port the suite runner or Playwright compatibility layer for speed on this evidence:** Native cut suite wall time by 3% and non-Chrome PSS by 18% versus JS direct-CDP, but suite commands took 3% longer and total PSS fell only 1%. At N=8, the native Node-agent path cut wall time by 9% and non-Chrome PSS by 13% versus JS direct-CDP, while total PSS changed by less than 1%. Most of the improvement over stock was already available without the native adapter.

No Chrome-inclusive workload reached a 3× wall-time speedup or a 3× reduction in total PSS. These are results for one fixture, not a full compatibility or real-suite performance claim.
