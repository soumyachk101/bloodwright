import assert from 'node:assert/strict';
import { execFileSync, fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { availableParallelism, release, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { processChildren } from './memory.mjs';

/** @typedef {'stock' | 'stock-no-settle' | 'direct' | 'native'} Arm */
/** @typedef {'suite' | 'agents' | 'drivers' | 'mcp'} Workload */
/** @typedef {{ arm: Arm, chrome: string, base: string, suite: boolean, agent: number }} WorkerConfig */
/** @typedef {{ totalPssMiB: number, nonChromePssMiB: number }} Pss */
/** @typedef {Pss & { elapsedMs: number, chromeProcesses: number, measuredPids: number[] }} Sample */
/** @typedef {Partial<Pss> & { wallMs?: number, commandMs?: number, readyMs?: number, driverPssMiB?: number }} Metrics */
/** @typedef {Metrics & { samples?: Sample[], idleSamples?: Sample[] }} Trial */
/** @typedef {Trial & { workload: Workload, n: number, arm: Arm, round: number, warmup: boolean }} Row */
/** @typedef {Metrics & { workload: Workload, n: number, arm: Arm, rounds: number, ratiosVsStock: Partial<Record<keyof Metrics, number>> }} Summary */
/** @typedef {{ goto(url: string): Promise<unknown>, fill(selector: string, value: string): Promise<unknown>, click(selector: string): Promise<unknown>, textContent(selector: string): Promise<unknown>, evaluate(fn: () => unknown): Promise<unknown>, locator(selector: string): { ariaSnapshot(): Promise<string> } }} Page */
/** @typedef {{ close(): Promise<void> }} Closable */
/** @typedef {{ page: Page } & Closable} Session */
/** @typedef {() => Promise<{ playwright: { chromium: Chromium, driverProcess: import('node:child_process').ChildProcess }, stop(): Promise<void> }>} StockStart */
/** @typedef {{ launch(options: ReturnType<typeof launchOptions>): Promise<Closable & { newContext(): Promise<Closable & { newPage(): Promise<Page & Closable> }> }> }} Chromium */
/** @typedef {{ pid: number | undefined, ready: Promise<void>, run(url: string, item: string): Promise<void>, closeBrowser(): Promise<unknown> | undefined, stop(): Promise<void> }} StandaloneAgent */
/** @typedef {{ id: string, client: { send(method: string, params: object): Promise<unknown> }, newPage(): Promise<DirectPage> }} DirectContext */
/** @typedef {{ goto(url: string, options: { waitUntil: 'load' }): Promise<unknown>, locator(selector: string): { fill(value: string): Promise<unknown>, click(): Promise<unknown> }, evaluate(source: string): Promise<unknown>, setViewportSize(size: { width: number, height: number }): Promise<unknown>, send(method: 'Accessibility.getFullAXTree'): Promise<{nodes: unknown[]}>, close(): Promise<void> }} DirectPage */

// Linux + Python 3, installed package dependencies, Chrome and a built native driver.
// Run: node benchmarks/native-driver-bench.mjs [--chrome PATH] [--native PATH] [--output PATH] [--no-memory]
// Sampling memory costs CPU, and more of it for arms with more processes. --no-memory times without it.
const file = fileURLToPath(import.meta.url);
const repo = fileURLToPath(new URL('../', import.meta.url));
const pkg = join(repo, 'packages/bloodwright');
const require = createRequire(join(pkg, 'package.json'));
/** @type {Arm[]} */
const arms = ['stock', 'stock-no-settle', 'direct', 'native'];
// Playwright MCP waits 500 ms after each action by default, so MCP also runs without that wait.
/** @param {Workload} workload */
const armsFor = workload => arms.filter(arm => workload === 'mcp' || arm !== 'stock-no-settle');
const sampleDelayMs = 30;
const timeout = 60_000;
const { values: options } = parseArgs({ options: {
  chrome: { type: 'string', default: process.env.BLOODWRIGHT_BENCH_CHROME ?? 'google-chrome' },
  native: { type: 'string', default: process.env.BLOODWRIGHT_NATIVE_BIN ?? join(repo, 'driver/build/bloodwright') },
  output: { type: 'string' },
  seed: { type: 'string', default: '7321' },
  smoke: { type: 'boolean' },
  'no-memory': { type: 'boolean' },
  worker: { type: 'string' },
} });
const native = resolve(options.native);

const fixture = `<!doctype html><meta charset=utf-8><title>Team Todos</title><link rel=icon href="data:,">
<h1>Team Todos</h1>
<form><label>New task <input id=task required></label><button id=add>Add task</button></form>
<ul aria-label="Tasks"><li>Review notes</li><li>Reply to team</li></ul>
<p id=summary>2 tasks</p>
<script>
  document.querySelector('form').addEventListener('submit', event => {
    event.preventDefault();
    const list = document.querySelector('ul');
    const item = document.createElement('li');
    item.textContent = document.querySelector('#task').value.trim();
    if (item.textContent) list.append(item);
    document.querySelector('#task').value = '';
    document.querySelector('#summary').textContent = list.children.length + ' tasks';
  });
</script>`;

// Own/reap Chrome descendants that detach from their original driver.
const supervisor = `
import ctypes, os, subprocess, sys
libc = ctypes.CDLL(None, use_errno=True)
if libc.prctl(36, 1, 0, 0, 0):
    raise OSError(ctypes.get_errno(), "PR_SET_CHILD_SUBREAPER")
worker = subprocess.Popen(sys.argv[1:], env={**os.environ, "BW_NATIVE_BENCH_SUBREAPER": str(os.getpid())})
while True:
    pid, status = os.waitpid(-1, 0)
    if pid == worker.pid:
        sys.exit(os.waitstatus_to_exitcode(status))
`;

/** @template T @param {T[]} values @param {() => number} random */
function shuffled(values, random) {
  const order = [...values];
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}

/** @template T @param {Promise<T>} promise @param {string} description */
function limited(promise, description) {
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** @type {Promise<never>} */
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Timed out: ' + description)), timeout);
    timer.unref();
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/** @param {number} pid @param {string} fileName */
async function proc(pid, fileName) {
  try {
    return await readFile(`/proc/${pid}/${fileName}`, 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && ['ENOENT', 'ESRCH', 'EIO'].some(code => code === error.code))) throw error;
  }
}

/** @param {number} start @returns {Promise<Sample>} */
async function memory(start) {
  const elapsedMs = performance.now() - start;
  const children = await processChildren();
  const supervisorPid = Number(process.env.BW_NATIVE_BENCH_SUBREAPER);
  const parentByPid = new Map();
  const pids = new Set(children.get(supervisorPid));
  for (const pid of pids) {
    for (const child of children.get(pid) ?? []) {
      parentByPid.set(child, pid);
      pids.add(child);
    }
  }
  pids.delete(process.pid);
  const processes = new Map(await Promise.all([...pids].map(async pid => {
    const [rollup, comm] = await Promise.all([proc(pid, 'smaps_rollup'), proc(pid, 'comm')]);
    return /** @type {const} */ ([pid, { kib: Number(/^Pss:\s+(\d+) kB$/m.exec(rollup ?? '')?.[1]), comm: comm?.trim() ?? '' }]);
  })));
  const chrome = new Set();
  for (const [pid, data] of processes) {
    if (/^(?:google-)?(?:chrome|chromium)(?:[_-]|$)/.test(data.comm)) chrome.add(pid);
  }
  let total = 0;
  let nonChrome = 0;
  let chromeProcesses = 0;
  const measuredPids = [];
  for (const [pid, { kib }] of processes) {
    if (!Number.isFinite(kib)) continue;
    /** @type {number | undefined} */
    let ancestor = pid;
    while (ancestor !== undefined && !chrome.has(ancestor)) ancestor = parentByPid.get(ancestor);
    if (ancestor === undefined) nonChrome += kib;
    else chromeProcesses++;
    total += kib;
    measuredPids.push(pid);
  }
  return { elapsedMs, totalPssMiB: total / 1024, nonChromePssMiB: nonChrome / 1024, chromeProcesses, measuredPids };
}

/** @param {number} start */
function sampler(start) {
  /** @type {Sample[]} */
  const samples = [];
  let stopped = false;
  async function take() {
    if (options['no-memory']) return;
    const sample = await memory(start);
    samples.push(sample);
    return sample;
  }
  const loop = (async () => {
    while (!stopped && !options['no-memory']) {
      await take();
      if (!stopped) await delay(sampleDelayMs);
    }
  })().catch(error => error);
  return {
    take,
    async stop() {
      stopped = true;
      const error = await loop;
      if (error) throw error;
      return samples.sort((a, b) => a.elapsedMs - b.elapsedMs);
    },
  };
}

/** @param {Sample[]} samples @returns {Pss} */
function peaks(samples) {
  return {
    totalPssMiB: Math.max(0, ...samples.map(sample => sample.totalPssMiB)),
    nonChromePssMiB: Math.max(0, ...samples.map(sample => sample.nonChromePssMiB)),
  };
}

/** @param {string} chrome */
const launchOptions = chrome => ({ executablePath: chrome, headless: true, chromiumSandbox: false });

/** @param {'direct-session' | 'dom-snapshot' | 'native-driver'} name */
const loadBackend = name => import(new URL(`../packages/bloodwright/${name}.js`, import.meta.url).href);

/** @param {string} chrome @returns {Promise<Session>} */
async function directPage(chrome) {
  const { launchDirectSession } = /** @type {{ launchDirectSession(options: ReturnType<typeof launchOptions> & { engine: string }): Promise<Closable & {newContext(): Promise<DirectContext>}> }} */ (await loadBackend('direct-session'));
  const { plainHtmlNodes } = /** @type {{ plainHtmlNodes(page: DirectPage): Promise<unknown[] | null> }} */ (await loadBackend('dom-snapshot'));
  const { formatAriaTree } = await import('../packages/bloodwright/snapshot.js');
  const browser = await launchDirectSession({ ...launchOptions(chrome), engine: 'chromium' });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.setViewportSize({ width: 1280, height: 720 });
    return {
      page: {
        goto: url => page.goto(url, { waitUntil: 'load' }),
        fill: (selector, value) => page.locator(selector).fill(value),
        click: selector => page.locator(selector).click(),
        textContent: selector => page.evaluate(`document.querySelector(${JSON.stringify(selector)}).textContent`),
        evaluate: fn => page.evaluate(`(${fn})()`),
        locator: selector => ({
          async ariaSnapshot() {
            assert.equal(selector, 'body');
            const nodes = await plainHtmlNodes(page) ?? (await page.send('Accessibility.getFullAXTree')).nodes;
            return formatAriaTree(/** @type {Parameters<typeof formatAriaTree>[0]} */ (nodes)).text;
          },
        }),
      },
      async close() {
        try {
          await page.close();
          await context.client.send('Target.disposeBrowserContext', { browserContextId: context.id });
        } finally {
          await browser.close();
        }
      },
    };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

/** @param {Chromium} chromium @param {string} chrome @returns {Promise<Session>} */
async function playwrightPage(chromium, chrome) {
  const browser = await chromium.launch(launchOptions(chrome));
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    return { page, async close() {
      try {
        await page.close();
        await context.close();
      } finally {
        await browser.close();
      }
    } };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

/** @param {Page} page @param {string} url @param {string} item @param {boolean} suite */
async function task(page, url, item, suite) {
  await page.goto(url);
  await page.fill('#task', item);
  await page.click('#add');
  assert.equal(await page.textContent('#summary'), '3 tasks');
  if (suite) assert.equal(await page.evaluate(() => document.querySelector('ul')?.lastElementChild?.textContent), item);
  assert((await page.locator('body').ariaSnapshot()).includes(item), 'Task missing from snapshot');
}

/** @param {WorkerConfig} config */
async function worker({ arm, chrome, base, suite, agent }) {
  const session = arm === 'direct' ? await directPage(chrome) : await playwrightPage(arm === 'stock'
    ? require('playwright-core').chromium
    : (/** @type {{chromium: Chromium}} */ (await loadBackend('native-driver'))).chromium, chrome);
  const close = new Promise(resolve => {
    process.once('disconnect', resolve);
    process.once('message', resolve);
  });
  try {
    const start = performance.now();
    for (let i = 1; i <= (suite ? 15 : 1); i++) {
      await task(session.page, `${base}/app?agent=${agent}&test=${i}`, `Review task ${agent}-${i}`, suite);
    }
    const commandMs = performance.now() - start;
    assert(process.send, 'Expected a forked benchmark worker');
    process.send({ commandMs });
    await close;
  } finally {
    await session.close();
  }
}

/** @param {WorkerConfig} config */
function nodeAgent(config) {
  const child = fork(file, ['--worker', JSON.stringify(config)], {
    env: { ...process.env, BLOODWRIGHT_NATIVE_BIN: native }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exited = once(child, 'exit');
  const done = limited(Promise.race([
    once(child, 'message').then(([result]) => /** @type {{commandMs: number}} */ (result)),
    exited.then(([code, signal]) => { throw new Error(`Node agent exited early (${signal ?? code})`); }),
  ]), 'Node agent workflow');
  return { pid: child.pid, done, async stop() {
    if (child.connected) child.disconnect();
    try {
      const [code, signal] = await limited(exited, 'Node agent shutdown');
      assert.equal(code, 0, 'Node agent shutdown: ' + signal);
    } catch (error) {
      child.kill('SIGKILL');
      throw error;
    }
  } };
}

/** @param {Arm} arm @param {string} chrome @returns {StandaloneAgent} */
function mcpAgent(arm, chrome) {
  const stock = arm === 'stock' || arm === 'stock-no-settle';
  const child = spawn(arm === 'native' ? native : process.execPath,
    arm === 'native' ? ['mcp', '--native', '--engine', 'chromium']
      : stock ? [join(pkg, 'node_modules/playwright/cli.js'), 'mcp', '--headless', '--isolated', '--executable-path', chrome,
        ...(arm === 'stock-no-settle' ? ['--timeout-settle', '0'] : [])]
        : [join(pkg, 'cli.js'), 'mcp', '--no-native', '--engine', 'chromium'], {
      env: { ...process.env, BLOODWRIGHT_BROWSER_PATH: chrome, BLOODWRIGHT_DRIVER: 'direct' },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
  const exited = once(child, 'close');
  /** @type {Map<number, { resolve: (result: unknown) => void, reject: (error: unknown) => void }>} */
  const requests = new Map();
  let next = 0;
  /** @type {unknown} */
  let closedError;
  /** @param {unknown} error */
  function fail(error) {
    closedError ??= error;
    for (const { reject } of requests.values()) reject(error);
    requests.clear();
  }
  child.on('error', fail);
  child.stdin.on('error', fail);
  exited.then(([code, signal]) => fail(new Error(`MCP exited (${signal ?? code})`)), fail);
  createInterface({ input: child.stdout }).on('line', line => {
    try {
      const { id, result, error } = JSON.parse(line);
      const request = requests.get(id);
      requests.delete(id);
      if (error) request?.reject(new Error(error.message));
      else request?.resolve(result);
    } catch (error) {
      fail(error);
    }
  });
  /** @param {string} method @param {object} params @returns {Promise<unknown>} */
  function rpc(method, params) {
    if (closedError) return Promise.reject(closedError);
    const id = ++next;
    return limited(new Promise((resolve, reject) => {
      requests.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    }), method).finally(() => requests.delete(id));
  }
  /** @param {string} name @param {object} args */
  async function tool(name, args) {
    const result = /** @type {{content: {text: string}[], isError?: boolean}} */
      (await rpc('tools/call', { name: 'browser_' + name, arguments: args }));
    const text = result.content.map(block => block.text).join('\n');
    assert(!result.isError, name + ': ' + text);
    return text;
  }
  return {
    pid: child.pid,
    ready: rpc('initialize', {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'native-driver-bench', version: '1' },
    }).then(result => {
      assert((/** @type {{capabilities?: {tools?: object}}} */ (result))?.capabilities?.tools);
      child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    }),
    async run(url, item) {
      await tool(stock ? 'navigate' : 'open', { url });
      await tool(stock ? 'type' : 'fill', { target: '#task', [stock ? 'text' : 'value']: item });
      await tool('click', { target: '#add' });
      const summary = stock ? await tool('evaluate', { function: "() => document.querySelector('#summary').textContent" })
        : await tool('text', { target: '#summary' });
      assert(summary.includes('3 tasks'));
      assert((await tool('snapshot', {})).includes(item), 'Task missing from MCP snapshot');
    },
    closeBrowser: () => tool('close', {}),
    async stop() {
      child.stdin.end();
      try {
        const [code, signal] = await limited(exited, 'MCP shutdown');
        assert.equal(code, 0, 'MCP shutdown: ' + signal);
      } catch (error) {
        child.kill('SIGKILL');
        throw error;
      }
    },
  };
}

/** @param {string} chrome @param {StockStart} start @returns {StandaloneAgent} */
function stockDriver(chrome, start) {
  /** @type {Awaited<ReturnType<StockStart>> | undefined} */
  let connection;
  /** @type {Session | undefined} */
  let session;
  return {
    ready: limited(start(), 'Playwright run-driver startup').then(result => { connection = result; }),
    get pid() { return connection?.playwright.driverProcess.pid; },
    async run(url, item) {
      assert(connection);
      session = await playwrightPage(connection.playwright.chromium, chrome);
      await task(session.page, url, item, false);
    },
    closeBrowser: () => session?.close(),
    async stop() {
      if (!connection) return;
      const child = connection.playwright.driverProcess;
      const exited = child.exitCode === null ? once(child, 'exit') : Promise.resolve([child.exitCode]);
      try {
        const [, [code]] = await limited(Promise.all([connection.stop(), exited]), 'Playwright run-driver shutdown');
        assert.equal(code, 0);
      } catch (error) {
        child.kill('SIGKILL');
        throw error;
      }
    },
  };
}

/** @param {{stop(): Promise<void>}[]} agents */
async function stopAll(agents) {
  const results = await Promise.allSettled(agents.map(agent => agent.stop()));
  const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
  if (errors.length) throw new AggregateError(errors, 'Agent shutdown failed');
}

/** @param {{workload: Workload, n: number, arm: Arm, chrome: string, base: string, stockStart: StockStart}} config @returns {Promise<Trial>} */
async function runTrial({ workload, n, arm, chrome, base, stockStart }) {
  /** @type {{stop(): Promise<void>}[]} */
  const agents = [];
  const start = performance.now();
  const monitor = sampler(start);
  let samples;
  let idleSamples;
  let readyMs;
  let commandMs;
  let wallMs;
  let excludedMs = 0;
  let phaseStart = 0;
  try {
    if (workload === 'drivers' || workload === 'mcp') {
      const drivers = Array.from({ length: n }, () => {
        const agent = arm === 'stock' && workload === 'drivers' ? stockDriver(chrome, stockStart) : mcpAgent(arm, chrome);
        agents.push(agent);
        return agent;
      });
      await Promise.all(drivers.map(agent => agent.ready));
      readyMs = performance.now() - start;
      const beforeIdle = performance.now();
      idleSamples = [];
      for (let i = 0; i < 3; i++) {
        const sample = await memory(start);
        assert.equal(sample.chromeProcesses, 0, 'Unexpected Chrome process before opening a browser');
        assert(drivers.every(agent => agent.pid !== undefined && sample.measuredPids.includes(agent.pid)), 'Ready sample must include every driver PID');
        idleSamples.push(sample);
        if (i < 2) await delay(sampleDelayMs);
      }
      excludedMs = performance.now() - beforeIdle;
      phaseStart = performance.now() - start;
      if (n <= 8) {
        await Promise.all(drivers.map((agent, i) => agent.run(base + '/app', 'Review task ' + i)));
        const beforeSample = performance.now();
        await monitor.take();
        excludedMs += performance.now() - beforeSample;
        await Promise.all(drivers.map(agent => agent.closeBrowser()));
      }
    } else {
      const suite = workload === 'suite';
      const workers = Array.from({ length: n }, (_, i) => {
        const agent = nodeAgent({ arm, chrome, base, suite, agent: i });
        agents.push(agent);
        return agent;
      });
      const results = await Promise.all(workers.map(agent => agent.done));
      if (suite) commandMs = results[0].commandMs;
      const beforeSample = performance.now();
      await monitor.take();
      excludedMs = performance.now() - beforeSample;
    }
  } finally {
    try {
      await stopAll(agents);
      wallMs = performance.now() - start - excludedMs;
    } finally {
      samples = (await monitor.stop()).filter(sample => sample.elapsedMs >= phaseStart);
    }
  }
  if (idleSamples && n > 8) return { readyMs, driverPssMiB: peaks(idleSamples).nonChromePssMiB, idleSamples };
  if (options['no-memory']) return { wallMs, commandMs, readyMs };
  assert(samples.some(sample => sample.chromeProcesses > 0), 'Missing browser PSS samples');
  /** @type {Trial} */
  const result = { wallMs, ...peaks(samples), samples };
  if (commandMs !== undefined) result.commandMs = commandMs;
  if (idleSamples) Object.assign(result, { readyMs, driverPssMiB: peaks(idleSamples).nonChromePssMiB, idleSamples });
  return result;
}

/** @param {number[]} values */
function median(values) {
  const middle = [...values].sort((a, b) => a - b);
  return (middle[Math.floor(middle.length / 2)] + middle[Math.floor((middle.length - 1) / 2)]) / 2;
}

/** @param {Row[]} rows @returns {Summary[]} */
function summarize(rows) {
  /** @type {(keyof Metrics)[]} */
  const keys = ['wallMs', 'commandMs', 'totalPssMiB', 'nonChromePssMiB', 'readyMs', 'driverPssMiB'];
  const groups = Map.groupBy(rows.filter(row => !row.warmup), row => [row.workload, row.n, row.arm].join('/'));
  const results = [...groups.values()].map(group => {
    const { workload, n, arm } = group[0];
    /** @type {Summary} */
    const result = { workload, n, arm, rounds: group.length, ratiosVsStock: {} };
    for (const key of keys) {
      const values = group.map(row => row[key]);
      if (values.every(value => value !== undefined)) result[key] = median(values);
    }
    return result;
  });
  for (const row of results) {
    const stock = results.find(other => other.arm === 'stock' && other.workload === row.workload && other.n === row.n);
    assert(stock);
    for (const key of keys) {
      const value = row[key], baseline = stock[key];
      if (value !== undefined && baseline !== undefined) row.ratiosVsStock[key] = baseline / value;
    }
  }
  return results;
}

/** @param {Summary[]} results */
function printTables(results) {
  /** @type {Record<Workload, [keyof Metrics, string][]>} */
  const fields = {
    suite: [['wallMs', 'Wall ms'], ['commandMs', 'Commands ms'], ['totalPssMiB', 'Total PSS MiB'], ['nonChromePssMiB', 'Non-Chrome PSS MiB']],
    agents: [['wallMs', 'Wall ms'], ['totalPssMiB', 'Total PSS MiB'], ['nonChromePssMiB', 'Non-Chrome PSS MiB']],
    drivers: [['readyMs', 'Ready ms'], ['driverPssMiB', 'Driver-only PSS MiB'], ['wallMs', 'Wall ms'],
      ['totalPssMiB', 'Total PSS MiB'], ['nonChromePssMiB', 'Non-Chrome PSS MiB']],
    mcp: [['readyMs', 'Ready ms'], ['driverPssMiB', 'Server-only PSS MiB'], ['wallMs', 'Wall ms'],
      ['totalPssMiB', 'Total PSS MiB'], ['nonChromePssMiB', 'Non-Chrome PSS MiB']],
  };
  for (const [workload, columns] of Object.entries(fields)) {
    console.log('\n' + workload + ': medians (stock / arm ratio)');
    console.log('| N | Arm | Rounds | ' + columns.map(([, name]) => name).join(' | ') + ' |');
    console.log('|' + ' --- |'.repeat(3 + columns.length));
    for (const row of results.filter(row => row.workload === workload).sort((a, b) => a.n - b.n || arms.indexOf(a.arm) - arms.indexOf(b.arm))) {
      const cells = columns.map(([key]) => {
        const value = row[key], ratio = row.ratiosVsStock[key];
        return value === undefined || ratio === undefined ? '—' : `${value.toFixed(1)} (${ratio.toFixed(2)}x)`;
      });
      console.log(`| ${row.n} | ${row.arm} | ${row.rounds} | ${cells.join(' | ')} |`);
    }
  }
}

async function main() {
  const seed = Number(options.seed);
  assert(Number.isSafeInteger(seed) && seed >= 0 && seed <= 0xffffffff, 'Seed must be an unsigned 32-bit integer');
  let state = seed;
  const random = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const chrome = options.chrome.includes('/') ? resolve(options.chrome)
    : execFileSync('which', [options.chrome], { encoding: 'utf8' }).trim();
  const chromeVersion = execFileSync(chrome, ['--version'], { encoding: 'utf8' }).trim();
  /** @type {string} */
  const coreEntry = require.resolve('playwright-core/lib/coreBundle');
  const { oop: { start: stockStart } } = /** @type {{oop: {start: StockStart}}} */ (require(coreEntry));
  const server = createServer((req, res) => {
    if (req.url?.split('?')[0] !== '/app') res.writeHead(404).end();
    else res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(fixture);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');
  const base = 'http://127.0.0.1:' + address.port;
  const rows = [];
  /** @type {[Workload, number][]} */
  const plan = options.smoke ? [['suite', 1], ['agents', 1], ['drivers', 1], ['drivers', 16], ['mcp', 1]] : [
    ['suite', 1], ['agents', 1], ['agents', 4], ['agents', 8],
    ['drivers', 1], ['drivers', 4], ['drivers', 8], ['drivers', 16],
    ['mcp', 1], ['mcp', 4], ['mcp', 8],
  ];
  try {
    for (const [workload, n] of plan) {
      const rounds = options.smoke ? 1 : 5;
      for (let round = options.smoke ? 1 : 0; round <= rounds; round++) {
        for (const arm of shuffled(armsFor(workload), random)) {
          const result = await runTrial({ workload, n, arm, chrome, base, stockStart })
            .catch(error => { throw new Error(`${workload} N=${n} ${arm} round=${round}`, { cause: error }); });
          rows.push({ workload, n, arm, round, warmup: round === 0, ...result });
          const elapsed = result.wallMs ?? result.readyMs;
          assert(elapsed !== undefined);
          console.log(`${workload} N=${n} ${arm} ${round || 'warmup'}: ${elapsed.toFixed(1)} ms`);
        }
      }
    }
  } finally {
    server.close();
  }
  const results = summarize(rows);
  const report = {
    host: { node: process.version, kernel: release(), cpus: availableParallelism(), ramMiB: Math.round(totalmem() / 2 ** 20) },
    chrome, chromeVersion, playwright: require('playwright-core/package.json').version,
    revision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim(),
    native, seed, sampleDelayMs, smoke: options.smoke ?? false, sampledMemory: !options['no-memory'], rows, results,
  };
  const output = options.output ?? (options.smoke ? undefined : join(repo, 'benchmarks/native-driver-results.json'));
  if (output) await writeFile(output, JSON.stringify(report, null, 2) + '\n');
  printTables(results);
}

if (options.worker) {
  await worker(JSON.parse(options.worker));
} else if (process.env.BW_NATIVE_BENCH_SUBREAPER) {
  await main();
} else {
  assert.equal(process.platform, 'linux', 'PSS measurement requires Linux');
  const child = spawn('python3', ['-c', supervisor, process.execPath, file, ...process.argv.slice(2)], { stdio: 'inherit' });
  const [code, signal] = await once(child, 'exit');
  if (signal) throw new Error('Benchmark interrupted: ' + signal);
  process.exitCode = code;
}
