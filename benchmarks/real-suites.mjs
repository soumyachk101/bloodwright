import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, realpathSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { availableParallelism, release, totalmem } from 'node:os';
import { join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { processChildren, sampleMemory, underSubreaper } from './memory.mjs';

const usage = 'Usage: node benchmarks/real-suites.mjs --root <dir from real-suites-setup.sh> --browser <chrome>'
  + ' [--baseline <other bloodwright checkout>] [--runs 5] [--workers 2] [--shell <chrome-headless-shell>] [--memory] [--suite <id> ...] [--json <path>]';
const here = resolve(fileURLToPath(import.meta.url), '../..');

const suites = [
  { id: 'todomvc', title: 'Playwright TodoMVC', cwd: 'playwright/examples/todomvc', config: 'playwright.audit.config.mjs' },
  { id: 'mermaid-json-fold', title: 'Mermaid JSON-fold', cwd: 'mermaid', config: 'e2e/dom/playwright.audit.config.ts', spec: 'e2e/dom/json-fold.spec.ts' },
  { id: 'mermaid-dom', title: 'Mermaid full DOM', cwd: 'mermaid', config: 'e2e/dom/playwright.audit.config.ts' },
  { id: 'astro-alpine', title: 'Astro Alpine', cwd: 'astro/packages/integrations/alpinejs', config: 'playwright.audit.config.mjs' },
  { id: 'sveltekit-hash', title: 'SvelteKit hash routing', cwd: 'kit/packages/kit/test/apps/hash-based-routing', config: 'playwright.audit.config.js' },
  { id: 'sveltekit-node', title: 'SvelteKit adapter-node', cwd: 'kit/packages/adapter-node/test/apps/basic', config: 'playwright.audit.config.js' },
];

/** The ids of passed tests, as `[project] › file › title`, from either runner's output. @param {string} output */
export function passedTests(output) {
  const ids = [];
  // eslint-disable-next-line no-control-regex
  for (const line of output.replace(/\x1b\[[0-9;]*m/g, '').split('\n')) {
    const stock = /^\s+✓\s+\d+ (.+?) \([\d.]+(?:ms|s|m)\)$/.exec(line);
    const direct = /^PASS (.+) \(\d+ ms\)$/.exec(line);
    if (stock) ids.push(stock[1].replace(/:\d+:\d+(?= › )/, ''));
    else if (direct) ids.push(direct[1]);
  }
  return ids.map(id => id.replace(/^(\[[^\]]*\]) › /, '$1 ')).sort();
}

/** @param {number[]} values */
const median = values => {
  const sorted = [...values].sort((a, b) => a - b), middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

/** @template T @param {T[]} values @returns {T[]} */
function shuffled(values) {
  const result = [...values];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

/**
 * Peak PSS of everything a run starts, including processes that detached from it.
 * @param {number} root @param {() => boolean} done
 */
async function peakMemory(root, done) {
  const supervisor = Number(process.env.BENCH_SUBREAPER);
  let peak = 0;
  while (!done()) {
    const children = await processChildren();
    const orphans = (children.get(supervisor) ?? []).filter(pid => pid !== process.pid);
    children.set(root, [...children.get(root) ?? [], ...orphans]);
    peak = Math.max(peak, (await sampleMemory(root, children)).pssMiB);
    await delay(50);
  }
  return peak;
}

/** Detached leftovers would count towards the next run. */
async function killOrphans() {
  for (const pid of (await processChildren()).get(Number(process.env.BENCH_SUBREAPER)) ?? []) {
    if (pid !== process.pid) try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
}

/** @param {string[]} command @param {string} cwd @param {NodeJS.ProcessEnv} env @param {boolean} memory */
async function time(command, cwd, env, memory) {
  const started = performance.now();
  const child = spawn(command[0], command.slice(1), { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const stop = () => { try { process.kill(-(/** @type {number} */ (child.pid)), 'SIGKILL'); } catch { /* already gone */ } };
  const timer = setTimeout(stop, 240_000);
  let stdout = '', stderr = '';
  child.stdout.on('data', data => { stdout += data; });
  child.stderr.on('data', data => { stderr += data; });
  let closed = false;
  const exited = new Promise(done => child.once('close', code => { closed = true; done(code); }));
  const peakPssMiB = memory ? await peakMemory(/** @type {number} */ (child.pid), () => closed) : undefined;
  const exitCode = await exited;
  clearTimeout(timer);
  const wallMs = performance.now() - started;
  stop();
  await killOrphans();
  return { wallMs, peakPssMiB, exitCode, stdout, stderr };
}

/** @param {string} directory */
function serve(directory) {
  const types = { html: 'text/html', css: 'text/css', js: 'text/javascript' };
  const server = createServer((request, response) => {
    const path = normalize(new URL(request.url ?? '/', 'http://localhost').pathname);
    const file = join(directory, path.endsWith('/') ? path + 'index.html' : path);
    if (!existsSync(file)) { response.writeHead(404).end(); return; }
    response.setHeader('content-type', types[/** @type {keyof typeof types} */ (file.split('.').at(-1))] ?? 'application/octet-stream');
    createReadStream(file).pipe(response);
  });
  return new Promise((done, fail) => server.once('error', fail).listen(4173, '127.0.0.1', () => done(server)));
}

/** @param {string} checkout */
const commit = checkout => execFileSync('git', ['-C', checkout, 'describe', '--always', '--abbrev=40', '--dirty', '--exclude=*'], { encoding: 'utf8' }).trim();

/** @param {string} browser */
const describe = async browser => ({ version: execFileSync(browser, ['--version'], { encoding: 'utf8' }).trim(),
  sha256: createHash('sha256').update(await readFile(browser)).digest('hex') });

async function main() {
  const { values } = parseArgs({ options: {
    root: { type: 'string' }, browser: { type: 'string' }, baseline: { type: 'string' }, runs: { type: 'string', default: '5' },
    workers: { type: 'string', default: '2' }, suite: { type: 'string', multiple: true }, json: { type: 'string' },
    shell: { type: 'string' }, memory: { type: 'boolean', default: false },
  } });
  const runs = Number(values.runs);
  const selected = suites.filter(({ id }) => !values.suite || values.suite.includes(id));
  if (!values.root || !values.browser || !Number.isInteger(runs) || runs < 1 || !selected.length) { console.error(usage); process.exit(2); }
  const root = resolve(values.root), browser = realpathSync(values.browser);
  const checkouts = { ...(values.baseline && { before: resolve(values.baseline) }), after: here };
  const stockCli = join(here, 'packages/bloodwright/node_modules/playwright/cli.js');
  // Playwright runs headless Chromium on the shell by default, so only the shell arms compare against its default.
  const browsers = [{ suffix: '', path: browser }, ...(values.shell ? [{ suffix: '-shell', path: realpathSync(values.shell) }] : [])];
  const arms = browsers.flatMap(({ suffix, path }) => [
    { name: 'stock' + suffix, cli: stockCli, flags: /** @type {string[]} */ ([]), browser: path },
    ...Object.entries(checkouts).flatMap(([name, checkout]) => ['', '--share-browser'].map(flag => ({
      name: name + (flag && '-shared') + suffix, cli: join(checkout, 'packages/bloodwright/cli.js'),
      flags: ['--durations', '--executable-path', path, ...(flag ? [flag] : [])], browser: path,
    }))),
  ]);
  const stockFor = (/** @type {string} */ name) => name.endsWith('-shell') ? 'stock-shell' : 'stock';
  // A second run of the baseline. Its difference from the first is the noise that a real change has to exceed.
  const before = arms.find(({ name }) => name === 'before');
  if (before) arms.push({ ...before, name: 'before-again' });
  const comparisons = before ? [['before-again', 'before'], ['after', 'before'], ['after-shared', 'before-shared']] : [];
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, CHROME_PATH: browser, NODE_NO_WARNINGS: '1', FORCE_COLOR: '0',
    PATH: [resolve(process.execPath, '..'), join(root, 'pnpm/node_modules/.bin'), process.env.PATH].join(':') };
  delete env.CI;
  const mirror = await serve(join(root, 'todomvc-mirror'));
  const reports = [];
  try {
    for (const suite of selected) {
      const cwd = join(root, suite.cwd);
      /** @type {{ round: number, arm: string, wallMs?: number, peakPssMiB?: number }[]} */
      const trials = [];
      /** @type {{ round: number, arm: string, memory: boolean, exitCode: unknown, passed: number, output: string }[]} */
      const failures = [];
      /** @type {string[] | undefined} */
      let expected;
      /** @param {typeof arms[number]} arm @param {number} round @param {boolean} memory */
      const trial = async (arm, round, memory) => {
        for (let attempt = 0; ; attempt++) {
          const { wallMs, peakPssMiB, exitCode, stdout, stderr } = await time([process.execPath, arm.cli, 'test', '-c', suite.config,
            ...(suite.spec ? [suite.spec] : []), '--workers', values.workers, ...arm.flags], cwd, { ...env, CHROME_PATH: arm.browser }, memory);
          const passed = passedTests(stdout);
          expected ??= passed;
          console.error(suite.id, round || 'warmup', arm.name, memory ? Math.round(peakPssMiB ?? 0) + ' MiB' : Math.round(wallMs) + ' ms');
          if (exitCode === 0 && passed.length && passed.join('\n') === expected.join('\n')) {
            if (round) trials.push({ round, arm: arm.name, ...(memory ? { peakPssMiB: Math.round((peakPssMiB ?? 0) * 10) / 10 } : { wallMs: Math.round(wallMs * 10) / 10 }) });
            return;
          }
          // A failed run is reported and repeated, because dropping it silently would hide flakiness.
          const output = (stdout + '\n' + stderr).slice(-6000);
          failures.push({ round, arm: arm.name, memory, exitCode, passed: passed.length, output });
          console.error(`FAILED: exit ${exitCode}, ${passed.length}/${expected.length} expected tests passed`);
          if (attempt === 2) throw new Error(`${suite.id} ${arm.name} round ${round} failed three times\n${output}`);
        }
      };
      // One discarded run per arm warms file caches, and the stock one fixes the expected tests.
      for (let round = 0; round <= runs; round++) {
        // In a fixed order, each arm would always follow the same one and could inherit a bias from it.
        for (const arm of round ? shuffled(arms) : arms) await trial(arm, round, false);
        // Sampling memory costs CPU, so it never shares a run with the timing.
        if (round && values.memory) for (const arm of shuffled(arms)) await trial(arm, round, true);
      }
      const walls = (/** @type {string} */ name) => trials.flatMap(trial => trial.arm === name && trial.wallMs !== undefined ? [trial.wallMs] : []);
      const peaks = (/** @type {string} */ name) => trials.flatMap(trial => trial.arm === name && trial.peakPssMiB !== undefined ? [trial.peakPssMiB] : []);
      const summary = arms.map(({ name }) => ({ arm: name, medianMs: median(walls(name)), minMs: Math.min(...walls(name)),
        maxMs: Math.max(...walls(name)), speedupVsStock: median(walls(stockFor(name))) / median(walls(name)),
        ...(values.memory && { medianPssMiB: median(peaks(name)), minPssMiB: Math.min(...peaks(name)), maxPssMiB: Math.max(...peaks(name)),
          memoryVsStock: median(peaks(stockFor(name))) / median(peaks(name)) }) }));
      const changes = comparisons.map(([arm, baseline]) => {
        const baselines = new Map(trials.flatMap(({ arm, round, wallMs }) => arm === baseline && wallMs !== undefined ? [[round, wallMs]] : []));
        const ratios = trials.flatMap(trial => trial.arm === arm && trial.wallMs !== undefined ? [trial.wallMs / (baselines.get(trial.round) ?? NaN)] : []);
        return { arm, baseline, medianChange: median(ratios) - 1, slowerRounds: ratios.filter(ratio => ratio > 1).length };
      });
      reports.push({ id: suite.id, title: suite.title, commit: commit(cwd).replace('-dirty', ''), tests: expected, summary, changes, failures, trials });
    }
  } finally { mirror.close(); }
  const report = {
    host: { node: process.version, kernel: release(), cpus: availableParallelism(), ramMiB: Math.round(totalmem() / 2 ** 20) },
    browser: await describe(browser), ...(values.shell && { shell: await describe(realpathSync(values.shell)) }),
    playwright: execFileSync(process.execPath, [stockCli, '--version'], { encoding: 'utf8' }).trim(),
    bloodwright: Object.fromEntries(Object.entries(checkouts).map(([name, checkout]) => [name, commit(checkout)])),
    runs, workers: Number(values.workers), retries: 0, suites: reports,
  };
  if (values.json) await writeFile(values.json, JSON.stringify(report, null, 2) + '\n');
  console.log(['| Suite | ' + arms.map(({ name }) => name).join(' | ') + ' |', '| --- |' + ' ---: |'.repeat(arms.length),
    ...reports.map(({ title, tests, summary }) => `| ${title} (${tests?.length}) | ` + summary.map(({ medianMs, minMs, maxMs, speedupVsStock }) =>
      `${Math.round(medianMs)} ms (${Math.round(minMs)}–${Math.round(maxMs)}), ${speedupVsStock.toFixed(2)}×`).join(' | ') + ' |')].join('\n'));
  if (values.memory) {
    console.log(['', '| Peak PSS | ' + arms.map(({ name }) => name).join(' | ') + ' |', '| --- |' + ' ---: |'.repeat(arms.length),
      ...reports.map(({ title, summary }) => `| ${title} | ` + summary.map(({ medianPssMiB = NaN, minPssMiB = NaN, maxPssMiB = NaN, memoryVsStock = NaN }) =>
        `${Math.round(medianPssMiB)} MiB (${Math.round(minPssMiB)}–${Math.round(maxPssMiB)}), ${memoryVsStock.toFixed(2)}×`).join(' | ') + ' |')].join('\n'));
  }
  for (const { id, failures } of reports) for (const { arm, round, memory } of failures) console.log(`Failed run: ${id} ${arm} round ${round}${memory ? ' (memory)' : ''}`);
  if (comparisons.length) {
    console.log(['', '| Suite | ' + comparisons.map(pair => pair.join(' vs ')).join(' | ') + ' |', '| --- |' + ' ---: |'.repeat(comparisons.length),
      ...reports.map(({ title, changes }) => `| ${title} | ` + changes.map(({ medianChange, slowerRounds }) =>
        `${medianChange > 0 ? '+' : ''}${(medianChange * 100).toFixed(1)}%, slower in ${slowerRounds}/${runs}`).join(' | ') + ' |')].join('\n'));
  }
}

if (process.argv[1] && import.meta.url === new URL('file://' + realpathSync(process.argv[1])).href) await underSubreaper(main);
