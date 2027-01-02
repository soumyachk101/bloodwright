import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { findNativeBinary, getNativePlatform, NATIVE_PLATFORMS, spawnNativeBinary } from 'bloodwright-core/native';

const cli = fileURLToPath(new URL('../cli.js', import.meta.url));

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'bloodwright-native-discovery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('labels native targets using Node platform and architecture names', () => {
  for (const target of [...NATIVE_PLATFORMS, 'darwin-x64', 'win32-x64']) {
    assert.equal(getNativePlatform(...target.split('-')), target);
  }
  assert.equal(getNativePlatform(), process.platform + '-' + process.arch);
});

test('discovers override, bundled, then host checkout binaries', async t => {
  const root = await fixture(t);
  const packageDir = join(root, 'packages', 'bloodwright');
  const binaryName = process.platform === 'win32' ? 'bloodwright.exe' : 'bloodwright';
  const bundled = join(packageDir, 'native', getNativePlatform(), binaryName);
  const checkout = join(root, 'driver', 'build', binaryName);
  const override = join(root, 'override');
  for (const file of [bundled, checkout, override]) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, '');
  }
  const options = { packageDir };
  assert.equal(findNativeBinary({ ...options, env: { BLOODWRIGHT_NATIVE_BIN: override } }), override);
  assert.equal(findNativeBinary({ ...options, env: { BLOODWRIGHT_NATIVE_BIN: root } }), bundled);
  assert.equal(findNativeBinary({ ...options, env: {}, includeBundled: false }), checkout);
  await rm(bundled);
  assert.equal(findNativeBinary({ ...options, env: { BLOODWRIGHT_NATIVE_BIN: override + '.missing' } }), checkout);
  assert.equal(findNativeBinary({ ...options, env: {}, platform: 'other', repoDriverPath: checkout }), null);
  await rm(checkout);
  assert.equal(findNativeBinary({ ...options, env: {} }), null);
});

test('mcp falls back to Node when the package has no binary and warns only for --native', async t => {
  const packageDir = await fixture(t);
  for (const name of await readdir(dirname(cli))) {
    if (name.endsWith('.js') || name === 'package.json') {
      await copyFile(join(dirname(cli), name), join(packageDir, name));
    }
  }
  for (const args of [[], ['--native']]) {
    const result = spawnSync(process.execPath, [join(packageDir, 'cli.js'), 'mcp', ...args], {
      encoding: 'utf8', timeout: 5_000, env: { ...process.env, BLOODWRIGHT_NATIVE: '', BLOODWRIGHT_NATIVE_BIN: packageDir },
      input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n',
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    if (args.length) assert.match(result.stderr, /native binary unavailable for .+, falling back to Node direct-CDP MCP server/);
    else assert.equal(result.stderr, '');
    assert.ok(JSON.parse(result.stdout).result.tools.some(({ name }) => name === 'browser_open'));
  }
});

test('mcp selects native by default, honors opt-outs and handles Node-only flags', {
  skip: process.platform === 'win32' && 'the native stub is a POSIX shell script',
}, async t => {
  const binary = join(await fixture(t), 'bloodwright');
  await writeFile(binary, '#!/bin/sh\nprintf "%s\\n" "$BLOODWRIGHT_NODE_CLI" "$@"\nexit 7\n', { mode: 0o755 });
  const run = (args, native = '') => spawnSync(process.execPath, [cli, 'mcp', ...args], {
    encoding: 'utf8', timeout: 5_000,
    input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n',
    env: { ...process.env, BLOODWRIGHT_NATIVE_BIN: binary, BLOODWRIGHT_NATIVE: native },
  });
  const forwarded = ['--warm', '--profile', 'path with spaces', '--engine', 'chromium'];
  for (const mode of [[], ['--native']]) {
    const result = run([...mode, ...forwarded]);
    assert.ifError(result.error);
    assert.equal(result.status, 7, result.stderr);
    assert.deepEqual(result.stdout.trimEnd().split('\n'), [cli, 'mcp', '--native', ...forwarded]);
  }
  for (const [args, native] of [[['--no-native']], [[], '0'], [['--native'], '0'], [['--headed']], [['--session', 'fixture']]]) {
    const result = run(args, native);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.ok(JSON.parse(result.stdout).result.tools.some(({ name }) => name === 'browser_screenshot'));
  }
  for (const [flag, message] of [
    ['--no-native', /Use either --native or --no-native, not both/],
    ['--headed', /--headed is not supported by native MCP/],
  ]) {
    const result = run(['--native', flag]);
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
  }
});

test('mcp gives native the Blood Browser program rather than the npm launcher on PATH', {
  skip: process.platform === 'win32' && 'the native stub is a POSIX shell script',
}, async t => {
  const dir = await fixture(t);
  const binary = join(dir, 'bloodwright');
  await writeFile(binary, '#!/bin/sh\nprintf "%s" "$BLOODWRIGHT_BLOOD_BROWSER"\n', { mode: 0o755 });
  const launcher = join(dir, 'node_modules', '@context-dot-dev', 'blood-browser', 'launcher.cjs');
  const bin = join(dir, 'node_modules', '.bin');
  await mkdir(dirname(launcher), { recursive: true });
  await mkdir(bin);
  await writeFile(launcher, '#!/usr/bin/env node\n', { mode: 0o755 });
  await symlink(launcher, join(bin, 'blood-browser'));
  const run = path => {
    const result = spawnSync(process.execPath, [cli, 'mcp'], {
      encoding: 'utf8', timeout: 5_000,
      env: { ...process.env, BLOODWRIGHT_NATIVE_BIN: binary, BLOODWRIGHT_NATIVE: '', PATH: path },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  assert.notEqual(run(bin), join(bin, 'blood-browser'));
  const program = join(dir, 'blood-browser');
  await writeFile(program, '', { mode: 0o755 });
  assert.equal(run(bin + delimiter + dir), program);
});

test('rejects a spawn error and removes the signal forwarding handlers', async t => {
  const counts = () => ['SIGINT', 'SIGTERM'].map(signal => process.listenerCount(signal));
  const before = counts();
  await assert.rejects(spawnNativeBinary([], { binaryPath: join(await fixture(t), 'absent') }), { code: 'ENOENT' });
  assert.deepEqual(counts(), before);
});
