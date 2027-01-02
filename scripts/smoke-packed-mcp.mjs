// Usage: node smoke-packed-mcp.mjs <directory where bloodwright-core is installed>
// Runs `npx bloodwright mcp`, checks that the native server answers, and opens a page.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';

const child = spawn('npx', ['--no-install', 'bloodwright', 'mcp'], { cwd: process.argv[2], stdio: ['pipe', 'pipe', 'inherit'] });
const exited = once(child, 'exit');
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
const deadline = setTimeout(() => {
  console.error('Timed out waiting for the MCP server');
  process.exit(1);
}, 120_000);

let id = 0;
async function request(method, params) {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
  const { value, done } = await lines.next();
  assert.equal(done, false, 'MCP server exited without a reply');
  const { result, error } = JSON.parse(value);
  assert.equal(error, undefined);
  return result;
}

const { serverInfo } = await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } });
assert.equal(serverInfo.name, 'bloodwright-native', 'npx bloodwright mcp fell back to the JavaScript server');

const site = createServer((_, response) => {
  response.setHeader('content-type', 'text/html');
  response.end('<title>Smoke</title><button>Opened natively</button>');
});
await once(site.listen(0, '127.0.0.1'), 'listening');
for (const [name, args] of [['browser_open', { url: `http://127.0.0.1:${site.address().port}/` }], ['browser_snapshot', {}]]) {
  const result = await request('tools/call', { name, arguments: args });
  const text = JSON.stringify(result);
  assert.ok(!result.isError, text);
  if (name === 'browser_snapshot') assert.match(text, /Opened natively/);
}

child.stdin.end();
assert.deepEqual(await exited, [0, null]);
site.close();
site.closeAllConnections();
clearTimeout(deadline);
console.log('npx bloodwright mcp ran natively and opened a page');
