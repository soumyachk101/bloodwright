// @ts-nocheck: the checks that use these helpers are untyped.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const header = `import { test, expect } from '@playwright/test'; import fs from 'node:fs'; const log = x => fs.appendFileSync(process.env.LOG, (typeof x === 'string' ? x : JSON.stringify(x)) + '\\n');\n`;
const projectTimeout = 45_000;

/** Every project check, in the order the files in projects/ define them. */
export const projectChecks = [];

/**
 * Defines one check that runs a small test project through the command line.
 * `spec` is the body of a.spec.ts, and `check` receives { code, out, stdout, dir, log }.
 * Options: `cfg` (config keys), `use`, `args` (extra CLI arguments), `pre` (extra files),
 * `raw` (string config values are source code), `git` (commit the project, then write the `changed` files),
 * `noBrowser` (let the runner find its own browser), and `useS` (the option that needs the fixture server's
 * address: 'proxy', 'clientCertificates', or true for baseURL).
 */
export function C(id, spec, check, options = {}) {
  assert(!projectChecks.some((entry) => entry.id === id), 'duplicate check ' + id);
  projectChecks.push({ id, spec, check, ...options });
}

/** Source of one test that can use `testInfo` and `log`. */
export const T = (body, title = 't') => `test('${title}', async ({}, testInfo) => { ${body} });\n`;
/** Source of a complete spec file, for `pre`. */
export const H = header;

/** The run logged every one of these strings. */
export const has =
  (...wanted) =>
  (run) => {
    for (const text of wanted) {
      assert(run.log.includes(text), `missing ${text}; log=${run.log.slice(0, 200)} out=${run.out.slice(-400)}`);
    }
  };
/** The run passed and logged every one of these strings. */
export const ok =
  (...wanted) =>
  (run) => {
    assert.equal(run.code, 0, run.out.slice(-500));
    has(...wanted)(run);
  };
/** The run failed and logged every one of these strings. */
export const bad =
  (...wanted) =>
  (run) => {
    assert.notEqual(run.code, 0);
    has(...wanted)(run);
  };
/** The run left a file whose path ends with `suffix`. */
export const art = (suffix) => (run) => {
  assert(
    fs.readdirSync(run.dir, { recursive: true }).some((file) => String(file).endsWith(suffix)),
    'no ' + suffix,
  );
};

/** Two tests, "one @x" and "two". */
export const two = T('log("one")', 'one @x') + T('log("two")', 'two');
/** The run passed and only test "one" ran. */
export const notwo = (run) => {
  ok('one')(run);
  assert(!run.log.includes('two'));
};

/** Two spec files with this body overlap unless they run one after the other. */
export const slowPair = (name) => T(`log('start'); await new Promise(r => setTimeout(r, 700)); log('end')`, name);
/** The run passed and no two tests overlapped. */
export const inOrder = (run) => {
  ok('start')(run);
  assert(!run.log.includes('start\nstart'), 'tests overlapped');
};
/** The run passed and left out the spec file that Git ignores. */
export const gitIgnored = (run) => {
  ok('k')(run);
  assert(!run.log.includes('ignored'), 'an ignored file ran');
};

/** "two" and "x @x", which logs its project. */
export const pn = `test('x @x', ({}, i) => log('p:' + i.project.name)); test('two', () => log('two'));`;

function writeProject(dir, entry, { S, MTLS, certificates, launchOptions }) {
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  const use = { ...entry.use };
  const options = { ...launchOptions, ...(entry.noBrowser && { executablePath: undefined }), ...use.launchOptions };
  if (Object.keys(options).length) use.launchOptions = options;
  if (entry.useS === true || entry.useS === 1) use.baseURL = S;
  if (entry.useS === 'proxy') use.proxy = { server: S };
  if (entry.useS === 'clientCertificates') {
    const certificate = { certPath: `${certificates}/cert.pem`, keyPath: `${certificates}/key.pem` };
    use.clientCertificates = [{ origin: MTLS, ...certificate }];
  }
  const config = Object.entries({ workers: 1, ...entry.cfg })
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}: ${entry.raw && typeof value === 'string' ? value : JSON.stringify(value)}`);
  write('package.json', '{}');
  write(
    'playwright.config.ts',
    `import { defineConfig } from '@playwright/test';\nexport default defineConfig({ ${[...config, `use: ${JSON.stringify(use)}`].join(', ')} });`,
  );
  if (entry.spec) write('a.spec.ts', header + entry.spec);
  for (const [file, text] of Object.entries(entry.pre ?? {})) write(file, text);
  if (entry.git) {
    const git = (...args) =>
      execFileSync('git', ['-c', 'user.name=probe', '-c', 'user.email=probe@localhost', ...args], {
        cwd: dir,
        stdio: 'ignore',
      });
    git('init');
    git('add', '.');
    git('commit', '-m', 'probe', '--no-gpg-sign');
    for (const [file, text] of Object.entries(entry.changed ?? {})) write(file, text);
  }
}

/**
 * Runs one project check. `engine` is { command, browserArguments, launchOptions }.
 * @returns {Promise<{ id: string, status: 'pass' | 'fail', error?: string }>}
 */
export async function runProject(entry, { root, engine, servers, env }) {
  const dir = path.join(root, entry.id.replace(/[^\w.-]+/g, '_'));
  const log = path.join(dir, 'log');
  writeProject(dir, entry, {
    ...servers,
    certificates: env.CONFORMANCE_CERTIFICATES,
    launchOptions: engine.launchOptions,
  });
  const child = spawn(
    process.execPath,
    [...engine.command, ...(entry.noBrowser ? [] : engine.browserArguments), ...(entry.args ?? [])],
    {
      cwd: dir,
      env: { ...env, ...servers, LOG: log, CI: '1', PLAYWRIGHT_HTML_OPEN: 'never', FORCE_COLOR: '0' },
      detached: true,
    },
  );
  let stdout = '';
  let out = '';
  child.stdout.on('data', (data) => {
    stdout += data;
    out += data;
  });
  child.stderr.on('data', (data) => (out += data));
  let hung = false;
  const timer = setTimeout(() => {
    hung = true;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {}
  }, projectTimeout);
  const code = await new Promise((resolve) => child.on('close', resolve));
  clearTimeout(timer);
  try {
    assert(!hung, `project did not finish in ${projectTimeout / 1000} s`);
    entry.check({ code, out, stdout, dir, log: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '' });
    return { id: entry.id, status: 'pass' };
  } catch (error) {
    return { id: entry.id, status: 'fail', error: String(error.message).slice(0, 600) };
  }
}
