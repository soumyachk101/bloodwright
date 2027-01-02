import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
const driverSource = new URL('../../../driver/src/main.blood', import.meta.url);
const native = process.env.BLOODWRIGHT_TEST_NATIVE_CLI;
const browser = process.env.BLOODWRIGHT_TEST_CHROME;

test('native client help is the same as cli.js', async () => {
  const source = await readFile(driverSource, 'utf8');
  const lines = source.slice(source.indexOf('std.text.join([') + 15, source.indexOf('], "\\n")'));
  const nativeHelp = lines.trim().split(',\n').map(line => JSON.parse(line.trim().replaceAll('\\$', '$'))).join('\n');
  const { stdout } = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
  assert.equal(nativeHelp + '\n', stdout);
});

test('standalone native client finds cli.js without an environment override', {
  skip: !native && 'set BLOODWRIGHT_TEST_NATIVE_CLI',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'bloodwright-standalone-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const binary = join(root, 'driver', 'build', 'bloodwright');
  const nodeCli = join(root, 'packages', 'bloodwright', 'cli.js');
  const bin = join(root, 'bin');
  await Promise.all([dirname(binary), dirname(nodeCli), bin].map(path => mkdir(path, { recursive: true })));
  await copyFile(resolve(native), binary);
  await symlink('../driver/build/bloodwright', join(bin, 'bloodwright'));
  await writeFile(nodeCli, 'process.stdout.write(JSON.stringify(process.argv.slice(2)) + "\\n"); process.exitCode = 7;');

  const env = { ...process.env, PATH: [bin, dirname(process.execPath), process.env.PATH].join(delimiter) };
  delete env.BLOODWRIGHT_NODE_CLI;
  const args = ['daemon', 'status', 'with spaces'];
  const run = command => spawnSync(command, args, { cwd: root, env, encoding: 'utf8', timeout: 10_000 });
  for (const command of [binary, './driver/build/bloodwright', 'bloodwright']) {
    const { status, stdout, stderr, error } = run(command);
    assert.ifError(error);
    assert.deepEqual({ status, stdout, stderr }, { status: 7, stdout: JSON.stringify(args) + '\n', stderr: '' }, command);
  }
  await rm(nodeCli);
  const { status, stderr, error } = run('bloodwright');
  assert.ifError(error);
  assert.equal(status, 1);
  assert.match(stderr, /cannot find cli\.js; set BLOODWRIGHT_NODE_CLI/);
});

test('native client prints what cli.js prints', {
  skip: !(native && browser) && 'set BLOODWRIGHT_TEST_NATIVE_CLI and BLOODWRIGHT_TEST_CHROME',
}, async t => {
  const daemonDir = await mkdtemp(join(tmpdir(), 'bloodwright-native-'));
  const env = {
    ...process.env, BLOODWRIGHT_DAEMON_DIR: daemonDir, BLOODWRIGHT_BROWSER_PATH: browser, BLOODWRIGHT_NODE_CLI: cli,
  };
  const run = (command, args) => {
    const { status, stdout, stderr } = spawnSync(command, args, { env, encoding: 'utf8', timeout: 60_000 });
    return { status, stdout, stderr };
  };
  const node = args => run(process.execPath, [cli, ...args]);
  t.after(async () => {
    node(['daemon', 'stop']);
    await rm(daemonDir, { recursive: true, force: true });
  });
  const page = 'data:text/html,<input id=name><select id=plan><option>Free<option>Pro</select>'
    + '<button onclick="document.title=name.value">Save "it" é</button>';
  const same = args => {
    const expected = node(args);
    assert.deepEqual(run(resolve(native), args), expected, args.join(' '));
    return expected;
  };

  // The first command finds no daemon, so it goes through cli.js, which starts one.
  assert.equal(run(resolve(native), ['open', page]).status, 0);
  for (const args of [
    ['open', page], ['snapshot'], ['fill', '#name', 'Zoë "q" \\ $x'], ['type', '#name', '!'], ['click', 'button'],
    ['hover', 'button'], ['select', '#plan', 'Pro'], ['press', 'Tab'], ['press', '#name', 'End'],
    ['text'], ['text', 'button'], ['eval', 'document.title'], ['eval', '({ b: 1.5, a: [null, "é\\n", 1e21] })'],
    ['eval', 'undefined'], ['eval', '"two\\nlines"'], ['reload'], ['click', '#missing', '--timeout', '100'],
    ['eval', 'nope('], ['text', '-s', 'default'], ['--session', 'other', 'snapshot'], ['status'],
    ['snapshot', '--interactive'], ['unknown'],
  ]) same(args);

  assert.equal(run(resolve(native), ['snapshot', '--diff']).status, 0);
  assert.deepEqual(run(resolve(native), ['close']).stdout, 'Closed default\n');
  assert.equal(same(['close']).stdout, 'default: closed\n');
  const profile = join(daemonDir, 'profile');
  assert.equal(run(resolve(native), ['open', 'about:blank', '--profile', profile]).status, 0);
  assert.equal(run(resolve(native), ['eval', 'document.body.innerHTML = "<button disabled>Off</button>"']).status, 0);
  assert.equal(same(['click', 'button', '--force']).status, 0);
});
