import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { operationTimeout } from './launcher.js';
import { mimeType } from './runner-mime.js';
import { within } from './runner-page.js';
import { comparePng, pngSignature } from './runner-png.js';
import { withoutApiSteps } from './runner-api-steps.js';
import { snapshotSuffix } from './runner-test-info.js';

export const snapshotResult = (pass, text = '') => ({ pass, message: () => text });

export function snapshotTestInfo(state, matcher) {
  if (!state.testInfo) throw new Error(matcher + '() must be called during the test');
  return state.testInfo;
}

export function readSnapshot(file) {
  try { return readFileSync(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

export function writeSnapshot(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, value);
}

export function defaultSnapshotFailure(message) {
  return { ...snapshotResult(true), softError: new Error(message), shouldNotRetry: true };
}

const defaultExtension = value => typeof value === 'string' ? '.txt'
  : value.subarray(0, 8).equals(pngSignature) ? '.png'
    : value.subarray(0, 3).equals(Buffer.from([255, 216, 255])) ? '.jpg'
      : value.toString('ascii', 0, 4) === 'RIFF' && value.toString('ascii', 8, 12) === 'WEBP' ? '.webp' : '.dat';

function snapshot(info, kind, nameOrOptions, options, anonymousExtension) {
  let name = nameOrOptions;
  if (nameOrOptions && typeof nameOrOptions === 'object' && !Array.isArray(nameOrOptions)) {
    ({ name, ...options } = nameOrOptions);
  }
  const config = { ...info.snapshotOptions(kind) };
  for (const key of ['clip', 'fullPage', 'mask', 'maskColor', 'omitBackground', 'signal']) delete config[key];
  options = { ...config, ...options };
  if (options.maxDiffPixels < 0) throw new Error('`maxDiffPixels` option value must be non-negative integer');
  if (options.maxDiffPixelRatio < 0 || options.maxDiffPixelRatio > 1) {
    throw new Error('`maxDiffPixelRatio` option value must be between 0 and 1');
  }
  const { path, output } = info.resolveSnapshot(kind, name, { increment: true, anonymousExtension });
  return {
    path, output, name: Array.isArray(name) ? name.join(sep) : name, options, info,
    mode: info.config.updateSnapshots, media: mimeType(path),
  };
}

function artifact(snap, suffix, value, baseline = false) {
  if (value === undefined) return;
  const name = snapshotSuffix(snap.output, '-' + suffix);
  const output = snap.info.outputPath(name);
  if (!baseline || suffix !== 'expected') writeSnapshot(output, value);
  snap.info.attachments.push({
    name, contentType: suffix === 'diff' ? 'image/png' : snap.media, path: baseline ? snap.path : output,
  });
}

function missing(snap, actual, isNot = false) {
  const write = snap.mode !== 'none';
  const message = "A snapshot doesn't exist at " + snap.path + (write && !isNot ? ', writing actual.' : '.');
  if (isNot) return snapshotResult(true, message + (write ? ' Matchers using ".not" won\'t write them automatically.' : ''));
  if (actual !== undefined) {
    if (write) {
      writeSnapshot(snap.path, actual);
      artifact(snap, 'expected', actual, true);
    }
    artifact(snap, 'actual', actual);
  }
  if (!write) return snapshotResult(false, message);
  if (snap.mode === 'default') return defaultSnapshotFailure(message);
  console.log(message);
  return snapshotResult(true);
}

function mismatch(snap, result, actual, expected, previous) {
  if (expected !== undefined) {
    const name = snapshotSuffix(snap.output, '-expected');
    writeSnapshot(snap.info.outputPath(name), expected);
    snap.info.attachments.push({ name, contentType: snap.media, path: snap.path });
  }
  artifact(snap, 'previous', previous);
  artifact(snap, 'actual', actual);
  artifact(snap, 'diff', result.diff?.());
  return {
    ...snapshotResult(false, result.message + (snap.name ? '\n\n  Snapshot: ' + snap.name : '')),
    expected: snap.path, actual: snap.info.outputPath(snapshotSuffix(snap.output, '-actual')),
    diff: snap.info.outputPath(snapshotSuffix(snap.output, '-diff')),
  };
}

function compare(state, snap, actual, expected) {
  if (snap.media === 'image/png') {
    return Buffer.isBuffer(actual) ? comparePng(actual, expected, snap.options) : { message: 'Actual result should be a Buffer.' };
  }
  if (typeof actual === 'string') {
    const text = expected.toString('utf8');
    const line = value => value.endsWith('\n') ? value : value + '\n';
    if (line(actual) !== line(text)) return { message: state.utils.printDiffOrStringify(text, actual, 'Expected', 'Received', false) };
  } else if (snap.media === 'text/plain') {
    return { message: 'Actual result should be a string' };
  } else if (!actual.equals(expected)) {
    return { message: 'Buffers differ' };
  }
}

export function toMatchSnapshot(actual, nameOrOptions, options) {
  const info = snapshotTestInfo(this, 'toMatchSnapshot');
  if (actual instanceof Promise) throw new Error('An unresolved Promise was passed to toMatchSnapshot(), make sure to resolve it by adding await to it.');
  if (info.project.ignoreSnapshots) return snapshotResult(!this.isNot);
  if (typeof actual !== 'string' && !Buffer.isBuffer(actual)) throw new Error('Actual result should be a Buffer or a string.');
  const snap = snapshot(info, 'snapshot', nameOrOptions, options, defaultExtension(actual));
  const expected = readSnapshot(snap.path);
  if (expected === undefined) return missing(snap, actual, this.isNot);
  const diff = snap.mode === 'all' && !this.isNot
    ? typeof actual === 'string' ? compare(this, { ...snap, media: 'text/plain' }, actual, expected)
      : actual.equals(expected) ? undefined : { message: 'Buffers differ' }
    : compare(this, snap, actual, expected);
  if (this.isNot) return snapshotResult(!diff, 'Expected result should be different from the actual one.');
  if (!diff) return snapshotResult(true);
  if (snap.mode === 'all' || snap.mode === 'changed') {
    writeSnapshot(snap.path, actual);
    console.log(snap.path + ' does not match, writing actual.');
    return snapshotResult(true);
  }
  return mismatch(snap, diff, actual, expected);
}

export async function matchScreenshot(state, receiver, nameOrOptions, options, isLocator) {
  const info = snapshotTestInfo(state, 'toHaveScreenshot');
  if (info.project.ignoreSnapshots) return snapshotResult(!state.isNot);
  const snap = snapshot(info, 'screenshot', nameOrOptions, options);
  if (snap.media !== 'image/png') throw new Error(`Screenshot name "${basename(snap.path)}" must have a '.png' extension`);
  const expected = readSnapshot(snap.path);
  if (expected === undefined && (state.isNot || snap.mode === 'none')) return missing(snap, undefined, state.isNot);
  const {
    animations = 'disabled', caret = 'hide', clip, fullPage, mask, maskColor, omitBackground, scale = 'css',
    stylePath, style, timeout = state.timeout, signal,
  } = snap.options;
  const styles = [style, ...await Promise.all((Array.isArray(stylePath) ? stylePath : stylePath ? [stylePath] : []).map(file => readFile(file, 'utf8')))]
    .filter(Boolean).join('\n');
  const ms = operationTimeout(timeout);
  const deadline = ms ? performance.now() + ms : Infinity;
  const page = isLocator ? receiver.page() : receiver;
  const scope = page.getScope();
  const signals = [scope?.signal, signal].filter(Boolean);
  const captureSignal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
  let actual, previous, unstable, stable = false, error;
  for (let index = 0; ; index++) {
    try {
      captureSignal?.throwIfAborted();
      const interval = [0, 100, 250, 500][index] ?? 1_000;
      if (interval) await delay(Math.min(interval, Math.max(0, deadline - performance.now())), undefined, { signal: captureSignal });
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) break;
      const attempt = withoutApiSteps(() => receiver.screenshot({
        animations, caret, ...(isLocator ? {} : { clip, fullPage }), mask, maskColor, omitBackground, scale,
        style: styles, type: 'png', timeout: ms ? remaining : 0, signal: captureSignal,
      }));
      const current = ms || captureSignal
        ? await within(attempt, Math.min(remaining, 2 ** 31 - 1), captureSignal)
        : await attempt;
      if (!current) break;
      if (state.isNot) {
        if (comparePng(current, expected, snap.options)) return snapshotResult(false);
      } else if (actual && !(unstable = comparePng(current, actual, snap.options))) {
        actual = current;
        stable = true;
        break;
      }
      previous = actual;
      actual = current;
    } catch (failure) {
      error = failure;
      break;
    }
  }
  if (state.isNot) return snapshotResult(true, error?.message ?? 'Expected result should be different from the actual one.');
  if (!stable) return mismatch(snap, {
    message: error?.message ?? 'Failed to take two consecutive stable screenshots.', diff: unstable?.diff,
  }, actual, expected, previous);
  if (!expected) return missing(snap, actual);
  const diff = snap.mode === 'all' ? undefined : comparePng(actual, expected, snap.options);
  const update = snap.mode === 'all' ? !actual.equals(expected) : snap.mode === 'changed' && diff;
  if (update) {
    writeSnapshot(snap.path, actual);
    writeSnapshot(snap.info.outputPath(snapshotSuffix(snap.output, '-actual')), actual);
    console.log(snap.path + ' is re-generated, writing actual.');
    return snapshotResult(true);
  }
  if (!diff) return snapshotResult(true);
  return mismatch(snap, diff, actual, expected);
}
