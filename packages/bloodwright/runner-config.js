import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { availableParallelism } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { deserialize, serialize } from 'node:v8';
import { groupExitsWithin, operationTimeout, signalProcess, timeoutSignal } from './launcher.js';
import { devices } from './runner-devices.js';
import { configureLoader } from './runner-loader.js';
import { defined } from './runner-options.js';
import { reporterNames } from './runner-reporter.js';
import { normalizeRetries } from './runner-suite.js';

const names = ['ts', 'js', 'mts', 'mjs', 'cts', 'cjs'].map(ext => 'playwright.config.' + ext);
// The Playwright Test version whose behavior the runner follows, reported as `testInfo.config.version`.
const playwrightVersion = '1.66.1';
export const assertions = new AsyncLocalStorage();

export function defineConfig(...configs) {
  let result = {};
  for (const config of configs) {
    const merged = { ...result, ...config, use: { ...result.use, ...config.use }, expect: { ...result.expect, ...config.expect } };
    if (result.webServer && config.webServer) merged.webServer = [result.webServer, config.webServer].flat();
    if (result.projects && config.projects) {
      const projects = new Map(result.projects.map(project => [project.name, project]));
      for (const project of config.projects) {
        const base = projects.get(project.name);
        projects.set(project.name, { ...base, ...project, use: { ...base?.use, ...project.use } });
      }
      merged.projects = [...projects.values()];
    }
    result = merged;
  }
  return result;
}

export async function loadConfig(explicit, { tsconfig } = {}) {
  await configureLoader({ active: true, external: [], tsconfig });
  const entry = resolve(explicit ?? '.');
  const info = await stat(entry);
  let path = info.isDirectory() ? undefined : entry;
  if (!path) {
    for (const name of names) {
      const candidate = resolve(entry, name);
      try {
        if ((await stat(candidate)).isFile()) { path = candidate; break; }
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
  if (!path) {
    if (explicit !== undefined) throw new Error('No Playwright config found in ' + entry);
    return { config: {}, root: entry, configured: false };
  }
  const url = pathToFileURL(path);
  let config = await import(url.href);
  for (let depth = 0; depth < 2 && config && typeof config === 'object' && 'default' in config; depth++) config = config.default;
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new TypeError('Playwright config must export an object');
  if (config.tsconfig !== undefined && typeof config.tsconfig !== 'string') throw new Error(path + ': config.tsconfig must be a string');
  if (config.tsconfig !== undefined && !existsSync(resolve(path, '..', config.tsconfig))) throw new Error(path + ': config.tsconfig does not exist');
  return { config, root: dirname(path), path, configured: true };
}

/** Loads specs with the `tsconfig` and `build.external` of the config. */
export const applyLoaderSettings = ({ tsconfig, build }) => configureLoader({ active: true, tsconfig, external: build?.external ?? [] });

const first = (...values) => values.find(value => value !== undefined);

function packageFolder(folder) {
  for (let parent = folder; ; parent = dirname(parent)) {
    if (existsSync(join(parent, 'package.json'))) return parent;
    if (parent === dirname(parent)) return process.cwd();
  }
}

const defaultMatch = '**/*.@(spec|test).?(c|m)[jt]s?(x)';
const list = value => [value ?? []].flat();

function checkWebServers(servers, name) {
  for (const server of servers) {
    if (server.port !== undefined && server.url !== undefined) {
      throw new Error("Either 'port' or 'url' should be specified in " + name + '.');
    }
  }
}

/** The address of a single `webServer` that names only a port, which is the default `baseURL`. */
const serverAddress = server => server && !Array.isArray(server) && server.port && !server.url ? 'http://localhost:' + server.port : undefined;

/** Links each project to its `dependencies` and `teardown`. */
function linkProjects(projects) {
  const find = (name, missing, repeated) => {
    const found = projects.filter(({ project }) => project.name === name);
    if (found.length === 1) return found[0];
    throw new Error(found.length ? repeated + ' should have unique names, reading ' + name : missing);
  };
  for (const item of projects) {
    const { name, dependencies, teardown } = item.project;
    item.deps = dependencies.map(dep => find(dep, "Project '" + name + "' depends on unknown project '" + dep + "'", 'Project dependencies'));
    if (teardown) item.teardown = find(teardown, "Project '" + name + "' has unknown teardown project '" + teardown + "'", 'Project teardowns');
  }
  const teardowns = new Set(projects.map(({ teardown }) => teardown).filter(Boolean));
  for (const { deps, project } of teardowns) {
    if (deps.length) throw new Error('Teardown project ' + project.name + ' must not have dependencies');
  }
  for (const { deps, project } of projects) {
    const wrong = deps.find(dep => teardowns.has(dep));
    if (wrong) throw new Error('Project ' + project.name + ' must not depend on a teardown project ' + wrong.project.name);
  }
}

/**
 * Resolves a loaded config and the command line `overrides` to everything the runner needs. `config` and each
 * `project` are what Playwright exposes as `testInfo.config` and `testInfo.project`.
 */
export function resolveConfig({ config, root, path }, overrides = {}) {
  const updateSnapshots = first(overrides.updateSnapshots, config.updateSnapshots);
  if (updateSnapshots !== undefined && !(updateSnapshots === 'default' && overrides.updateSnapshots === 'default')
    && !['all', 'changed', 'missing', 'none'].includes(updateSnapshots)) {
    throw new Error('updateSnapshots must be one of all, changed, missing or none');
  }
  if (overrides.projects && config.projects) {
    throw new Error('Cannot use --browser option when configuration file defines projects. Specify browserName in the projects instead.');
  }
  const folder = (...folders) => {
    const own = folders.find(Boolean);
    return own && resolve(root, own);
  };
  const defaultOutput = join(packageFolder(root), 'test-results');
  const tags = list(config.tag);
  for (const tag of tags) if (tag[0] !== '@') throw new Error('Tag must start with "@" symbol, got "' + tag + '" instead.');
  const webServers = list(config.webServer);
  const defaultBaseURL = serverAddress(config.webServer);
  const used = new Set();
  const projects = (overrides.projects ?? config.projects ?? [{ ...config, webServer: undefined, workers: undefined }]).map((project, index) => {
    const testDir = folder(project.testDir, config.testDir) ?? root;
    const name = first(project.name, config.name, '');
    let id = name;
    for (let suffix = 1; used.has(id); suffix++) id = name + suffix;
    used.add(id);
    const retries = normalizeRetries(first(overrides.retries, project.retries, config.retries, 0));
    const servers = list(project.webServer);
    checkWebServers(servers, 'projects[' + name + '].webServer');
    const use = { ...defined(config.use), ...defined(project.use), ...defined(overrides.use) };
    const baseURL = serverAddress(project.webServer) ?? defaultBaseURL;
    if (baseURL !== undefined && !Object.hasOwn({ ...use.contextOptions, ...use }, 'baseURL')) use.baseURL = baseURL;
    return {
      id, index, retries, expect: first(project.expect, config.expect, {}), default: project.default ?? true,
      fullyParallel: first(overrides.fullyParallel, project.fullyParallel, config.fullyParallel),
      snapshotPathTemplate: first(project.snapshotPathTemplate, config.snapshotPathTemplate),
      respectGitIgnore: first(project.respectGitIgnore, config.respectGitIgnore, !project.testDir && !config.testDir),
      project: {
        grep: first(project.grep, config.grep, /.*/), grepInvert: first(project.grepInvert, config.grepInvert, null),
        outputDir: overrides.outputDir ?? folder(project.outputDir, config.outputDir) ?? defaultOutput,
        repeatEach: first(project.repeatEach, config.repeatEach, 1), retries: Math.max(0, ...retries.map(({ count }) => count)),
        metadata: first(project.metadata, config.metadata ??= {}), name, testDir,
        snapshotDir: folder(project.snapshotDir, config.snapshotDir) ?? testDir, testIgnore: first(project.testIgnore, config.testIgnore, []),
        testMatch: first(project.testMatch, config.testMatch, defaultMatch),
        timeout: operationTimeout(first(overrides.timeout, project.timeout, config.timeout)), use,
        dependencies: project.dependencies ?? [], teardown: project.teardown,
        ignoreSnapshots: first(overrides.ignoreSnapshots, project.ignoreSnapshots, config.ignoreSnapshots, false),
        webServer: servers, workers: project.workers ? workerCount(project.workers) : undefined,
      },
    };
  });
  const givenMetadata = { ...config.metadata };
  linkProjects(projects);
  const all = projects.map(({ project }) => project);
  return {
    givenMetadata, choosesWorkers: (overrides.workers ?? config.workers) === undefined, configDir: root, path, projects, webServers, tsconfig: overrides.tsconfig ?? folder(config.tsconfig), build: config.build,
    retryStrategy: first(config.retryStrategy, 'immediate'), captureGitInfo: config.captureGitInfo, shuffle: overrides.shuffle,
    globalSetups: list(config.globalSetup).map(id => resolveScript(id, root)), globalTeardowns: list(config.globalTeardown).map(id => resolveScript(id, root)),
    config: {
      argv: overrides.argv ?? [], configFile: path, rootDir: folder(config.testDir) ?? root,
      failOnFlakyTests: first(overrides.failOnFlakyTests, config.failOnFlakyTests, false),
      forbidOnly: first(overrides.forbidOnly, config.forbidOnly, false),
      fullyParallel: first(overrides.fullyParallel, config.fullyParallel, false),
      globalSetup: list(config.globalSetup).map(id => resolveScript(id, root))[0] ?? null,
      globalTeardown: list(config.globalTeardown).map(id => resolveScript(id, root))[0] ?? null,
      globalTimeout: first(overrides.globalTimeout, config.globalTimeout, 0),
      grep: first(config.grep, /.*/), grepInvert: first(config.grepInvert, null),
      maxFailures: first(overrides.maxFailures, config.maxFailures, 0),
      metadata: config.metadata ??= {}, preserveOutput: first(config.preserveOutput, 'always'),
      projects: all, filteredProjects: all, quiet: first(overrides.quiet, config.quiet, false),
      reporter: [...overrides.reporter ?? resolveReporters(config.reporter, root) ?? [[process.env.CI ? 'dot' : 'list']], ...overrides.additionalReporters ?? []],
      reportSlowTests: first(config.reportSlowTests, { max: 5, threshold: 300_000 }), shard: first(overrides.shard, config.shard, null),
      tags, updateSnapshots: updateSnapshots ?? 'default',
      updateSourceMethod: first(overrides.updateSourceMethod, config.updateSourceMethod, 'patch'), version: playwrightVersion,
      workers: workerCount(overrides.workers ?? config.workers ?? '50%'), webServer: Array.isArray(config.webServer) ? null : config.webServer ?? null,
    },
  };
}

/** Pairs of reporter and options, with the paths of custom reporters resolved from `root`. */
function resolveReporters(reporters, root) {
  if (!reporters) return;
  return [reporters].flat().map(item => [item].flat()).map(([id, options]) => [resolveReporter(id, root), options]);
}
export function resolveReporter(id, root) {
  return reporterNames.includes(id) ? id : resolveScript(id, root);
}

function resolveScript(id, root) {
  const local = resolve(root, id);
  return existsSync(local) ? local : createRequire(join(root, 'noop.js')).resolve(id);
}

/** Whether `value` holds only data that a worker process can receive. */
function isPlainData(value, seen = new Set()) {
  if (typeof value === 'function' || typeof value === 'symbol') return false;
  if (!value || typeof value !== 'object' || seen.has(value) || ArrayBuffer.isView(value) || value instanceof RegExp || value instanceof Date) return true;
  seen.add(value);
  if (!Array.isArray(value) && ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false;
  return Object.values(value).every(item => isPlainData(item, seen));
}

/** The config as tests see it. Only the config itself has the metadata that the run adds, not the projects that inherit it. */
export function workerConfig(resolved) {
  const { config, givenMetadata } = resolved;
  const projects = resolved.projects.map(item => item.project.metadata === config.metadata
    ? { ...item, project: { ...item.project, metadata: givenMetadata } } : item);
  return { ...resolved, projects, config: { ...config, projects: projects.map(({ project }) => project) } };
}

/** Packs a resolved config for a worker process. A config with functions is loaded again there, as Playwright does. */
export function encodeConfig(given, overrides) {
  const resolved = workerConfig(given);
  const packed = isPlainData(resolved) ? { resolved } : { path: resolved.path, overrides, metadata: resolved.config.metadata };
  return serialize(packed).toString('base64');
}
export async function decodeConfig(text) {
  const { resolved, path, overrides, metadata } = deserialize(Buffer.from(text, 'base64'));
  if (resolved) {
    await applyLoaderSettings(resolved);
    return resolved;
  }
  const again = resolveConfig(await loadConfig(path, overrides), overrides);
  await applyLoaderSettings(again);
  Object.assign(again.config, { metadata });
  return again;
}

export function workerCount(workers) {
  if (typeof workers === 'string' && /^\d+%$/.test(workers) && parseInt(workers) > 0) {
    return Math.max(1, Math.floor(availableParallelism() * parseInt(workers) / 100));
  }
  if (!Number.isSafeInteger(workers) || workers < 1) throw new Error('Workers must be a positive integer or percentage');
  return workers;
}

function available({ url, port }, signal) {
  if (url) return fetch(url, { signal, redirect: 'manual' }).then(async response => {
    await response.body?.cancel();
    return response.status >= 200 && response.status < 404;
  }, () => false);
  const connect = host => new Promise(resolve => {
    const socket = createConnection({ port, host, signal });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
  return Promise.all([connect('127.0.0.1'), connect('::1')]).then(results => results.some(Boolean));
}

export async function startWebServers(servers, root, shutdown) {
  const cleanups = [];
  async function close() { await Promise.all(cleanups.map(cleanup => cleanup())); }
  try {
    for (const options of [servers ?? []].flat()) {
      const { command, url, port, cwd = '.', env, timeout = 60_000, reuseExistingServer } = options;
      if (typeof command !== 'string' || !command || Boolean(url) === Boolean(port)) {
        throw new Error('webServer requires a command and exactly one of url or port');
      }
      if (url) {
        const { protocol } = new URL(url);
        if (protocol !== 'http:' && protocol !== 'https:') throw new Error('webServer.url must be HTTP(S)');
      }
      const deadline = AbortSignal.any([shutdown.signal, timeoutSignal(timeout)]);
      const probe = () => available(options, AbortSignal.any([deadline, timeoutSignal(500)]));
      if (await probe()) {
        if (!reuseExistingServer) throw new Error('webServer is already listening at ' + (url ?? port));
        continue;
      }
      shutdown.signal.throwIfAborted();
      const detached = process.platform !== 'win32';
      const child = spawn(command, {
        cwd: resolve(root, cwd), env: { ...process.env, ...env }, shell: true, detached,
        stdio: ['ignore', 'ignore', 'inherit'],
      });
      let error;
      const exited = new Promise(done => {
        child.once('error', cause => { error = cause; done(); });
        child.once('exit', (code, signal) => { error = new Error('webServer exited with ' + (signal ?? code)); done(); });
      });
      let closing;
      const cleanup = () => closing ??= (async () => {
        if (detached) {
          signalProcess(child, 'SIGTERM', true);
          await Promise.race([exited, delay(500, undefined, { ref: false })]);
          const killError = signalProcess(child, 'SIGKILL', true);
          if (killError && !await groupExitsWithin(child.pid, 500)) throw killError;
        } else if (child.pid && child.exitCode === null && child.signalCode === null) {
          await new Promise(resolve => {
            execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, error => {
              if (error) child.kill();
              resolve();
            });
          });
        }
        await exited;
      })();
      cleanups.push(cleanup);
      shutdown.cleanups.push(cleanup);
      while (!deadline.aborted) {
        if (error) throw error;
        if (await probe()) break;
        if (!deadline.aborted) await Promise.race([exited, delay(25)]);
      }
      shutdown.signal.throwIfAborted();
      if (deadline.aborted) throw new Error('Timed out waiting for webServer: ' + (url ?? port));
      if (error) throw error;
    }
    return close;
  } catch (error) {
    await close();
    throw error;
  }
}
