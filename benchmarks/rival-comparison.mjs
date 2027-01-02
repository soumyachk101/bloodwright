// Four MCP workloads and a 40-spec runner on one pinned browser. See "Rival comparison" in README.md.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { availableParallelism, cpus, release, tmpdir, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { fixturePage, fixtures } from './cli-mcp-fixtures.mjs';
import { sampleMemory } from './memory.mjs';

const { values } = parseArgs({ options: {
  browser: { type: 'string', default: process.env.BLOODWRIGHT_BENCH_CHROME },
  baseline: { type: 'string' },
  runs: { type: 'string', default: '7' },
  json: { type: 'string' },
} });
if (!values.browser) throw new Error('Pass --browser <chrome executable> or set BLOODWRIGHT_BENCH_CHROME');
const runs = Number(values.runs);
if (!Number.isSafeInteger(runs) || runs < 1) throw new Error('--runs must be a positive integer');

const browser = await realpath(values.browser);
const root = fileURLToPath(new URL('..', import.meta.url));
const packageDir = join(root, 'packages/bloodwright');
const cli = join(packageDir, 'cli.js');
const note = 'deploy-ticket-4207-verified-by-the-on-call-engineer-ok-done';

const rows = Array.from({ length: 500 }, (_, index) => {
  const id = 'svc-' + String(index + 1).padStart(4, '0');
  return `<tr data-id="${id}"><th>${id}</th><td>us-east</td><td>${10 + (index * 13) % 240}ms</td><td><button id="edit-${index + 1}">Edit ${id}</button></td></tr>`;
}).join('');
const enterprise = `<!doctype html><meta charset="utf-8"><title>Fleet</title><link rel="icon" href="data:,">
<h1>Fleet (500)</h1><label>Search fleet <input id="search" type="search"></label>
<table><tbody id="fleet">${rows}</tbody></table>
<section id="editor" hidden><label>Change ticket <input id="note"></label><button id="save">Commit change</button></section>
<p role="status" id="result"></p>
<script>
  const byId = id => document.getElementById(id);
  byId('search').oninput = event => {
    for (const row of byId('fleet').rows) row.hidden = !row.dataset.id.includes(event.target.value);
  };
  byId('edit-420').onclick = () => { byId('editor').hidden = false; };
  byId('save').onclick = async () => {
    const note = byId('note').value;
    await fetch('/commit', { method: 'POST', body: note });
    byId('result').textContent = 'Committed: ' + note;
  };
</script>`;

const taskboard = `<!doctype html><meta charset="utf-8"><title>Taskboard</title><link rel="icon" href="data:,">
<form id="add"><label>Task title <input id="title"></label><button>Add task</button></form>
<input id="filter" placeholder="Filter tasks"><ul id="list"></ul><p id="summary">0 tasks (0 done)</p>
<script>
  const byId = id => document.getElementById(id);
  const tasks = [];
  function render() {
    byId('list').replaceChildren(...tasks.filter(task => task.title.includes(byId('filter').value)).map(task => {
      const item = document.createElement('li');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = task.done;
      box.setAttribute('aria-label', 'Done ' + task.title);
      box.onchange = () => { task.done = box.checked; render(); };
      item.append(box, task.title);
      return item;
    }));
    byId('summary').textContent = tasks.length + ' tasks (' + tasks.filter(task => task.done).length + ' done)';
  }
  byId('add').onsubmit = event => {
    event.preventDefault();
    tasks.push({ title: byId('title').value, done: false });
    byId('title').value = '';
    render();
  };
  byId('filter').oninput = render;
</script>`;

/** @type {Record<string, string>} */
const pages = {
  '/dashboard': fixturePage(fixtures.dashboard), '/store': fixturePage(fixtures.store),
  '/enterprise': enterprise, '/app': taskboard,
};
let committed = '';
/** @type {{ items?: string[] }} */
const order = {};
const server = createServer((request, response) => {
  if (request.method === 'POST') {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      if (request.url === '/commit') committed = body;
      if (request.url === '/store') order.items = JSON.parse(body).items;
      response.end('{}');
    });
    return;
  }
  const page = pages[request.url ?? ''];
  response.writeHead(page ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' }).end(page);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
assert.ok(address && typeof address === 'object');
const base = 'http://127.0.0.1:' + address.port;

/** @typedef {(name: string, args?: Record<string, unknown>) => Promise<string>} Call */

/** @param {Call} call */
async function dashboard(call) {
  await call('open', { url: base + '/dashboard' });
  assert.match(await call('snapshot'), /Northstar/);
  await call('fill', { target: '#search', value: 'Northstar' });
  await call('click', { target: '#edit-northstar' });
  await call('click', { target: '#resolve' });
  await call('click', { target: '#save-ticket' });
  assert.equal(await call('text', { target: '#status' }), 'Resolved');
}

/** @param {Call} call @param {string[]} products */
async function checkout(call, products) {
  delete order.items;
  await call('click', { target: '#category-camping' });
  for (const product of products) await call('click', { target: product });
  await call('click', { target: '#open-cart' });
  await call('fill', { target: '#customer', value: 'Ada Example' });
  await call('fill', { target: '#email', value: 'ada@example.test' });
  await call('fill', { target: '#address', value: '10 Pine Street' });
  await call('click', { target: '#place-order' });
  assert.match(await call('snapshot'), /Order confirmed for Ada Example/);
  // The page posts the order after it shows the confirmation.
  for (let attempt = 0; !order.items && attempt < 500; attempt++) await delay(10);
  assert.deepEqual(order.items, ['Lantern', 'Camp mug']);
}

/** @param {Call} call */
async function store(call) {
  await call('open', { url: base + '/store' });
  assert.match(await call('snapshot'), /Lantern/);
  await checkout(call, ['#add-lantern', '#add-mug']);
}

/** @param {Call} call @param {'type' | 'fill'} entry */
async function commit(call, entry) {
  committed = '';
  await call('fill', { target: '#search', value: 'svc-0420' });
  await call('click', { target: '#edit-420' });
  await call(entry, { target: '#note', [entry === 'type' ? 'text' : 'value']: note });
  await call('click', { target: '#save' });
  await call('wait', { target: 'text=Committed: ' + note });
  assert.equal(committed, note);
}

const workloads = {
  dashboard,
  store,
  /** @param {Call} call */
  async 'enterprise-500'(call) {
    await call('open', { url: base + '/enterprise' });
    assert.match(await call('snapshot'), /svc-0420/);
    await commit(call, 'type');
  },
  /** @param {Call} call */
  async 'warm-loop'(call) {
    await dashboard(call);
    await store(call);
    await call('open', { url: base + '/enterprise' });
    await commit(call, 'fill');
  },
};

/** @typedef {{ name: string, cli: string, driver?: string, warm?: boolean }} Arm */
/** @type {Arm[]} */
const mcpArms = [
  { name: 'direct', cli, driver: 'direct' },
  { name: 'direct-warm', cli, driver: 'direct', warm: true },
  { name: 'playwright', cli, driver: 'playwright' },
  ...values.baseline ? [{ name: 'baseline', cli: resolve(values.baseline) }] : [],
];

/** @param {number} pid */
function sampler(pid) {
  const peak = { pssMiB: 0, rssMiB: 0 };
  let running = true;
  const done = (async () => {
    while (running) {
      const memory = await sampleMemory(pid);
      peak.pssMiB = Math.max(peak.pssMiB, memory.pssMiB);
      peak.rssMiB = Math.max(peak.rssMiB, memory.rssMiB);
      await delay(50);
    }
  })();
  return async () => {
    running = false;
    await done;
    return peak;
  };
}

/** @param {Arm} arm @param {(call: Call) => Promise<void>} workload */
async function mcpTrial(arm, workload) {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, BLOODWRIGHT_BROWSER_PATH: browser };
  delete env.BLOODWRIGHT_DRIVER;
  if (arm.driver) env.BLOODWRIGHT_DRIVER = arm.driver;
  const child = spawn(process.execPath, [arm.cli, 'mcp', '--engine', 'chromium', ...arm.warm ? ['--warm'] : []], {
    env, stdio: ['pipe', 'pipe', 'inherit'],
  });
  const exited = once(child, 'exit');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const stopSampling = sampler(/** @type {number} */ (child.pid));
  let id = 0;
  /** @param {string} method @param {unknown} params */
  async function rpc(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    const timeout = new AbortController();
    const line = await Promise.race([
      lines.next(),
      delay(30_000, undefined, { signal: timeout.signal }).then(() => { throw new Error('No reply to ' + method); }),
    ]).finally(() => timeout.abort());
    assert.ok(!line.done, 'MCP server exited');
    const reply = JSON.parse(line.value);
    assert.ok(!reply.error, reply.error?.message);
    return reply.result;
  }
  /** @type {Call} */
  const call = async (name, args = {}) => {
    const result = await rpc('tools/call', { name: 'browser_' + name, arguments: args });
    assert.ok(!result.isError, name + ': ' + result.content[0].text);
    return result.content[0].text;
  };
  try {
    await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'bench', version: '1' } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    // The warm arm's browser starts during this idle time, which is not timed.
    if (arm.warm) await delay(800);
    const started = performance.now();
    await workload(call);
    const ms = performance.now() - started;
    const memory = await stopSampling();
    await call('close');
    return { ms, ...memory };
  } finally {
    await stopSampling();
    child.stdin.end();
    const kill = setTimeout(() => child.kill('SIGKILL'), 5_000);
    await exited;
    clearTimeout(kill);
  }
}

const specDir = await mkdtemp(join(tmpdir(), 'bloodwright-rival-'));
for (let suite = 1; suite <= 8; suite++) {
  await writeFile(join(specDir, `suite-${suite}.spec.mjs`), `import { test, expect } from '@playwright/test';
for (let index = 1; index <= 5; index++) {
  test('workflow ${suite}-' + index, async ({ page }) => {
    await page.goto('${base}/app');
    for (const title of ['alpha', 'beta', 'gamma']) {
      await page.getByRole('textbox', { name: 'Task title' }).fill(title + '-' + index);
      await page.getByRole('button', { name: 'Add task' }).click();
    }
    await page.getByRole('checkbox', { name: 'Done beta-' + index }).check();
    await expect(page.locator('#summary')).toHaveText('3 tasks (1 done)');
    await page.getByPlaceholder('Filter tasks').fill('gamma');
    await expect(page.locator('#list li')).toHaveCount(1);
  });
}
`);
}
await symlink(join(packageDir, 'node_modules'), join(specDir, 'node_modules'), 'dir');
const config = join(specDir, 'playwright.config.mjs');
await writeFile(config, `export default { testDir: '.', fullyParallel: false, reporter: 'line',
  use: { headless: true, launchOptions: { executablePath: ${JSON.stringify(browser)} } } };\n`);

const runnerFlags = ['test', '--workers', '4', '--executable-path', browser, '.'];
const playwrightCli = join(packageDir, 'node_modules/@playwright/test/cli.js');
const runnerArms = [
  { name: 'bloodwright', args: [cli, ...runnerFlags], passed: /\b40 passed/ },
  { name: 'bloodwright --share-browser', args: [cli, ...runnerFlags, '--share-browser'], passed: /\b40 passed/ },
  { name: 'playwright test', args: [playwrightCli, 'test', '--workers=4', '--config', config], passed: /\b40 passed/ },
  ...values.baseline ? [{ name: 'baseline', args: [resolve(values.baseline), ...runnerFlags], passed: /\b40 passed/ }] : [],
];

/** @param {typeof runnerArms[number]} arm */
async function runnerTrial(arm) {
  const started = performance.now();
  const child = spawn(process.execPath, arm.args, { cwd: specDir, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const stopSampling = sampler(/** @type {number} */ (child.pid));
  const [code] = await once(child, 'close');
  const ms = performance.now() - started;
  const memory = await stopSampling();
  assert.equal(code, 0, output.slice(-2000));
  assert.match(output, arm.passed);
  return { ms, ...memory };
}

/** @typedef {{ ms: number, pssMiB: number, rssMiB: number }} Trial */
/** @param {Trial[]} trials @param {keyof Trial} key */
function median(trials, key) {
  const sorted = trials.map(trial => trial[key]).sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return Math.round(sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2);
}

/**
 * Runs every arm once per round, rotating which goes first.
 * @template {{ name: string }} A
 * @param {string} workload @param {A[]} arms @param {(arm: A) => Promise<Trial>} trial
 */
async function measure(workload, arms, trial) {
  const trials = new Map(arms.map(arm => [arm.name, /** @type {Trial[]} */ ([])]));
  for (let run = 0; run < runs; run++) {
    for (let offset = 0; offset < arms.length; offset++) {
      const arm = arms[(run + offset) % arms.length];
      trials.get(arm.name)?.push(await trial(arm));
    }
  }
  return [...trials].map(([arm, list]) => {
    const result = {
      workload, arm, medianMs: median(list, 'ms'), peakPssMiB: median(list, 'pssMiB'), peakRssMiB: median(list, 'rssMiB'),
      runsMs: list.map(item => Math.round(item.ms)),
    };
    console.log([workload, arm, result.medianMs + ' ms', 'PSS ' + result.peakPssMiB, 'RSS ' + result.peakRssMiB].join(' | '));
    return result;
  });
}

try {
  const run = promisify(execFile);
  const results = [];
  for (const [name, workload] of Object.entries(workloads)) {
    results.push(...await measure(name, mcpArms, arm => mcpTrial(arm, workload)));
  }
  results.push(...await measure('runner-40', runnerArms, runnerTrial));
  const report = {
    metadata: {
      date: new Date().toISOString(),
      browser: (await run(browser, ['--version'])).stdout.trim(),
      browserSha256: createHash('sha256').update(await readFile(browser)).digest('hex'),
      commit: (await run('git', ['rev-parse', 'HEAD'], { cwd: root })).stdout.trim(),
      modifiedFiles: Boolean((await run('git', ['status', '--porcelain', '--', 'packages'], { cwd: root })).stdout),
      node: process.version,
      playwright: JSON.parse(await readFile(join(packageDir, 'node_modules/playwright/package.json'), 'utf8')).version,
      os: process.platform + ' ' + release(),
      cpu: cpus()[0].model,
      cores: availableParallelism(),
      memoryGiB: Math.round(totalmem() / 2 ** 30),
      runs,
      method: 'MCP: wall time of the tool calls, fresh server per trial, peak PSS and summed RSS of the server and browser tree. '
        + 'direct-warm idles 800 ms untimed while its browser starts. Runner: wall time of the whole process, 4 workers. '
        + 'Arms alternate each round; values are medians; any failed assertion aborts the run.',
    },
    results,
  };
  if (values.json) await writeFile(values.json, JSON.stringify(report, null, 2) + '\n');
} finally {
  server.close();
  await rm(specDir, { recursive: true, force: true });
}
