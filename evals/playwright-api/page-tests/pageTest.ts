import { test as base, expect as baseExpect } from '@playwright/test';
import path from 'node:path'; import { TestServer } from '../config/testserver';
export { rafraf } from '../config/utils';
const A = process.env.PT_ASSETS!; const any = base as any;
const PORT = 8907 + 2 * Number(process.env.TEST_PARALLEL_INDEX ?? 0) + Number(process.env.PT_OFF ?? 0);
const t: any = any.extend({
  __servers: [async ({}, run: any) => { const s = await TestServer.create(A, PORT), h = await TestServer.createHTTPS(A, PORT + 1); s.enableHTTPCache(path.join(A, 'cached')); h.enableHTTPCache(path.join(A, 'cached')); await run({ s, h }); await s.stop(); await h.stop(); }, { scope: 'worker' }],
  server: async ({ __servers }: any, run: any) => { __servers.s.reset(); await run(__servers.s); },
  httpsServer: async ({ __servers }: any, run: any) => { __servers.h.reset(); await run(__servers.h); },
  asset: async ({}, run: any) => run((p: string) => path.join(A, ...p.split('/'))),
  ...Object.fromEntries(Object.entries({ isAndroid: false, isElectron: false, isBidi: false, mode: 'default', platform: 'linux', isWindows: false, isLinux: true, isMac: false, isFrozenWebkit: false, isHeadlessShell: false, browserMajorVersion: 156, electronMajorVersion: 0, browserVersion: '156.0.8078.47', toImpl: undefined, rewriteAndroidLoopbackURL: undefined, macVersion: 0, nodeVersion: { major: 22 }, loopback: undefined, ...(process.env.PT_BW ? { channel: undefined, trace: 'off', video: 'off' } : {}) }).map(([k, v]) => [k, async ({}, run: any) => run(v)])),
});
// Missing runner calls are filled in, so these files measure page behavior and not the runner gaps.
if (process.env.PT_BW) { const fsx = require('node:fs'); const O = process.env.PT_OUT!, F = process.env.PT_FILE!; const done = new Set((fsx.existsSync(O) ? fsx.readFileSync(O, 'utf8') : '').split('\n').filter(Boolean).map((l: string) => JSON.parse(l)).filter((d: any) => d.f === F).map((d: any) => d.t));
  const put = (t: string, s: string, e?: any) => fsx.appendFileSync(O, JSON.stringify({ f: F, t, s, e: e && String(e.message ?? e).slice(0, 200) }) + '\n');
  const wrap = (f: any, body = false) => (...a: any[]) => { a = a.filter((x, i) => !(i === 1 && a.length === 3 && typeof x === 'object')); const fn = a[1]; if (body && typeof a[0] === 'string' && typeof fn === 'function') { const t = a[0]; if (done.has(t)) return f === T0 ? t0skip(t, fn) : f(...a); const w: any = async (...z: any[]) => { put(t, 'start'); try { const v = await fn(...z); put(t, 'pass'); return v; } catch (e) { put(t, 'fail', e); throw e; } }; const m = /^async\s*(?:function[^(]*)?\(\s*\{([^{}]*)\}/.exec(fn.toString()); const names = (m?.[1] ?? '').split(',').map((x: string) => x.trim().split(':')[0].trim()).filter(Boolean).join(', '); a[1] = new Function('w', `return async ({ ${names} }, info) => w({ ${names} }, info)`)(w); } return f(...a); }; const T0 = t, t0skip = t.skip; const d = t.describe;
  const r: any = Object.assign(wrap(t, true), t); r.skip = wrap(t.skip); r.only = wrap(t.only); r.fixme = r.skip; r.fail = (...a: any[]) => typeof a[0] === 'string' ? r.skip(...a) : r.skip(...a); r.slow = () => {}; r.info = () => ({ annotations: [], setTimeout() {}, project: {}, outputPath: (x: string) => path.join('/tmp', x) }); r.describe = Object.assign(wrap(d), d); (globalThis as any).__t = r; }
export const test = (globalThis as any).__t ?? t; export const expect: any = baseExpect.extend ? baseExpect.extend({}) : baseExpect;
