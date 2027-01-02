import { execFileSync, spawn } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { projectChecks, runProject } from './lib/project.mjs';
import { startServers } from './lib/server.mjs';
import { apiOf, classify, count, countsTable, readSupported, share } from './lib/report.mjs';

const usage = `Usage: node evals/playwright-api/run.mjs [options]

  --engine playwright|bloodwright|both  What to run the checks on (default: both)
  --ref <commit>      Check Bloodwright as it was at this commit, instead of the working tree
  --only <text>       Run only the checks whose id contains this text, and print each result
  --strict            Exit 1 if an API listed in supported.txt regressed or a check fails on Playwright
  --browser <path>    Browser executable (default: $BLOODWRIGHT_TEST_CHROME, then Chrome or Chromium on PATH)
  --json <path>       Write every API and check result
  --markdown <path>   Write the summary`;

/** @typedef {import('./lib/report.mjs').Result} Result */
/** @typedef {{ name: string, command: string[], browserArguments: string[], launchOptions: { args: string[], executablePath?: string } }} Engine */
/** Without `ids`, every check whose id contains `only` runs. @typedef {{ only?: string, ids?: string[] }} Filter */
/** @typedef {{ work: string, browser: string, env: NodeJS.ProcessEnv }} Setup */

const here = import.meta.dirname;
const repository = resolve(here, '../..');
const workspacePackage = join(repository, 'packages/bloodwright');
const playwrightPackage = join(workspacePackage, 'node_modules/@playwright/test');
const playwrightVersion = JSON.parse(readFileSync(join(playwrightPackage, 'package.json'), 'utf8')).version;
const concurrency = Math.min(4, availableParallelism());
const shards = 4;
const fileTimeout = 180_000;
const attempts = 3;
const workerExited = 'the test worker exited during this check';

/** @param {string | undefined} requested */
function findBrowser(requested) {
  const names = requested ? [requested] : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'];
  for (const name of names) {
    const candidates = name.includes('/')
      ? [resolve(name)]
      : (process.env.PATH ?? '').split(delimiter).map((dir) => join(dir, name));
    const found = candidates.find((candidate) => existsSync(candidate));
    if (found) return found;
  }
  throw new Error(`Browser not found: ${names.join(', ')}. Pass --browser <path>.`);
}

/** Checks out `ref` and installs its dependencies. @param {string} ref @param {string} dir */
function checkOut(ref, dir) {
  execFileSync('git', ['worktree', 'add', '--detach', dir, ref], {
    cwd: repository,
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const target = join(dir, 'packages/bloodwright');
  execFileSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: target,
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  return target;
}

/** @template T @param {T[]} items @param {(item: T) => Promise<void>} work */
async function inParallel(items, work) {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
    }),
  );
}

/** @param {string} path @returns {{ id: string, status: 'running' | 'pass' | 'fail', error?: string }[]} */
function readRecords(path) {
  return existsSync(path)
    ? readFileSync(path, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
}

/**
 * Runs the checks of one file in their own process. A crashed worker ends a run,
 * so this starts again without the finished checks until no new check runs.
 * @param {Engine} engine @param {Setup} setup @param {Filter & { file: string, shard: number }} job
 * @returns {Promise<Result[]>}
 */
async function runFile(engine, setup, { file, shard, only, ids }) {
  const records = join(mkdtempSync(join(setup.work, 'run-')), 'results.ndjson');
  /** @type {Map<string, Result>} */
  const results = new Map();
  for (let before = -1; results.size > before; ) {
    before = results.size;
    const plan = { only, ids, shard, shards, output: records, done: [...results.keys()] };
    const output = await runCommand(engine, setup, file, plan, records);
    if (!existsSync(records) && /error/i.test(output) && !/no tests/i.test(output))
      console.error(`${engine.name} ran no check in ${file}: ${output.slice(-500)}`);
    for (const { id, status, error } of readRecords(records)) {
      const running = status === 'running';
      results.set(id, running ? { id, status: 'fail', error: workerExited } : { id, status, error });
    }
  }
  if (ids?.length === 1) return [...results.values()];
  const crashed = [...results.values()].filter(({ error }) => error === workerExited).map(({ id }) => id);
  // An earlier check can crash the worker later, so each interrupted check gets a run of its own.
  for (const id of crashed)
    for (const result of await runFile(engine, setup, { file, shard, ids: [id] })) results.set(id, result);
  return [...results.values()];
}

/** @param {Engine} engine @param {Setup} setup @param {string} file @param {object} plan @param {string} records */
async function runCommand(engine, setup, file, plan, records) {
  const args = [
    ...engine.command,
    ...engine.browserArguments,
    '--config',
    `${engine.name}.config.mjs`,
    `checks/${file}`,
  ];
  const child = spawn(process.execPath, args, {
    cwd: setup.work,
    env: { ...setup.env, CONFORMANCE_PLAN: JSON.stringify(plan), CONFORMANCE_OUTPUT: join(dirname(records), 'output') },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => (output += data));
  const timer = setTimeout(() => process.kill(-Number(child.pid), 'SIGKILL'), fileTimeout);
  await new Promise((done) => child.on('close', done));
  clearTimeout(timer);
  return output;
}

/** @param {Engine} engine @param {Setup} setup @param {Filter} filter */
async function runChecks(engine, setup, { only, ids }) {
  /** @type {Result[]} */
  const results = [];
  const root = mkdtempSync(join(setup.work, 'projects-'));
  const files = readdirSync(join(here, 'checks')).filter((file) => file.endsWith('.spec.mjs'));
  /** @type {(Filter & { file: string, shard: number })[]} */
  const jobs = ids
    ? files.map((file) => ({ file, ids, shard: 0 }))
    : files.flatMap((file) => Array.from({ length: shards }, (_, shard) => ({ file, only, shard })));
  const servers = await startServers(/** @type {string} */ (setup.env.CONFORMANCE_CERTIFICATES));
  await inParallel(jobs, async (job) => void results.push(...(await runFile(engine, setup, job))));
  await inParallel(
    projectChecks.filter(({ id }) => (ids ? ids.includes(id) : !only || id.includes(only))),
    async (entry) => void results.push(await runProject(entry, { root, engine, servers, env: setup.env })),
  );
  return results;
}

/** @param {Map<string, Result>} results */
const failures = (results) => [...results.values()].filter(({ status }) => status === 'fail');

/**
 * Runs the checks, then repeats the failed ones that matter so that one slow run is not reported as a regression.
 * @param {Engine} engine @param {Setup} setup @param {(api: string) => boolean} mustPass @param {string} [only]
 */
async function runEngine(engine, setup, mustPass, only) {
  const results = new Map((await runChecks(engine, setup, { only })).map((result) => [result.id, result]));
  for (let attempt = 1; attempt < attempts; attempt++) {
    const ids = failures(results)
      .map(({ id }) => id)
      .filter((id) => mustPass(apiOf(id)));
    if (!ids.length) break;
    console.error(`${engine.name}: repeating ${ids.length} failed check${ids.length === 1 ? '' : 's'}`);
    for (const result of await runChecks(engine, setup, { ids })) results.set(result.id, result);
  }
  return results;
}

/** @param {string} browser @returns {Setup} */
function prepare(browser) {
  const work = mkdtempSync(join(tmpdir(), 'playwright-api-'));
  for (const name of ['checks', 'lib']) cpSync(join(here, name), join(work, name), { recursive: true });
  symlinkSync(join(workspacePackage, 'node_modules'), join(work, 'node_modules'));
  const certificates = join(work, 'certificates');
  mkdirSync(certificates);
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '2',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost',
      '-keyout',
      join(certificates, 'key.pem'),
      '-out',
      join(certificates, 'cert.pem'),
    ],
    { stdio: 'ignore' },
  );
  const env = {
    ...process.env,
    CONFORMANCE_BROWSER: browser,
    CONFORMANCE_PLAYWRIGHT: join(workspacePackage, 'node_modules/playwright-core'),
    CONFORMANCE_CERTIFICATES: certificates,
    NODE_NO_WARNINGS: '1',
  };
  return { work, browser, env };
}

/** @param {Setup} setup @param {string} target @returns {{ playwright: Engine, bloodwright: Engine }} */
function createEngines({ work, browser }, target) {
  const args = ['--enable-features=WebMCP'];
  const engines = {
    playwright: {
      name: 'playwright',
      command: [join(playwrightPackage, 'cli.js'), 'test'],
      browserArguments: [],
      launchOptions: { args, executablePath: browser },
    },
    bloodwright: {
      name: 'bloodwright',
      command: [join(target, 'cli.js'), 'test'],
      // Playwright starts Chromium without its sandbox by default, so both engines do here.
      browserArguments: ['--executable-path', browser, '--no-sandbox'],
      launchOptions: { args },
    },
  };
  for (const { name, launchOptions } of Object.values(engines)) {
    const config = { testDir: './checks', timeout: 15_000, workers: 1, retries: 0, use: { launchOptions } };
    // Each run clears its output folder when it starts, so runs at the same time cannot share one.
    const source = `export default { ...${JSON.stringify(config)}, outputDir: process.env.CONFORMANCE_OUTPUT };\n`;
    writeFileSync(join(work, `${name}.config.mjs`), source);
  }
  return engines;
}

/** @param {string} ref */
const commitOf = (ref) =>
  execFileSync('git', ['rev-parse', '--short=7', ref], { cwd: repository, encoding: 'utf8' }).trim();

/** @param {string} title @param {string[]} lines */
const section = (title, lines) => (lines.length ? `\n${title}\n${lines.map((line) => `- ${line}`).join('\n')}\n` : '');

async function main() {
  const { values } = parseArgs({
    options: {
      engine: { type: 'string', default: 'both' },
      ref: { type: 'string' },
      only: { type: 'string' },
      strict: { type: 'boolean', default: false },
      browser: { type: 'string' },
      json: { type: 'string' },
      markdown: { type: 'string' },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) return console.log(usage);
  const { engine, ref, only } = values;
  if (!['playwright', 'bloodwright', 'both'].includes(engine)) throw new Error(`Unknown engine: ${engine}\n\n${usage}`);

  await Promise.all(
    readdirSync(join(here, 'projects'))
      .sort()
      .map((file) => import(`./projects/${file}`)),
  );
  const setup = prepare(findBrowser(values.browser ?? process.env.BLOODWRIGHT_TEST_CHROME));
  const checkout = ref && join(setup.work, 'checkout');
  try {
    const engines = createEngines(setup, checkout ? checkOut(ref, checkout) : workspacePackage);
    const required = ref ? new Set() : readSupported();
    const stock = engine === 'bloodwright' ? undefined : await runEngine(engines.playwright, setup, () => true, only);
    const ours =
      engine === 'playwright'
        ? undefined
        : await runEngine(engines.bloodwright, setup, (api) => required.has(api), only);
    if (stock && ours) {
      for (const id of stock.keys()) if (!ours.has(id)) ours.set(id, { id, status: 'fail', error: 'did not run' });
    }

    let output = '';
    let failed = false;
    if (stock) {
      const broken = failures(stock);
      failed ||= broken.length > 0;
      output += `Playwright ${playwrightVersion}: ${stock.size - broken.length} of ${stock.size} checks pass\n`;
      output += section(
        'Checks that fail on Playwright, so they prove nothing:',
        broken.map(({ id, error }) => `${id}: ${error}`),
      );
    }
    if (ours && only) {
      output +=
        [...ours.values()]
          .map(({ id, status, error }) => `${status.toUpperCase()} ${id}${error ? `: ${error}` : ''}`)
          .sort()
          .join('\n') + '\n';
      failed ||= failures(ours).some(({ id }) => required.has(apiOf(id)));
    } else if (ours) {
      const apis = classify(ours.values());
      const counts = count(apis);
      const regressed = apis.filter(({ api, status }) => required.has(api) && status !== 'supported');
      const gained = ref
        ? []
        : apis.filter(({ api, status }) => status === 'supported' && !required.has(api)).map(({ api }) => api);
      failed ||= regressed.length > 0;
      output += `Bloodwright at ${commitOf(ref ?? 'HEAD')}${ref ? '' : ' (working tree)'}: ${counts.supported} of ${counts.total} APIs fully supported (${share(counts)})\n\n${countsTable(apis)}\n`;
      output += section(
        'Regressed APIs:',
        regressed.map(
          ({ api, failed: checks }) =>
            `${api}: ${checks.map(({ id, error }) => `${id} (${error})`).join('; ') || 'no check ran'}`,
        ),
      );
      output += section('Newly supported APIs:', gained);
      if (values.json)
        writeFileSync(values.json, `${JSON.stringify({ commit: commitOf(ref ?? 'HEAD'), counts, apis }, null, 2)}\n`);
    }
    console.log(output);
    if (values.markdown) writeFileSync(values.markdown, output);
    if (values.strict && failed) process.exitCode = 1;
  } finally {
    if (checkout)
      execFileSync('git', ['worktree', 'remove', '--force', checkout], { cwd: repository, stdio: 'ignore' });
    rmSync(setup.work, { recursive: true, force: true });
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 2;
}
process.exit();
