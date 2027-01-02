import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as pw from '@playwright/test';
import { seen, startServers } from './server.mjs';

export { assert, fs, path, pw, seen };
export const { test, expect } = pw;

/** The browser executable under test, for probes that launch or connect on their own. */
export const executablePath = process.env.CONFORMANCE_BROWSER;

export const tmp = (name) => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'probe-')), name);

const { only, ids, done, shard, shards, output } = JSON.parse(process.env.CONFORMANCE_PLAN);
const selected = ids && new Set(ids);
const finished = new Set(done);
const shardOf = (id) => [...id].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) >>> 0, 0) % shards;
const shouldRun = (id) =>
  (selected ? selected.has(id) : shardOf(id) === shard && id.includes(only ?? '')) && !finished.has(id);
const record = (entry) => fs.appendFileSync(output, JSON.stringify(entry) + '\n');

let servers;

/**
 * Defines one check. `id` is "Class.member", or "Class.member#aspect" when a member needs several checks.
 * The probe records its own outcome, so a worker that crashes still shows which check was running.
 */
export function P(id, check) {
  if (!shouldRun(id)) return;
  test(id, async ({ page, context, browser }, info) => {
    const { S, TLS, MTLS } = await (servers ??= startServers(process.env.CONFORMANCE_CERTIFICATES));
    seen.length = 0;
    record({ id, status: 'running' });
    let timer;
    try {
      await Promise.race([
        Promise.resolve(check({ page, context, browser, info, S, TLS, MTLS })),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('probe timed out (10 s)')), 10_000);
        }),
      ]);
      record({ id, status: 'pass' });
    } catch (error) {
      record({ id, status: 'fail', error: String(error?.message ?? error).slice(0, 300) });
      throw error;
    } finally {
      clearTimeout(timer);
    }
  });
}

/** Asserts that a wait rejects quickly, which proves that its timeout option was honored. */
export async function quick(promise, max = 2500) {
  const start = Date.now();
  await assert.rejects(promise);
  assert(Date.now() - start < max, 'timeout not honored: ' + (Date.now() - start));
}

export const must = (value, what) => {
  if (typeof value !== 'function') throw new TypeError(what + ' is not a function');
  return value;
};
