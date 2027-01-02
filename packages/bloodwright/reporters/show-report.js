import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mimeType } from '../runner-mime.js';
import { unzip } from '../runner-zip.js';
import { standaloneDefaultFolder } from './html.js';
import { supportedColors as colors } from './utils.js';

const isInside = (folder, file) => file === folder || file.startsWith(folder + path.sep);

function extractReport(archive) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'bloodwright-show-report-'));
  process.on('exit', () => fs.rmSync(folder, { recursive: true, force: true }));
  let files;
  try { files = unzip(fs.readFileSync(archive)); }
  catch (error) { throw new Error(`Failed to extract report from "${archive}": ${error.message}`); }
  if (!files.has('index.html')) throw new Error(`No "index.html" found at the top level of "${archive}"`);
  for (const [name, content] of files) {
    const file = path.resolve(folder, name);
    if (name.endsWith('/') || !isInside(folder, file)) continue;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content());
  }
  return folder;
}

function findReport(report) {
  const stat = fs.statSync(report, { throwIfNoEntry: false });
  if (stat?.isDirectory()) return report;
  if (stat?.isFile() && report.toLowerCase().endsWith('.zip')) return extractReport(report);
  throw new Error(`No report found at "${report}"`);
}

function serve(folder) {
  return createServer((request, response) => {
    let file;
    try { file = path.join(folder, decodeURIComponent(new URL(request.url, 'http://localhost').pathname)); } catch {}
    if (file === path.join(folder, path.sep)) file = path.join(folder, 'index.html');
    if (!file || !isInside(folder, file) || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'content-type': mimeType(file), 'content-length': fs.statSync(file).size, 'cache-control': 'no-cache' });
    fs.createReadStream(file).pipe(response);
  });
}

async function listen(server, host, port) {
  server.listen(port, host);
  await once(server, 'listening');
}

function openInBrowser(url) {
  const [command, ...args] = { darwin: ['open', url], win32: ['cmd', '/c', 'start', '""', url.replaceAll('&', '^&')] }[process.platform] ?? ['xdg-open', url];
  spawn(command, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

/** Serves an HTML report until the process is stopped, as `playwright show-report` does. */
export async function showHTMLReport(report, host = 'localhost', port, testId) {
  let folder;
  try { folder = path.resolve(findReport(report ?? standaloneDefaultFolder())); }
  catch (error) {
    console.log(colors.red(error.message));
    process.exit(1);
  }
  const server = serve(folder);
  try { await listen(server, host, port ?? 9323); }
  catch (error) {
    if (port || error.code !== 'EADDRINUSE') throw error;
    await listen(server, host, 0);
  }
  const url = `http://${host}:${server.address().port}`;
  console.log('\n' + colors.cyan(`  Serving HTML report at ${url}. Press Ctrl+C to quit.`));
  if (!process.env.CLAUDECODE && !process.env.COPILOT_CLI) openInBrowser(url.replace('0.0.0.0', 'localhost') + (testId ? `#?testId=${testId}` : ''));
  await new Promise(() => {});
}
