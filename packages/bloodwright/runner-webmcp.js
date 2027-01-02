import { closedMessage, TimeoutError } from './runner-events.js';

// Chrome's interface for these tools is still changing, so each call accepts both of its shapes.
async function listTools() {
  const context = document.modelContext ?? navigator.modelContext;
  const parse = schema => {
    if (typeof schema !== 'string') return schema ?? undefined;
    try { return JSON.parse(schema); } catch { return undefined; }
  };
  return (await context?.getTools?.() ?? [])
    .filter(tool => ('source' in tool ? tool.source === window : 'window' in tool ? tool.window === window : true))
    .map(({ name, description = '', inputSchema, annotations }) => {
      const schema = parse(inputSchema);
      const flags = Object.entries({ readOnly: 'readOnlyHint', untrustedContent: 'untrustedContentHint', consequential: 'consequentialHint' })
        .filter(([, hint]) => annotations?.[hint]).map(([flag]) => [flag, true]);
      return { name, description, ...schema === undefined ? {} : { inputSchema: schema }, ...flags.length ? { annotations: Object.fromEntries(flags) } : {} };
    });
}

async function runTool({ name, input }) {
  const context = document.modelContext ?? navigator.modelContext;
  if (!context) throw new Error('WebMCP is not available on this page');
  if (context.invokeTool) return context.invokeTool(name, input);
  const tool = (await context.getTools?.() ?? []).find(item => item.name === name
    && ('source' in item ? item.source === window : 'window' in item ? item.window === window : true));
  if (!tool || !context.executeTool) throw new Error('WebMCP tool "' + name + '" is not registered in this frame');
  let result;
  try { result = await context.executeTool(tool, input); }
  catch (error) {
    if (!String(error?.message).includes('Failed to parse input')) throw error;
    result = await context.executeTool(tool, JSON.stringify(input));
  }
  if (typeof result !== 'string') return result;
  if (result === 'undefined') return undefined;
  try { return JSON.parse(result); } catch { return result; }
}

/** The tools a page registers for agents. */
export class WebMCP {
  #page;
  constructor(page) { this.#page = page; }

  async #within(call, { timeout = this.#page.options.timeout } = {}) {
    if (this.#page.isClosed()) throw new Error(closedMessage(this.#page.closeReason));
    if (!timeout) return call();
    const { promise, reject } = Promise.withResolvers();
    const timer = setTimeout(() => reject(new TimeoutError('Timeout ' + timeout + 'ms exceeded.')), timeout);
    try { return await Promise.race([call(), promise]); }
    finally { clearTimeout(timer); }
  }

  tools(options) { return this.#within(() => this.#page.evaluateIsolated(listTools), options); }
  callTool(name, input = {}, options) {
    return this.#within(async () => {
      const names = (await this.#page.evaluateIsolated(listTools)).map(tool => tool.name);
      if (!names.includes(name)) {
        throw new Error('No WebMCP tool named "' + name + '".'
          + (names.length ? ' Available tools: ' + names.join(', ') + '.' : ' The frame does not register any WebMCP tools.'));
      }
      return this.#page.evaluateIsolated(runTool, { name, input });
    }, options);
  }
}
