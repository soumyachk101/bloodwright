// Compares one unchanged Playwright-API script under three imports:
//   stock  -> 'playwright'                (what users have today)
//   compat -> 'bloodwright-core/compat'   (today's documented one-line swap: Playwright + Bloodwright launch flags)
//   engine -> 'bloodwright-core/runner'   (Bloodwright's own direct-CDP engine, today only used by `bloodwright test`)
//   py-stock, py-compat -> script.py with 'playwright.sync_api' and 'bloodwright.sync_api' (needs --python with Playwright installed)
//   engine@<path>, compat@<path>, stock@<path> -> the same with that browser; `@default` leaves the choice to the library
//   shared -> the engine, with every process given its own context in one shared browser (broker prototype)
// A browser that uses the setuid sandbox hides its memory from other users: run as root with --user <uid> to start the scripts as that user.
// Linux only. Run: node benchmarks/default-swap/bench.mjs --browser <chrome or headless shell> [--rounds 7] [--parallel 1,4,8] [--iterations 1,50]
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { processChildren } from '../memory.mjs';
import { launchBrowser } from '../../packages/bloodwright/launcher.js';

const { values } = parseArgs({ options: {
  browser: { type: 'string' }, rounds: { type: 'string', default: '7' }, parallel: { type: 'string', default: '1,4,8' },
  iterations: { type: 'string', default: '1,50' }, arms: { type: 'string', default: 'stock,compat,engine' }, output: { type: 'string' }, user: { type: 'string' }, python: { type: 'string', default: 'python3' },
} });
if (!values.browser && values.arms.split(',').some(arm => !arm.includes('@'))) throw new Error('--browser is required');
const user = values.user === undefined ? {} : { uid: Number(values.user), gid: Number(values.user) };
const script = fileURLToPath(new URL('./script.mjs', import.meta.url));
const pkg = fileURLToPath(new URL('../../packages/bloodwright/', import.meta.url));
const fixture = `<!doctype html><meta charset=utf-8><title>Team Todos</title><link rel=icon href="data:,">
<h1>Team Todos</h1><form><label>New task <input id=task required></label><button id=add>Add task</button></form>
<ul aria-label="Tasks"><li>Review notes</li><li>Reply to team</li></ul><p id=summary>2 tasks</p>
<script>document.querySelector('form').addEventListener('submit', event => { event.preventDefault();
const list = document.querySelector('ul'); const item = document.createElement('li');
item.textContent = document.querySelector('#task').value.trim(); if (item.textContent) list.append(item);
document.querySelector('#task').value = ''; document.querySelector('#summary').textContent = list.children.length + ' tasks'; });</script>`;
const server = createServer((_, response) => response.setHeader('content-type', 'text/html').end(fixture)).listen(0, '127.0.0.1');
await once(server, 'listening');
const url = 'http://127.0.0.1:' + server.address().port + '/';

async function pss(pid) {
  try {
    const text = await readFile(`/proc/${pid}/smaps_rollup`, 'utf8');
    return Number(/^Pss:\s+(\d+) kB$/m.exec(text)?.[1] ?? 0) / 1024;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return 0;
    throw error;
  }
}
async function isBrowser(pid) {
  try { return /chrom|headless_shell|headless-shell|blood-browser/.test((await readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0')[0]); } catch { return false; }
}
async function sample(roots) {
  const children = await processChildren();
  const pids = [];
  const walk = pid => { pids.push(pid); for (const child of children.get(pid) ?? []) walk(child); };
  roots.forEach(walk);
  let total = 0, browser = 0;
  await Promise.all(pids.map(async pid => { const value = await pss(pid); total += value; if (await isBrowser(pid)) browser += value; }));
  return { total, browser, other: total - browser };
}

async function trial(name, n, iterations) {
  const [arm, chosen = values.browser] = name.split('@');
  const browser = chosen === 'default' ? undefined : chosen;
  const started = performance.now();
  // The shared browser starts inside the timed window and its memory is sampled with the agents.
  const shared = arm === 'shared' ? await launchBrowser({ executablePath: browser, engine: 'chromium' }) : undefined;
  const python = arm.startsWith('py-');
  const command = python ? [values.python, [script.replace(/mjs$/, 'py'), arm.slice(3), url, String(iterations)]] : [process.execPath, [script, arm, url, String(iterations)]];
  const children = Array.from({ length: n }, () => spawn(...command, {
    ...user, cwd: pkg, stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, PYTHONPATH: fileURLToPath(new URL('../../python', import.meta.url)), ...browser && { BLOODWRIGHT_BROWSER_PATH: browser, BENCH_EXECUTABLE: browser }, ...shared && { BENCH_CDP: shared.endpoint } },
  }));
  let running = n;
  const outputs = children.map(child => { let text = ''; child.stdout.on('data', chunk => { text += chunk; }); child.once('exit', () => { running--; }); return () => text; });
  const peak = { total: 0, browser: 0, other: 0 };
  while (running > 0) {
    const now = await sample([...children.map(child => child.pid), ...shared ? [shared.pid] : []]);
    if (now.total > peak.total) Object.assign(peak, now);
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  await shared?.close();
  const wallMs = performance.now() - started;
  const phases = outputs.map(read => JSON.parse(read()));
  for (const child of children) if (child.exitCode !== 0) throw new Error(arm + ' exited ' + child.exitCode);
  const mean = key => phases.reduce((sum, phase) => sum + phase[key], 0) / phases.length;
  return { wallMs, pssMiB: peak.total, browserPssMiB: peak.browser, otherPssMiB: peak.other,
    importMs: mean('importMs'), launchMs: mean('launchMs'), workMs: mean('workMs'), closeMs: mean('closeMs') };
}

const median = list => { const sorted = [...list].sort((a, b) => a - b); return sorted[Math.floor(sorted.length / 2)]; };
const arms = values.arms.split(',');
const rows = [];
for (const iterations of values.iterations.split(',').map(Number)) {
  for (const n of values.parallel.split(',').map(Number)) {
    if (iterations > 1 && n > 1) continue;
    const trials = Object.fromEntries(arms.map(arm => [arm, []]));
    for (let round = -1; round < Number(values.rounds); round++) {
      for (const arm of [...arms].sort(() => Math.random() - 0.5)) {
        const result = await trial(arm, n, iterations);
        if (round >= 0) trials[arm].push(result);
      }
    }
    for (const arm of arms) {
      const row = { iterations, n, arm };
      for (const key of Object.keys(trials[arm][0])) row[key] = Math.round(median(trials[arm].map(trial => trial[key])) * 10) / 10;
      rows.push(row);
      console.log(JSON.stringify(row));
    }
  }
}
server.close();
if (values.output) await writeFile(values.output, JSON.stringify({ browser: values.browser, node: process.version, rows }, null, 2) + '\n');
