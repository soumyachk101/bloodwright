import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { stopDaemon } from 'bloodwright-core/daemon';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const agentGuide = new URL('../../../docs/AGENTS.md', import.meta.url);
const chrome = process.env.BLOODWRIGHT_TEST_CHROME || 'google-chrome';
const page = 'data:text/html,<title>Release checklist</title><h1>Release checklist</h1>'
  + '<label>Reviewer <input id="reviewer"></label>'
  + '<button onclick="const name = document.getElementById(&quot;reviewer&quot;).value.trim(); '
  + 'if (name) { this.nextElementSibling.textContent = &quot;Approved by &quot; + name; '
  + 'this.textContent = &quot;Approved&quot;; this.disabled = true; }">Approve release</button>'
  + '<p role="status">Pending</p>';

function shellWord(arg) {
  return /^[\w./-]+$/.test(arg) ? arg : "'" + arg.replaceAll("'", "'\\''") + "'";
}

test('Agent guide walkthrough approves a release in stock Chrome and saves a redacted trace', { timeout: 60_000 }, async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'bw-demo-'));
  const daemonDir = join(root, 'daemon');
  const tracePath = join(root, 'agent-run.json');
  t.after(async () => {
    try { await stopDaemon({ daemonDir }); }
    finally { await rm(root, { recursive: true, force: true }); }
  });

  const commands = [];
  const run = async (...args) => {
    const sessionArgs = ['-s', 'demo', ...args];
    commands.push('npx bloodwright ' + sessionArgs.map(shellWord).join(' '));
    const { stdout } = await exec(process.execPath, [cli, '--daemon-dir', daemonDir, ...sessionArgs], {
      cwd: root,
      env: { ...process.env, BLOODWRIGHT_BROWSER_PATH: chrome },
    });
    return stdout.trim();
  };

  assert.equal(await run('run-trace', 'start', './agent-run.json'), tracePath);
  assert.equal(await run('open', page, '--engine', 'chromium'), page);
  const interactive = await run('snapshot', '--interactive');
  assert.match(interactive, /^- textbox "Reviewer" \[ref=e2\]$/m);
  assert.match(interactive, /^- button "Approve release" \[ref=e3\]$/m);
  const baseline = await run('snapshot');
  assert.match(baseline, /textbox "Reviewer" \[ref=e3\]/);
  assert.match(baseline, /button "Approve release" \[ref=e4\]/);
  assert.match(baseline, /status: "Pending"/);

  assert.equal(await run('fill', 'e3', 'Ada Lovelace'), 'ok');
  const { outcome } = JSON.parse(await run('click', 'e4', '--json'));
  assert.equal(outcome.status, 'succeeded');
  assert.equal(outcome.retrySafe, false);
  const diff = await run('snapshot', '--diff');
  assert.match(diff, /^- +- button "Approve release" \[ref=e4\]$/m);
  assert.match(diff, /^- +- status: "Pending"$/m);
  assert.match(diff, /^\+ +- button "Approved" \[ref=e4\] \[disabled\]$/m);
  assert.match(diff, /^\+ +- status: "Approved by Ada Lovelace"$/m);
  assert.equal(await run('text', '[role=status]'), 'Approved by Ada Lovelace');
  assert.equal(await run('run-trace', 'stop'), tracePath);
  assert.equal(await run('close'), 'Closed demo');

  const rawTrace = await readFile(tracePath, 'utf8');
  const trace = JSON.parse(rawTrace);
  assert.equal(trace.session, 'demo');
  assert.ok(trace.stoppedAt);
  assert.deepEqual(trace.redaction, { enabled: true, includeInputValues: false });
  assert.deepEqual(trace.events.map(({ step, session, action }) => [step, session, action]), [
    [1, 'demo', 'open'], [2, 'demo', 'snapshot'], [3, 'demo', 'snapshot'], [4, 'demo', 'fill'],
    [5, 'demo', 'click'], [6, 'demo', 'snapshot'], [7, 'demo', 'text'],
  ]);
  assert.equal(trace.events[3].input.value, '[REDACTED]');
  assert.deepEqual(trace.events[4].outcome, outcome);
  assert.equal(trace.events[5].saw.isDiff, true);
  assert.equal(trace.events[6].saw.text, 'Approved by [REDACTED]');
  assert.doesNotMatch(rawTrace, /Ada Lovelace/);

  const markdown = await readFile(agentGuide, 'utf8');
  const walkthrough = markdown.split(/^## CLI walkthrough: observe, act, verify\r?$/m)[1]?.split(/^## /m)[0];
  const block = walkthrough?.match(/^```sh\r?\n(npx bloodwright [\s\S]*?)^```\r?$/m);
  assert.ok(block, 'Agent guide walkthrough must have an agent workflow shell block');
  assert.deepEqual(block[1].trimEnd().split(/\r?\n/), commands);
});
