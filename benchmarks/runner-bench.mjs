// Test runner benchmark: bloodwright test vs bloodwright-core/test adapter vs stock @playwright/test.
// Workloads: 6 specs / 1 worker, 6 specs / 2 workers, 80 specs / 4 workers on one pinned Chrome binary.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { availableParallelism, cpus, release, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import manifest from '../packages/bloodwright/package.json' with { type: 'json' };
import { sampleMemory } from './memory.mjs';

const { values } = parseArgs({ options: {
  browser: { type: 'string', default: process.env.BLOODWRIGHT_BENCH_CHROME ?? '/opt/.devin/chrome/chrome/linux-156.0.8078.47/chrome-linux64/chrome' },
  runs: { type: 'string', default: '5' },
  json: { type: 'string' },
  smoke: { type: 'boolean', default: false },
} });

const runs = values.smoke ? 1 : Number(values.runs);
if (!Number.isSafeInteger(runs) || runs < 1) throw new Error('--runs must be a positive integer');

const browser = await realpath(values.browser);
const root = fileURLToPath(new URL('..', import.meta.url));
const packageDir = join(root, 'packages/bloodwright');
const cli = join(packageDir, 'cli.js');
const playwrightCli = join(packageDir, 'node_modules/@playwright/test/cli.js');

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

const server = createServer((req, res) => {
  res.writeHead(req.url === '/app' ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' })
    .end(req.url === '/app' ? taskboard : '');
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
assert.ok(address && typeof address === 'object');
const base = 'http://127.0.0.1:' + address.port;

/** @param {number} rootPid */
function sampler(rootPid) {
  let active = true;
  let pssMiB = 0;
  let rssMiB = 0;
  const loop = (async () => {
    while (active) {
      const sample = await sampleMemory(rootPid);
      if (sample.pssMiB > pssMiB) pssMiB = sample.pssMiB;
      if (sample.rssMiB > rssMiB) rssMiB = sample.rssMiB;
      await delay(50);
    }
  })();
  return async () => {
    active = false;
    await loop;
    return { pssMiB: Math.round(pssMiB), rssMiB: Math.round(rssMiB) };
  };
}

/** @param {string} importFrom @param {number} suite @param {number} testsPerFile */
function specSource(importFrom, suite, testsPerFile) {
  return `import { test, expect } from '${importFrom}';
for (let index = 1; index <= ${testsPerFile}; index++) {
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
`;
}

/** @param {string} dir @param {string} importFrom @param {number} files @param {number} testsPerFile @param {boolean} useAdapter */
async function setupSuiteDir(dir, importFrom, files, testsPerFile, useAdapter) {
  await mkdir(dir, { recursive: true });
  for (let suite = 1; suite <= files; suite++) {
    await writeFile(join(dir, `suite-${suite}.spec.mjs`), specSource(importFrom, suite, testsPerFile));
  }
  await symlink(join(packageDir, 'node_modules'), join(dir, 'node_modules'), 'dir');
  const config = join(dir, 'playwright.config.mjs');
  const useBlock = useAdapter
    ? `{ headless: true, bloodwright: { engine: 'chromium', executablePath: ${JSON.stringify(browser)}, chromiumSandbox: true } }`
    : `{ headless: true, launchOptions: { executablePath: ${JSON.stringify(browser)}, chromiumSandbox: true } }`;
  await writeFile(config, `export default { testDir: '.', fullyParallel: false, reporter: 'line', use: ${useBlock} };\n`);
  return config;
}

/** @param {number[]} values */
function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** @typedef {{ ms: number, pssMiB: number, rssMiB: number }} Trial */
/** @param {string} cwd @param {string[]} args @param {RegExp} expectedRegex @returns {Promise<Trial>} */
async function runTrial(cwd, args, expectedRegex) {
  const started = performance.now();
  const child = spawn(process.execPath, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000 });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const stopSampling = sampler(/** @type {number} */ (child.pid));
  const [code] = await once(child, 'close');
  const ms = performance.now() - started;
  const memory = await stopSampling();
  assert.equal(code, 0, output.slice(-2000));
  assert.match(output, expectedRegex);
  return { ms: Math.round(ms), ...memory };
}

const workloads = values.smoke
  ? [{ name: '6 specs, 1 worker', files: 2, testsPerFile: 3, workers: 1 }]
  : [
      { name: '6 specs, 1 worker', files: 2, testsPerFile: 3, workers: 1 },
      { name: '6 specs, 2 workers', files: 2, testsPerFile: 3, workers: 2 },
      { name: '80 specs, 4 workers', files: 16, testsPerFile: 5, workers: 4 },
    ];

const workRoot = await mkdtemp(join(tmpdir(), 'bloodwright-runner-bench-'));
const adapterModule = join(packageDir, 'test.js');

try {
  const run = promisify(execFile);
  const results = [];
  for (const w of workloads) {
    const totalSpecs = w.files * w.testsPerFile;
    const pwDir = join(workRoot, `pw-${totalSpecs}-${w.workers}`);
    const adapterDir = join(workRoot, `adapter-${totalSpecs}-${w.workers}`);
    const pwConfig = await setupSuiteDir(pwDir, '@playwright/test', w.files, w.testsPerFile, false);
    const adapterConfig = await setupSuiteDir(adapterDir, adapterModule, w.files, w.testsPerFile, true);
    const bwPassed = new RegExp(`\\b${totalSpecs} passed`);
    const pwPassed = new RegExp(`\\b${totalSpecs} passed`);
    const arms = [
      { name: 'bloodwright test', cwd: pwDir, args: [cli, 'test', '--workers', String(w.workers), '--executable-path', browser, '.'], passed: bwPassed },
      ...(w.workers > 1 ? [{ name: 'bloodwright test --share-browser', cwd: pwDir, args: [cli, 'test', '--workers', String(w.workers), '--executable-path', browser, '--share-browser', '.'], passed: bwPassed }] : []),
      { name: 'Bloodwright adapter', cwd: adapterDir, args: [playwrightCli, 'test', `--workers=${w.workers}`, '--config', adapterConfig], passed: pwPassed },
      { name: 'Stock Playwright', cwd: pwDir, args: [playwrightCli, 'test', `--workers=${w.workers}`, '--config', pwConfig], passed: pwPassed },
    ];
    /** @type {Map<string, Trial[]>} */
    const trials = new Map(arms.map(a => [a.name, []]));
    for (let r = 0; r < runs; r++) {
      for (let i = 0; i < arms.length; i++) {
        const arm = arms[(r + i) % arms.length];
        const t = await runTrial(arm.cwd, arm.args, arm.passed);
        trials.get(arm.name)?.push(t);
      }
    }
    for (const arm of arms) {
      const list = trials.get(arm.name) ?? [];
      const row = {
        workload: w.name,
        arm: arm.name,
        medianMs: Math.round(median(list.map(x => x.ms))),
        peakPssMiB: Math.round(median(list.map(x => x.pssMiB))),
        peakRssMiB: Math.round(median(list.map(x => x.rssMiB))),
        runsMs: list.map(x => x.ms),
        runsPssMiB: list.map(x => x.pssMiB),
      };
      results.push(row);
      console.log(`${row.workload.padEnd(20)} | ${row.arm.padEnd(32)} | ${String(row.medianMs).padStart(6)} ms | PSS ${String(row.peakPssMiB).padStart(4)} MiB | RSS ${String(row.peakRssMiB).padStart(4)} MiB`);
    }
  }
  const report = {
    metadata: {
      date: new Date().toISOString(),
      bloodwright: manifest.version,
      commit: (await run('git', ['rev-parse', 'HEAD'], { cwd: root })).stdout.trim(),
      browser: (await run(browser, ['--version'])).stdout.trim(),
      browserSha256: createHash('sha256').update(await readFile(browser)).digest('hex'),
      node: process.version,
      playwright: JSON.parse(await readFile(join(packageDir, 'node_modules/playwright/package.json'), 'utf8')).version,
      os: process.platform + ' ' + release(),
      cpu: cpus()[0].model,
      cores: availableParallelism(),
      memoryGiB: Math.round(totalmem() / 2 ** 30),
      runs,
      sandbox: true,
    },
    results,
  };
  if (values.json) await writeFile(values.json, JSON.stringify(report, null, 2) + '\n');
} finally {
  server.close();
  await rm(workRoot, { recursive: true, force: true });
}
