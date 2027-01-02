import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import manifest from './package.json' with { type: 'json' };
import { actionError, colorSchemes, isAction, maxViewportSide, SessionManager } from './session.js';

const protocolVersions = ['2024-11-05', '2025-03-26', '2025-11-25'];
const maxLineBytes = 1_048_576;
const maxBatchRequests = 32;
const maxBatchSteps = 64;
const maxInFlight = 16;
const string = { type: 'string', maxLength: 65_536 };
const url = { ...string, maxLength: 8_192 };
const path = { ...string, maxLength: 4_096 };
const boolean = { type: 'boolean' };
const index = { type: 'integer', minimum: 0, description: 'Zero-based tab index.' };
const timeout = { type: 'integer', minimum: 0, maximum: 2_147_483_647, description: 'Milliseconds; 0 disables the timeout.' };
const selector = { ...string, maxLength: 8_192, description: 'A snapshot ref such as @e1, a CSS selector, or text=...' };
const positiveInteger = { type: 'integer', minimum: 1 };
const viewportSide = { ...positiveInteger, maximum: maxViewportSide };
const snapshotOptions = {
  interactive: { ...boolean, description: 'Show only interactive elements.' },
  maxNodes: { ...positiveInteger, description: 'Maximum snapshot nodes to display.' },
  maxChars: { ...positiveInteger, description: 'Maximum snapshot text length.' },
  selector: { ...string, maxLength: 8_192, description: 'Scope the snapshot to the first matching CSS element.' },
  viewportOnly: { ...boolean, description: 'Show only nodes that intersect the viewport.' },
};
const fusedOptions = { ...snapshotOptions, snapshot: { type: 'string', enum: ['full', 'diff'] } };
const actions = ['open', 'click', 'fill', 'type', 'press', 'hover', 'select', 'back', 'forward', 'reload'];

function tool(name, method, description, properties = {}, required = []) {
  return {
    method,
    definition: {
      name: 'browser_' + name,
      description,
      inputSchema: {
        type: 'object',
        properties: {
          ...properties, ...(actions.includes(method) && fusedOptions),
          session: { ...string, maxLength: 256 },
        },
        ...(required.length ? { required } : {}),
        additionalProperties: false,
      },
    },
  };
}

const tools = [
  tool('open', 'open', 'Open a URL in a new or existing browser session.', {
    url,
    engine: { ...string, enum: ['auto', 'blood', 'chromium'] },
    executablePath: path, cdpUrl: url, headless: boolean, lowMemory: boolean, timeout, blockMedia: boolean,
    profile: { ...path, description: 'Persistent browser profile directory for cookies and SSO sessions.' },
    maxTabs: positiveInteger,
  }, ['url']),
  tool('snapshot', 'snapshot', 'Read an ARIA snapshot. Use refs such as @e1 in later actions.', {
    diff: { ...boolean, description: 'Return only changes since the last snapshot of this tab.' },
    ...snapshotOptions,
  }),
  tool('click', 'click', 'Click an element.', {
    target: selector,
    force: { type: 'boolean', description: 'Bypass actionability and click-blocker checks.' },
  }, ['target']),
  tool('fill', 'fill', 'Replace the value of an input.', { target: selector, value: string }, ['target', 'value']),
  tool('type', 'type', 'Type text into an element one key at a time.', { target: selector, text: string }, ['target', 'text']),
  tool('press', 'press', 'Press a key in a target or in the active page.', { key: string, target: selector }, ['key']),
  tool('hover', 'hover', 'Hover over an element.', { target: selector }, ['target']),
  tool('select', 'select', 'Select an option by value.', { target: selector, value: string }, ['target', 'value']),
  tool('text', 'text', 'Read visible text from an element or the page.', { target: selector }),
  tool('eval', 'eval', 'Evaluate a JavaScript expression in the active page.', { expression: string }, ['expression']),
  tool('screenshot', 'screenshot', 'Capture the active page as a PNG or save it to a path.', { path, fullPage: boolean }),
  tool('resize', 'resize', 'Set the viewport size in CSS pixels for every tab in the session.', {
    width: viewportSide, height: viewportSide,
  }, ['width', 'height']),
  tool('emulate_media', 'emulateMedia', 'Emulate a light or dark color scheme for every tab in the session.', {
    colorScheme: { type: 'string', enum: colorSchemes },
  }, ['colorScheme']),
  tool('tabs', 'tabs', 'List tabs in a browser session.'),
  tool('new_tab', 'newTab', 'Open and activate a new tab.', { url }),
  tool('switch_tab', 'switchTab', 'Activate a tab by its zero-based index.', { index }, ['index']),
  tool('close_tab', 'closeTab', 'Close a tab by index, or close the active tab.', { index }),
  tool('back', 'back', 'Navigate back in the active tab.'),
  tool('forward', 'forward', 'Navigate forward in the active tab.'),
  tool('reload', 'reload', 'Reload the active tab.'),
  tool('wait', 'wait', 'Wait for a duration in milliseconds or until an element is visible.', {
    target: { anyOf: [selector, { type: 'integer', minimum: 0, maximum: 2_147_483_647 }] }, timeout,
  }, ['target']),
  tool('close', 'close', 'Close a browser session and all of its tabs.'),
  tool('run_trace_start', 'runTraceStart', 'Start a local JSON run trace.', {
    path, redact: { ...boolean, default: true }, includeInputValues: { ...boolean, default: false },
  }, ['path']),
  tool('run_trace_stop', 'runTraceStop', 'Finalize the run trace and return its path and summary.'),
];
const stepSchemas = tools.filter(({ method }) => actions.includes(method) || method === 'wait')
  .map(({ method, definition: { inputSchema } }) => {
    const { session, ...properties } = inputSchema.properties;
    return {
      ...inputSchema, required: ['action', ...inputSchema.required ?? []],
      properties: { ...properties, timeout, action: { type: 'string', enum: [method] } },
    };
  });
tools.push(tool('batch', 'batch', 'Run ordered actions in one browser session and optionally return a final snapshot.', {
  steps: { type: 'array', maxItems: maxBatchSteps, items: { anyOf: stepSchemas } },
  stopOnError: { ...boolean, description: 'Stop at the first failed action (default: true).' },
  ...fusedOptions,
}, ['steps']));
// What tools/list sends. Calls are still checked against the full schemas above.
function advertised({ definition }) {
  const { properties } = definition.inputSchema;
  const brief = Object.fromEntries(Object.entries(properties).map(([key, value]) => {
    if (definition.name !== 'browser_snapshot' && Object.hasOwn(fusedOptions, key)) {
      const { description, ...rest } = value;
      return [key, rest];
    }
    return [key, value];
  }));
  if (definition.name === 'browser_batch') {
    const stepProperties = Object.assign({}, ...stepSchemas.map(schema => schema.properties));
    for (const key of Object.keys(fusedOptions)) delete stepProperties[key];
    brief.steps = {
      type: 'array', maxItems: maxBatchSteps,
      items: {
        type: 'object',
        description: 'action plus the arguments of the matching browser_<action> tool.',
        properties: {
          ...stepProperties,
          action: { type: 'string', enum: stepSchemas.flatMap(schema => schema.properties.action.enum) },
          target: { anyOf: [{ type: 'string' }, { type: 'integer' }] },
        },
        required: ['action'],
      },
    };
  }
  return { ...definition, inputSchema: { ...definition.inputSchema, properties: brief } };
}
const advertisedTools = tools.map(advertised);
const toolsByName = new Map(tools.map(entry => [entry.definition.name, entry]));

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function matches(value, schema) {
  if (schema.anyOf) return schema.anyOf.some(option => matches(value, option));
  if (schema.type === 'array') {
    return Array.isArray(value) && value.length <= schema.maxItems && value.every(item => matches(item, schema.items));
  }
  if (schema.type === 'object') {
    return isRecord(value) && (schema.required ?? []).every(key => Object.hasOwn(value, key))
      && Object.entries(value).every(([key, item]) =>
        Object.hasOwn(schema.properties, key) && matches(item, schema.properties[key]));
  }
  if (schema.type === 'integer') {
    return Number.isSafeInteger(value) && value >= schema.minimum && value <= (schema.maximum ?? Infinity);
  }
  if (typeof value === 'string' && schema.maxLength !== undefined && value.length > schema.maxLength) return false;
  return typeof value === schema.type && (!schema.enum || schema.enum.includes(value));
}

function validateUrl(value, field, allowUnsafeUrls) {
  const parsed = URL.parse(value);
  if (!parsed) throw new Error('Invalid URL for tool argument: ' + field);
  if (allowUnsafeUrls || parsed.protocol === 'http:' || parsed.protocol === 'https:') return;
  const isCdp = field === 'cdpUrl';
  if (isCdp ? parsed.protocol === 'ws:' || parsed.protocol === 'wss:' : parsed.href === 'about:blank') return;
  const schemes = isCdp ? 'http:, https:, ws:, or wss:' : 'http:, https:, or about:blank';
  throw new Error('URL scheme not allowed for ' + field + ': use ' + schemes);
}

function inside(root, path) {
  const subpath = relative(root, path);
  return subpath !== '..' && !subpath.startsWith('..' + sep) && !isAbsolute(subpath);
}

function canonicalPath(path) {
  try {
    return realpathSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT' || dirname(path) === path || lstatSync(path, { throwIfNoEntry: false })) throw error;
    return join(canonicalPath(dirname(path)), basename(path));
  }
}

function outputPath(path, root, kind) {
  const target = resolve(root, path);
  const parts = path.split(process.platform === 'win32' ? /[\\/]/ : '/');
  const validParts = process.platform !== 'win32' || relative(root, target).split(sep)
    .every(part => !/[:<>"|?*]|[. ]$/.test(part) && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part));
  const message = kind + ' path must be a file inside the MCP output directory';
  if (!path || path.includes('\0') || parts.includes('..') || !validParts || target === root || !inside(root, target)) {
    throw new Error(message);
  }
  const canonicalRoot = canonicalPath(root);
  const parent = canonicalPath(dirname(target));
  if (!inside(canonicalRoot, parent)) throw new Error(message);
  const output = join(parent, basename(target));
  const existing = lstatSync(output, { throwIfNoEntry: false });
  if (existing && (!existing.isFile() || existing.nlink > 1)) throw new Error(message);
  return output;
}

function validateArguments(args, schema) {
  if (!isRecord(args)) throw new Error('Tool arguments must be an object');
  for (const key of schema.required ?? []) {
    if (!Object.hasOwn(args, key)) throw new Error('Missing required tool argument: ' + key);
  }
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties, key) || !matches(value, schema.properties[key])) {
      throw new Error('Invalid tool argument: ' + key);
    }
  }
}

function serialize(value) {
  const ancestors = [];
  return JSON.stringify(value ?? null, function (_, item) {
    if (typeof item === 'bigint') return item.toString();
    if (!item || typeof item !== 'object') return item;
    while (ancestors.length && ancestors.at(-1) !== this) ancestors.pop();
    if (ancestors.includes(item)) return '[Circular]';
    ancestors.push(item);
    return item;
  });
}

function textResult(text) {
  return { content: [{ type: 'text', text }] };
}

function openDefaults(args, defaults) {
  return {
    ...args,
    engine: args.engine ?? defaults.defaultEngine,
    headless: args.headless ?? defaults.defaultHeadless,
    cdpUrl: args.cdpUrl ?? defaults.defaultCdpUrl,
    ...(args.profile === undefined && defaults.defaultProfile !== undefined && { profile: defaults.defaultProfile }),
  };
}

function validateUrls(args, policy) {
  if (args.url !== undefined) validateUrl(args.url, 'url', policy.allowUnsafeUrls);
  if (args.cdpUrl !== undefined) validateUrl(args.cdpUrl, 'cdpUrl', policy.allowUnsafeUrls);
}

async function callTool(manager, defaults, policy, params) {
  const entry = toolsByName.get(params?.name);
  let delegated = false;
  try {
    if (!entry) throw new Error('Unknown tool: ' + (typeof params?.name === 'string' ? params.name : '(missing name)'));
    const { method, definition } = entry;
    const args = params.arguments === undefined ? {} : params.arguments;
    validateArguments(args, definition.inputSchema);
    validateUrls(args, policy);
    const options = { session: defaults.defaultSession, timeout: defaults.defaultTimeout, ...args };
    if (args.path !== undefined) {
      options.path = outputPath(args.path, policy.outputDir, method === 'runTraceStart' ? 'Run trace' : 'Screenshot');
    }
    if (method === 'batch') {
      const { session, ...batch } = options;
      batch.steps = args.steps.map(step => {
        validateUrls(step, policy);
        return step.action === 'open' ? openDefaults(step, defaults) : step;
      });
      delegated = true;
      const result = await manager.batch(session, batch);
      return { ...textResult(serialize(result)), ...(result.error && { isError: true }) };
    }
    delegated = true;
    const result = await manager[method](method === 'open' ? openDefaults(options, defaults) : options);
    if (method === 'snapshot' || method === 'text') return textResult(result.text);
    if (method === 'screenshot') {
      if (result.base64 !== undefined) {
        return { content: [{ type: 'image', mimeType: 'image/png', data: result.base64 }] };
      }
      return textResult('Saved screenshot to ' + result.path);
    }
    if (result && typeof result === 'object' && result.outcome) {
      const { outcome: _outcome, ...payload } = result;
      return { ...textResult(Object.keys(payload).length ? serialize(payload) : 'OK'), structuredContent: result };
    }
    return textResult(result === undefined ? 'OK' : serialize(result));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const outcome = error?.outcome ?? (isAction(entry?.method) &&
      actionError(entry.method, params?.arguments, error, { dispatched: delegated }).outcome);
    return { ...textResult(outcome ? serialize({ error: message, outcome }) : message), isError: true };
  }
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function isRequest(request) {
  return isRecord(request) && request.jsonrpc === '2.0' && typeof request.method === 'string'
    && (!Object.hasOwn(request, 'id') || typeof request.id === 'string' || typeof request.id === 'number');
}

function dispatch(request, manager, defaults, policy) {
  const { id, method, params } = request;
  let result;
  switch (method) {
    case 'initialize':
      result = {
        protocolVersion: protocolVersions.includes(params?.protocolVersion) ? params.protocolVersion : protocolVersions[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'bloodwright', version: manifest.version },
      };
      break;
    case 'notifications/initialized':
    case 'ping':
      result = {};
      break;
    case 'tools/list':
      result = { tools: advertisedTools };
      break;
    case 'tools/call':
      return callTool(manager, defaults, policy, params).then(result => ({ jsonrpc: '2.0', id, result }));
    default:
      return rpcError(id, -32601, 'Method not found');
  }
  return { jsonrpc: '2.0', id, result };
}

export function createMcpServer({
  sessionManager = new SessionManager(), defaults = {}, input = process.stdin, output = process.stdout, warm = false,
} = {}) {
  const policy = {
    allowUnsafeUrls: process.env.BLOODWRIGHT_MCP_ALLOW_UNSAFE_URLS === '1',
    outputDir: resolve(process.env.BLOODWRIGHT_MCP_OUTPUT_DIR || process.cwd()),
  };
  const { promise: closed, resolve: markClosed, reject } = Promise.withResolvers();
  const buffer = Buffer.allocUnsafe(maxLineBytes);
  let buffered = 0;
  let discarding = false;
  let afterCR = false;
  let inFlight = 0;
  let closing = false;
  let finished = false;
  let failure;

  function close() {
    if (closing) return closed;
    closing = true;
    input.pause();
    input.off('data', read);
    input.off('end', end);
    output.off('drain', resume);
    void Promise.resolve().then(() => sessionManager.closeAll()).catch(error => {
      failure ??= error;
    }).then(() => new Promise(setImmediate)).then(() => {
      finished = true;
      input.off('close', close);
      input.off('error', fail);
      output.off('error', fail);
      if (failure) reject(failure);
      else markClosed();
    });
    return closed;
  }

  function fail(error) {
    failure ??= error;
    close();
  }

  function write(response) {
    if (response && !finished && !output.write(JSON.stringify(response) + '\n')) input.pause();
  }

  function resume() {
    if (!closing) input.resume();
  }

  function run(request) {
    if (!isRequest(request)) return rpcError(null, -32600, 'Invalid Request');
    if (request.id === undefined) return;
    if (inFlight === maxInFlight) {
      return rpcError(request.id, -32000, 'Too many concurrent requests');
    }
    const response = dispatch(request, sessionManager, defaults, policy);
    if (!(response instanceof Promise)) return response;
    inFlight++;
    return response.finally(() => { inFlight--; });
  }

  async function handle(line) {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      return rpcError(null, -32700, 'Parse error');
    }
    if (!Array.isArray(request)) return run(request);
    if (!request.length) return rpcError(null, -32600, 'Invalid Request');
    if (request.length > maxBatchRequests) return rpcError(null, -32600, 'Batch exceeds ' + maxBatchRequests + ' requests');
    const responses = (await Promise.all(request.map(run))).filter(Boolean);
    if (responses.length) return responses;
  }

  function line() {
    if (!discarding) void handle(buffer.toString('utf8', 0, buffered)).then(write).catch(fail);
    buffered = 0;
    discarding = false;
  }

  function read(chunk) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let start = 0;
    for (let offset = 0; offset < bytes.length; offset++) {
      const byte = bytes[offset];
      if (byte === 13 || byte === 10) {
        append(bytes, start, offset);
        if (!(afterCR && byte === 10)) line();
        start = offset + 1;
      }
      afterCR = byte === 13;
    }
    append(bytes, start, bytes.length);
  }

  function append(bytes, start, end) {
    if (discarding) return;
    const length = end - start;
    if (buffered + length > maxLineBytes) {
      discarding = true;
      buffered = 0;
      write(rpcError(null, -32600, 'JSON-RPC line exceeds 1 MiB'));
      return;
    }
    bytes.copy(buffer, buffered, start, end);
    buffered += length;
  }

  function end() {
    if (buffered) line();
    close();
  }

  if (warm && defaults.defaultProfile === undefined) {
    sessionManager.warm({
      engine: defaults.defaultEngine, headless: defaults.defaultHeadless, cdpUrl: defaults.defaultCdpUrl,
      timeout: defaults.defaultTimeout,
    });
  }
  input.on('data', read);
  input.once('end', end);
  input.on('error', fail);
  input.once('close', close);
  output.on('drain', resume);
  output.on('error', fail);
  return { closed, close };
}

export function startMcpServer(options) {
  const server = createMcpServer(options);
  const stop = () => { server.close(); };
  const removeSignals = () => {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  void server.closed.then(removeSignals, removeSignals);
  return server;
}
