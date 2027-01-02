import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { availableParallelism, cpus, release, tmpdir, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { startFixtures, tasks } from './agent-task-cost-fixtures.mjs';
import { processChildren, sampleMemory } from './memory.mjs';

/** @typedef {typeof tasks[number]} Task */
/** @typedef {{ capabilities?: { tools?: object }, isError?: boolean, content?: { type: string, text: string }[] }} McpResult */
/** @typedef {{ id?: number, error?: unknown, result?: McpResult }} RpcResponse */
/** @typedef {{ role: string, name: string, ref?: string }} Item */
/** @typedef {Awaited<ReturnType<typeof trial>> & { run: number }} Trial */

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = join(root, 'packages/bloodwright/cli.js');
/** @type {{ parse: (text: string) => unknown }} */
const { parse: parseYaml } = createRequire(cli)('yaml');
const exec = promisify(execFile);
const arms = ['bloodwright-mcp', 'bloodwright-cli', 'playwright-mcp'];
const timeout = 30_000;
const interval = 20;
const mib = 1024 ** 2;
const rates = { tokenUsdPerMillion: 2.50, computeUsdPerGiBHour: 0.05 };
const modelRates = { modelInputUsdPerMillion: 0.30, modelOutputUsdPerMillion: 2.50, computeUsdPerGiBHour: 0.05 };
const { values } = parseArgs({
  options: {
    chrome: { type: 'string', default: 'google-chrome' },
    deps: { type: 'string', default: '/tmp/bw-bench-deps' },
    runs: { type: 'string', default: '5' },
    smoke: { type: 'boolean' },
    output: { type: 'string' },
    driver: { type: 'string', default: 'scripted' },
    model: { type: 'string', default: 'gemini-3.5-flash-lite' },
    'max-turns': { type: 'string', default: '15' },
  },
});

/** @typedef {{ apiKey: string, model: string, maxTurns: number }} ModelOptions */
/** @typedef {{ modelInputTokens: number, modelOutputTokens: number, modelTotalTokens: number, turns: number, truncatedToolResponses: number }} ModelUsage */
/** @typedef {{ name: string, args?: Record<string, unknown>, id?: string }} FunctionCall */
/** @typedef {{ role: string, parts: { functionCall?: FunctionCall, text?: string, functionResponse?: object }[] }} GeminiContent */
/** @typedef {{ candidates?: { content?: GeminiContent }[], usageMetadata?: { promptTokenCount?: number, candidatesTokenCount?: number, thoughtsTokenCount?: number, totalTokenCount?: number } }} GeminiResult */

const subreaper = `
import ctypes, os, subprocess, sys
libc = ctypes.CDLL(None, use_errno=True)
if libc.prctl(36, 1, 0, 0, 0):
    raise OSError(ctypes.get_errno(), "PR_SET_CHILD_SUBREAPER")
worker = subprocess.Popen(sys.argv[1:], env={**os.environ, "BW_TASK_SUBREAPER": str(os.getpid())})
while True:
    pid, status = os.waitpid(-1, 0)
    if pid == worker.pid:
        sys.exit(os.waitstatus_to_exitcode(status))
`;

/** @param {string[]} args @param {NodeJS.ProcessEnv} env @param {string} dir @param {string[]} output */
function mcpClient(args, env, dir, output) {
  const child = spawn(process.execPath, args, { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let id = 0;
  let stderr = '';
  /** @type {Error | undefined} */
  let failure;
  /** @type {(PromiseWithResolvers<McpResult> & { id: number }) | undefined} */
  let pending;
  const exited = new Promise(resolve => child.once('close', resolve));
  /** @param {Error} error */
  function fail(error) {
    failure ??= error;
    pending?.reject(failure);
  }
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.once('exit', (code, signal) => fail(new Error(`MCP exited (${code ?? signal}): ${stderr}`)));
  child.stderr.setEncoding('utf8').on('data', data => { stderr = (stderr + data).slice(-8192); });
  createInterface({ input: child.stdout }).on('line', line => {
    try {
      /** @type {RpcResponse} */
      const message = JSON.parse(line);
      if (!pending || message.id !== pending.id) return;
      if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
      else {
        assert(message.result, 'Missing MCP result');
        pending.resolve(message.result);
      }
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  });

  /** @param {{ id?: number, method: string, params?: object }} message */
  function send(message) {
    if (failure) throw failure;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  /** @param {string} method @param {object} params @param {number} [limit] */
  async function request(method, params, limit = timeout) {
    assert(!pending, 'MCP calls must be sequential');
    pending = { ...Promise.withResolvers(), id: ++id };
    const { promise, reject } = pending;
    const timer = setTimeout(() => reject(new Error(`MCP timeout: ${method}: ${stderr}`)), limit);
    try {
      send({ id, method, params });
      return await promise;
    } finally {
      clearTimeout(timer);
      pending = undefined;
    }
  }

  return {
    async start() {
      const result = await request('initialize', {
        protocolVersion: '2024-11-05', capabilities: {},
        clientInfo: { name: 'agent-task-cost-benchmark', version: '1.0.0' },
      });
      assert(result.capabilities?.tools, 'Server does not advertise MCP tools');
      send({ method: 'notifications/initialized' });
    },
    /** @param {string} name @param {object} args @param {boolean} [record] */
    async call(name, args, record = true) {
      const result = await request('tools/call', { name: 'browser_' + name, arguments: args });
      const texts = result.content?.filter(block => block.type === 'text').map(block => block.text) ?? [];
      if (record) output.push(...texts);
      assert(!result.isError, `${name}: ${texts.join('\n')}`);
      return texts.join('\n');
    },
    async close() {
      try {
        if (!failure) await request('tools/call', { name: 'browser_close', arguments: {} }, 2_000);
      } finally {
        child.stdin.end();
        if (!await Promise.race([exited.then(() => true), delay(2_000, false, { ref: false })])) {
          child.kill('SIGKILL');
          await exited;
        }
      }
    },
  };
}

/** @param {string} arm @param {string} chrome @param {string} deps @param {string} dir @param {string[]} output */
function browserTool(arm, chrome, deps, dir, output) {
  const env = { ...process.env };
  delete env.GEMINI_API_KEY;
  for (const key of Object.keys(env)) {
    if (/^(BLOODWRIGHT_|PLAYWRIGHT_MCP_)|^(https?|all|no)_proxy$/i.test(key)) delete env[key];
  }
  Object.assign(env, {
    HOME: dir, TMPDIR: dir, XDG_CONFIG_HOME: join(dir, 'config'),
    XDG_CACHE_HOME: join(dir, 'cache'), XDG_DATA_HOME: join(dir, 'data'), NO_COLOR: '1',
    BLOODWRIGHT_BROWSER_PATH: chrome,
  });

  if (arm === 'bloodwright-cli') {
    /** @param {string[]} args @param {number} [limit] @param {boolean} [record] */
    async function command(args, limit = timeout, record = true) {
      try {
        const { stdout, stderr } = await exec(process.execPath, [cli, '--daemon-dir', join(dir, 'daemon'), ...args], {
          cwd: dir, env, timeout: limit, maxBuffer: 4 * mib, encoding: 'utf8',
        });
        if (record) output.push(stdout, stderr);
        return stdout;
      } catch (error) {
        if (record && error instanceof Error) {
          if ('stdout' in error && typeof error.stdout === 'string') output.push(error.stdout);
          if ('stderr' in error && typeof error.stderr === 'string') output.push(error.stderr);
        }
        throw error;
      }
    }
    return {
      start() {},
      /** @param {string} url */
      open: url => command(['open', url, '--engine', 'chromium']),
      /** @param {boolean} diff */
      snapshot: diff => command(diff ? ['snapshot', '--diff'] : ['snapshot']),
      async currentUrl() {
        const result = await command(['tabs'], timeout, false);
        return (result.match(/^\* \d+ (.+)$/m)?.[1] ?? '').trim();
      },
      /** @param {string} ref */
      click: ref => command(['click', '@' + ref]),
      /** @param {string} ref @param {string} value */
      fill: (ref, value) => command(['fill', '@' + ref, value]),
      close: () => command(['daemon', 'stop'], 2_000, false),
    };
  }

  const bw = arm === 'bloodwright-mcp';
  const client = mcpClient(bw ? [cli, 'mcp', '--engine', 'chromium'] : [
    join(deps, '@playwright/mcp/cli.js'), '--headless', '--isolated', '--executable-path', chrome,
  ], env, dir, output);
  return {
    start: client.start,
    /** @param {string} url */
    open: url => client.call(bw ? 'open' : 'navigate', { url }),
    /** @param {boolean} diff */
    snapshot: diff => client.call('snapshot', bw ? { diff } : {}),
    async currentUrl() {
      const result = await client.call('tabs', {}, false);
      /** @type {{ tabs: { url: string, active: boolean }[] }} */
      const parsed = JSON.parse(result);
      return parsed.tabs.find(tab => tab.active)?.url ?? '';
    },
    /** @param {string} ref */
    click: ref => client.call('click', { target: bw ? '@' + ref : ref }),
    /** @param {string} ref @param {string} value */
    fill: (ref, value) => bw ? client.call('fill', { target: '@' + ref, value })
      : client.call('type', { target: ref, text: value }),
    close: client.close,
  };
}

/** @param {string} line @returns {Item[]} */
function snapshotItem(line) {
  const match = /^([\w-]+)(?: ("(?:[^"\\]|\\.)*"))?/.exec(line);
  if (!match) return [];
  return [{
    role: match[1].toLowerCase(), name: match[2] ? JSON.parse(match[2]) : '',
    ref: /\[ref=((?:f\d+)?e\d+)\]/.exec(line.slice(match[0].length))?.[1],
  }];
}

/** @param {string} text @param {Set<string>} previous */
function bloodwrightSnapshot(text, previous) {
  const lines = text.trimEnd().split('\n');
  if (/^- RootWebArea\b/.test(text)) return new Set(lines);
  for (const line of lines) if (line.startsWith('- ')) previous.delete(line.slice(2));
  for (const line of lines) if (line.startsWith('+ ')) previous.add(line.slice(2));
  return previous;
}

/** @param {string} response */
const playwrightSnapshot = response => /^### Snapshot(?: r\d+)?\r?\n```yaml\r?\n([\s\S]*?)\r?\n```/m.exec(response)?.[1];

/** @param {unknown} node @returns {Item[]} */
function playwrightItems(node) {
  if (typeof node === 'string') return snapshotItem(node);
  if (Array.isArray(node)) return node.flatMap(playwrightItems);
  if (node && typeof node === 'object') return Object.entries(node).flatMap(([key, children]) =>
    [...snapshotItem(key), ...(Array.isArray(children) ? playwrightItems(children) : [])]);
  return [];
}

/**
 * @param {string} arm @param {Task} task @param {string} url
 * @param {ReturnType<typeof browserTool>} tool
 */
async function drive(arm, task, url, tool) {
  const bw = arm !== 'playwright-mcp';
  let tree = new Set(/** @type {string[]} */ ([]));
  /** @type {Item[]} */
  let items = [];
  /** @param {string} actionResponse @param {boolean} full */
  async function observe(actionResponse, full) {
    if (bw) {
      if (full) tree.clear();
      const snapshot = await tool.snapshot(!full);
      if (full) assert.match(snapshot, /^- RootWebArea\b/, 'Expected full Bloodwright snapshot');
      tree = bloodwrightSnapshot(snapshot, tree);
      items = [...tree].flatMap(line => snapshotItem(line.trimStart().replace(/^- /, '')));
    } else {
      const snapshot = playwrightSnapshot(actionResponse) ?? playwrightSnapshot(await tool.snapshot(false));
      assert(snapshot, 'Missing Playwright snapshot');
      items = playwrightItems(parseYaml(snapshot));
    }
  }

  await tool.start();
  await observe(await tool.open(url), true);
  let code;
  for (const step of task.steps) {
    try {
      const matches = items.filter(item =>
        item.role === step.role && (step.action === 'read' ? item.name.startsWith(step.name) : item.name === step.name));
      assert.equal(matches.length, 1, 'Expected a unique snapshot match');
      const { name, ref } = matches[0];
      if (step.action === 'read') {
        code = name.slice(step.name.length);
        assert.match(code, /^[A-Z0-9]{4}$/, 'Missing verification code in snapshot');
      } else {
        assert(ref, 'Snapshot element has no ref');
        const value = step.value ?? code;
        if (step.action === 'fill') assert(value !== undefined, 'Missing fill value');
        const response = step.action === 'click' ? await tool.click(ref) : await tool.fill(ref, /** @type {string} */ (value));
        await observe(response, step.navigates ?? false);
      }
    } catch (error) {
      throw new Error(`${step.action} ${step.role} "${step.name}": ${errorMessage(error)}`, { cause: error });
    }
  }
}

const modelTools = [{
  functionDeclarations: [
    { name: 'snapshot', description: 'Read the accessibility snapshot, including refs. Updates may be diffs.' },
    {
      name: 'click', description: 'Click an element using a snapshot ref.',
      parameters: { type: 'OBJECT', properties: { ref: { type: 'STRING' } }, required: ['ref'] },
    },
    {
      name: 'fill', description: 'Replace the value of an input using a snapshot ref.',
      parameters: { type: 'OBJECT', properties: { ref: { type: 'STRING' }, value: { type: 'STRING' } },
        required: ['ref', 'value'] },
    },
    {
      name: 'done', description: 'Report that the goal is complete.',
      parameters: { type: 'OBJECT', properties: { summary: { type: 'STRING' } }, required: ['summary'] },
    },
  ],
}];
const modelInstruction = 'Complete the user goal using the browser tools. Take a snapshot before the first action and '
  + 'when you need new refs. Always use refs from the latest snapshot; if the latest update is a diff, '
  + 'retain unchanged refs from the previous view and apply additions and removals. '
  + 'Call done once the task is complete.';
const responseLimit = 64 * 1024;

/**
 * @param {ModelOptions} config @param {GeminiContent[]} contents
 * @returns {Promise<GeminiResult>}
 */
async function generate({ model, apiKey }, contents) {
  let response;
  try {
    response = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        contents, tools: modelTools, systemInstruction: { parts: [{ text: modelInstruction }] },
        generationConfig: { temperature: 0 },
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeout),
    });
  } catch {
    throw new Error('Gemini generateContent response could not be retrieved');
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error('Gemini generateContent returned HTTP ' + response.status);
  }
  try {
    return await response.json();
  } catch {
    throw new Error('Gemini generateContent returned invalid JSON');
  }
}

/**
 * @param {string} arm @param {Task} task @param {string} url @param {ReturnType<typeof browserTool>} tool
 * @param {ModelOptions} config @param {ModelUsage} usage
 */
async function driveModel(arm, task, url, tool, config, usage) {
  const bloodwright = arm !== 'playwright-mcp';
  /** @type {string | undefined} */
  let lastSnapshotUrl;
  await tool.start();
  await tool.open(url);
  /** @type {GeminiContent[]} */
  const contents = [{ role: 'user', parts: [{ text: task.goal }] }];

  while (usage.turns < config.maxTurns) {
    usage.turns++;
    const { candidates, usageMetadata } = await generate(config, contents);
    usage.modelInputTokens += usageMetadata?.promptTokenCount ?? 0;
    usage.modelOutputTokens += (usageMetadata?.candidatesTokenCount ?? 0) + (usageMetadata?.thoughtsTokenCount ?? 0);
    usage.modelTotalTokens += usageMetadata?.totalTokenCount ?? 0;
    const choice = candidates?.[0]?.content;
    const calls = choice?.parts?.flatMap(part => part.functionCall ?? []) ?? [];
    if (!choice || !calls.length) return;
    contents.push(choice);

    /** @type {GeminiContent['parts']} */
    const parts = [];
    for (const { name, args, id } of calls) {
      let error = false;
      let text;
      try {
        switch (name) {
          case 'snapshot': {
            const url = bloodwright ? await tool.currentUrl() : '';
            text = await tool.snapshot(Boolean(url && lastSnapshotUrl === url));
            lastSnapshotUrl = url;
            break;
          }
          case 'click':
          case 'fill': {
            const ref = typeof args?.ref === 'string' ? args.ref.replace(/^@/, '') : '';
            assert(/^(?:f\d+)?e\d+$/.test(ref), 'Expected a snapshot ref, not a selector');
            if (name === 'fill') {
              assert(typeof args?.value === 'string', 'Expected a string fill value');
              text = await tool.fill(ref, args.value);
            } else {
              text = await tool.click(ref);
            }
            break;
          }
          case 'done':
            assert(typeof args?.summary === 'string', 'Expected a completion summary');
            return;
          default:
            throw new Error('Unknown browser function');
        }
      } catch (cause) {
        error = true;
        text = errorMessage(cause);
      }
      const bytes = Buffer.from(text);
      const truncated = bytes.length > responseLimit;
      if (truncated) {
        usage.truncatedToolResponses++;
        text = new TextDecoder().decode(bytes.subarray(0, responseLimit), { stream: true });
      }
      parts.push({ functionResponse: {
        name, ...(id === undefined ? {} : { id }),
        response: { ...(error ? { error: text } : { output: text }), ...(truncated ? { truncated } : {}) },
      } });
    }
    contents.push({ role: 'user', parts });
  }
}

/** @param {unknown} error */
const errorMessage = error => error instanceof Error ? error.message : String(error);

/** @param {number} supervisor */
async function scope(supervisor) {
  const children = await processChildren();
  const roots = [...(children.get(supervisor) ?? []).filter(pid => pid !== process.pid), ...(children.get(process.pid) ?? [])];
  return { children, roots };
}

/** @param {number} supervisor */
async function cleanProcesses(supervisor) {
  let forced = false;
  for (let i = 0; i < 100; i++) {
    const { children, roots } = await scope(supervisor);
    const pids = new Set(roots);
    if (!pids.size) return forced;
    if (i >= 25) {
      forced = true;
      for (const pid of pids) for (const child of children.get(pid) ?? []) pids.add(child);
      for (const pid of pids) {
        try { process.kill(pid, 'SIGKILL'); } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
        }
      }
    }
    await delay(interval);
  }
  throw new Error('Could not clean up all trial processes');
}

/**
 * @param {string} arm @param {Task} task
 * @param {ReturnType<Awaited<ReturnType<typeof startFixtures>>['prepare']>} fixture
 * @param {{ supervisor: number, chrome: string, deps: string, countTokens: (text: string) => number, modelOptions?: ModelOptions }} config
 */
async function trial(arm, task, fixture, { supervisor, chrome, deps, countTokens, modelOptions }) {
  assert.equal((await scope(supervisor)).roots.length, 0, 'Trial began with leftover processes');
  const dir = await mkdtemp(join(tmpdir(), 'bw-task-cost-'));
  const stop = new AbortController();
  /** @type {string[]} */
  const output = [];
  let peakPssMiB = 0;
  let peakRssMiB = 0;
  let memorySamples = 0;
  /** @type {string | null} */
  let error = null;
  /** @type {string | null} */
  let cleanupError = null;
  const start = performance.now();
  const sampling = (async () => {
    while (!stop.signal.aborted) {
      const { children, roots } = await scope(supervisor);
      const readings = await Promise.all(roots.map(pid => sampleMemory(pid, children)));
      peakPssMiB = Math.max(peakPssMiB, readings.reduce((sum, reading) => sum + reading.pssMiB, 0));
      peakRssMiB = Math.max(peakRssMiB, readings.reduce((sum, reading) => sum + reading.rssMiB, 0));
      memorySamples++;
      await delay(interval, undefined, { signal: stop.signal }).catch(error => {
        if (!stop.signal.aborted) throw error;
      });
    }
  })();
  void sampling.catch(() => {});
  let tool;
  let durationMs;
  /** @type {ModelUsage | undefined} */
  const usage = modelOptions ? {
    modelInputTokens: 0, modelOutputTokens: 0, modelTotalTokens: 0, turns: 0, truncatedToolResponses: 0,
  } : undefined;
  try {
    tool = browserTool(arm, chrome, deps, dir, output);
    if (modelOptions && usage) await driveModel(arm, task, fixture.url, tool, modelOptions, usage);
    else await drive(arm, task, fixture.url, tool);
    await fixture.verify();
  } catch (cause) {
    error = errorMessage(cause);
  } finally {
    durationMs = performance.now() - start;
    stop.abort();
    try {
      await sampling;
    } finally {
      try {
        await tool?.close();
      } catch (cause) {
        cleanupError = errorMessage(cause);
      } finally {
        try {
          if (await cleanProcesses(supervisor)) cleanupError ??= 'Trial required forced process cleanup';
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
    }
  }
  const mibSeconds = peakPssMiB * durationMs / 1_000;
  const pageTokens = output.reduce((sum, text) => sum + countTokens(text), 0);
  const tokenCost = usage
    ? (usage.modelInputTokens * modelRates.modelInputUsdPerMillion
      + usage.modelOutputTokens * modelRates.modelOutputUsdPerMillion) / 1e6
    : pageTokens / 1e6 * rates.tokenUsdPerMillion;
  const costUsd = tokenCost + peakPssMiB / 1024 * durationMs / 3_600_000
    * (usage ? modelRates.computeUsdPerGiBHour : rates.computeUsdPerGiBHour);
  return {
    arm, task: task.name, passed: error === null, error, durationMs, peakPssMiB, peakRssMiB,
    mibSeconds, pageTokens, costUsd, memorySamples, cleanupError, ...usage,
  };
}

/** @param {number[]} values */
function median(values) {
  values.sort((a, b) => a - b);
  return (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2;
}

/** @param {Trial[]} trials @param {boolean} model */
function summarize(trials, model) {
  return arms.map(arm => {
    const group = trials.filter(row => row.arm === arm);
    const successes = group.filter(row => row.passed).length;
    /** @param {'durationMs' | 'mibSeconds' | 'pageTokens' | 'costUsd' | 'modelTotalTokens'} key */
    const perSuccess = key => successes ? group.reduce((sum, row) => sum + (row[key] ?? 0), 0) / successes : null;
    const cost = perSuccess('costUsd');
    return {
      arm, attempts: group.length, successes, successRate: successes / group.length,
      medianDurationMs: median(group.map(row => row.durationMs)),
      medianPeakPssMiB: median(group.map(row => row.peakPssMiB)),
      medianPeakRssMiB: median(group.map(row => row.peakRssMiB)),
      medianMiBSeconds: median(group.map(row => row.mibSeconds)),
      medianPageTokens: median(group.map(row => row.pageTokens)),
      effectiveMsPerSuccess: perSuccess('durationMs'),
      effectiveMiBSecondsPerSuccess: perSuccess('mibSeconds'),
      ...(model ? {
        medianModelInputTokens: median(group.map(row => row.modelInputTokens ?? 0)),
        medianModelOutputTokens: median(group.map(row => row.modelOutputTokens ?? 0)),
        medianModelTotalTokens: median(group.map(row => row.modelTotalTokens ?? 0)),
        effectiveModelTokensPerSuccess: perSuccess('modelTotalTokens'),
        effectivePageTokensPerSuccess: perSuccess('pageTokens'),
      } : { effectiveTokensPerSuccess: perSuccess('pageTokens') }),
      costPer1kSuccessesUsd: cost === null ? null : cost * 1_000,
    };
  });
}

/** @param {string} dir @param {string} name */
async function version(dir, name) {
  return JSON.parse(await readFile(join(dir, name, 'package.json'), 'utf8')).version;
}

/** @param {number} supervisor */
async function main(supervisor) {
  assert.equal(supervisor, process.ppid, 'Expected a Linux subreaper parent');
  /** @type {ModelOptions | undefined} */
  let modelOptions;
  if (values.driver === 'model') {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey?.trim()) {
      console.error('--driver model requires GEMINI_API_KEY in the environment');
      process.exitCode = 2;
      return;
    }
    const maxTurns = Number(values['max-turns']);
    assert(Number.isSafeInteger(maxTurns) && maxTurns > 0, '--max-turns must be a positive integer');
    assert(/^[\w.-]+$/.test(values.model), '--model must be a Gemini model ID');
    modelOptions = { apiKey, model: values.model, maxTurns };
  } else {
    assert.equal(values.driver, 'scripted', '--driver must be scripted or model');
  }
  const runs = values.smoke ? 1 : Number(values.runs);
  assert(Number.isSafeInteger(runs) && runs > 0, '--runs must be a positive integer');
  const chrome = await realpath(values.chrome.includes('/') ? values.chrome
    : execFileSync('which', [values.chrome], { encoding: 'utf8' }).trim());
  const chromeVersion = execFileSync(chrome, ['--version'], { encoding: 'utf8' }).trim();
  assert.match(chromeVersion, /^Google Chrome\b/, 'Use stock Google Chrome or Chrome for Testing');
  const deps = resolve(values.deps, 'node_modules');
  const { countTokens } = await import(pathToFileURL(join(deps, 'gpt-tokenizer/esm/encoding/o200k_base.js')).href);
  const selected = values.smoke ? [tasks[0], tasks[tasks.length - 1]] : tasks;
  const environment = {
    node: process.version, linux: release(), arch: process.arch, cpu: cpus()[0]?.model,
    logicalCpus: cpus().length, cpuAffinity: availableParallelism(), hostMemoryMiB: Math.round(totalmem() / mib),
    chrome, chromeVersion,
    bloodwrightRevision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
    bloodwright: await version(join(root, 'packages'), 'bloodwright'),
    playwrightMcp: await version(deps, '@playwright/mcp'),
    playwrightMcpPlaywright: await version(deps, 'playwright'),
    gptTokenizer: await version(deps, 'gpt-tokenizer'),
  };
  const fixtures = await startFixtures();
  /** @type {Trial[]} */
  const trials = [];
  try {
    for (let round = 0; round < runs; round++) {
      const offset = round % arms.length;
      const order = [...arms.slice(offset), ...arms.slice(0, offset)];
      for (const task of selected) {
        for (const arm of order) {
          const row = await trial(arm, task, fixtures.prepare(task), { supervisor, chrome, deps, countTokens, modelOptions });
          trials.push({ run: round + 1, ...row });
          console.log(`${row.passed ? 'PASS' : 'FAIL'} ${round + 1}/${runs} ${task.name} / ${arm}: ${row.durationMs.toFixed(1)} ms, ${row.peakPssMiB.toFixed(1)} MiB PSS, ${row.pageTokens} tokens`);
          if (row.error) console.log(row.error);
          if (row.cleanupError) console.log(`Cleanup: ${row.cleanupError}`);
        }
      }
    }
  } finally {
    await fixtures.close();
  }
  const results = {
    runs, environment, rates: modelOptions ? modelRates : rates,
    ...(modelOptions ? { driver: 'model', model: modelOptions.model, maxTurns: modelOptions.maxTurns } : {}),
    methodology: {
      encoding: 'o200k_base', sampleIntervalMs: interval,
      tokenScope: 'Tool call results, including errors: CLI stdout and stderr or MCP text blocks, each encoded separately. No requests, handshake, or cleanup.',
      timeScope: modelOptions
        ? 'Cold tool setup through server-side verification or failure, including Gemini calls; excludes tokenization and cleanup.'
        : 'Cold tool setup through server-side verification or failure; excludes tokenization and cleanup.',
      ...(modelOptions ? {
        modelTokenScope: 'Gemini usageMetadata across all turns; output includes thought tokens. Page tokens are diagnostic only.',
        modelToolResponseLimitBytes: responseLimit,
      } : {}),
      memoryScope: 'Independent peaks of sampled process-tree PSS and RSS sums in MiB. Includes Chrome and reparented helpers; excludes harness and fixture.',
      failureScoring: 'All attempts contribute to totals and medians; total spend divided by successes only. No retries.',
    },
    summary: summarize(trials, Boolean(modelOptions)), trials,
  };
  if (values.output) await writeFile(values.output, JSON.stringify(results, null, 2) + '\n');
  console.table(results.summary.map(row => ({
    arm: row.arm, successes: `${row.successes}/${row.attempts}`, medianMs: Math.round(row.medianDurationMs),
    medianPssMiB: +row.medianPeakPssMiB.toFixed(1), medianPageTokens: row.medianPageTokens,
    costPer1kSuccessesUsd: row.costPer1kSuccessesUsd?.toFixed(3) ?? null,
  })));
  if (values.smoke && trials.some(row => !row.passed)) process.exitCode = 1;
}

assert.equal(process.platform, 'linux', 'This benchmark requires Linux /proc');
if (process.env.BW_TASK_SUBREAPER) {
  await main(Number(process.env.BW_TASK_SUBREAPER));
} else {
  const child = spawn('python3', ['-c', subreaper, process.execPath, fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: 'inherit' });
  child.on('error', error => { throw error; });
  child.on('exit', (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
}
