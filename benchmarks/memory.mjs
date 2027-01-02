import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdir, readFile } from 'node:fs/promises';

/**
 * PSS apportions shared pages; RSS counts them once per process; private is unshared
 * resident memory (USS). Committed sums VmData + VmStk: private writable address space,
 * resident or not. It is the closest per-process Linux analog to Windows commit charge.
 * @typedef {{ pssMiB: number, rssMiB: number, privateMiB: number, committedMiB: number, processCount: number }} Memory
 */

/** @param {unknown} error */
function disappeared(error) {
  return error instanceof Error && 'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ESRCH');
}

/** @param {number} pid @param {string} file */
async function readProcess(pid, file) {
  try {
    return await readFile(`/proc/${pid}/${file}`, 'utf8');
  } catch (error) {
    if (!disappeared(error)) throw error;
  }
}

/** @param {string} text @param {string} name */
function field(text, name) {
  const match = new RegExp(`^${name}:\\s+(\\d+) kB$`, 'm').exec(text);
  return match ? Number(match[1]) : undefined;
}

/** @param {Memory} a @param {Memory} b @returns {Memory} */
export function maxMemory(a, b) {
  return {
    pssMiB: Math.max(a.pssMiB, b.pssMiB), rssMiB: Math.max(a.rssMiB, b.rssMiB),
    privateMiB: Math.max(a.privateMiB, b.privateMiB), committedMiB: Math.max(a.committedMiB, b.committedMiB),
    processCount: Math.max(a.processCount, b.processCount),
  };
}

export async function processChildren() {
  if (process.platform !== 'linux') throw new Error('Memory sampling requires Linux /proc');
  /** @type {Map<number, number[]>} */
  const children = new Map();
  await Promise.all((await readdir('/proc')).filter(name => /^\d+$/.test(name)).map(async name => {
    const pid = Number(name);
    const stat = await readProcess(pid, 'stat');
    if (stat === undefined) return;
    // The parenthesized command can itself contain spaces or closing parentheses.
    const parent = Number(stat.slice(stat.lastIndexOf(') ') + 2).split(' ', 2)[1]);
    const siblings = children.get(parent);
    if (siblings) siblings.push(pid);
    else children.set(parent, [pid]);
  }));
  return children;
}

/**
 * @param {number} rootPid
 * @param {Map<number, number[]>} [children]
 * @returns {Promise<Memory>}
 */
export async function sampleMemory(rootPid, children) {
  if (!Number.isSafeInteger(rootPid) || rootPid < 1) throw new Error('Expected a positive root PID');
  children ??= await processChildren();
  const pids = new Set([rootPid]);
  for (const pid of pids) {
    for (const child of children.get(pid) ?? []) pids.add(child);
  }
  let pssKiB = 0;
  let rssKiB = 0;
  let privateKiB = 0;
  let committedKiB = 0;
  let processCount = 0;
  await Promise.all([...pids].map(async pid => {
    const [rollup, status] = await Promise.all([readProcess(pid, 'smaps_rollup'), readProcess(pid, 'status')]);
    if (rollup === undefined || status === undefined) return;
    const pss = field(rollup, 'Pss');
    const rss = field(rollup, 'Rss');
    const privateClean = field(rollup, 'Private_Clean');
    const privateDirty = field(rollup, 'Private_Dirty');
    if ([pss, rss, privateClean, privateDirty].includes(undefined)) {
      throw new Error(`Missing PSS, RSS or private memory for PID ${pid}`);
    }
    // Kernel threads and zombies report no VmData.
    committedKiB += (field(status, 'VmData') ?? 0) + (field(status, 'VmStk') ?? 0);
    pssKiB += Number(pss);
    rssKiB += Number(rss);
    privateKiB += Number(privateClean) + Number(privateDirty);
    processCount++;
  }));
  return {
    pssMiB: pssKiB / 1024, rssMiB: rssKiB / 1024, privateMiB: privateKiB / 1024,
    committedMiB: committedKiB / 1024, processCount,
  };
}

// Adopts processes that detach from the one that started them, so that sampling still finds them.
const subreaper = `
import ctypes, os, subprocess, sys
libc = ctypes.CDLL(None, use_errno=True)
if libc.prctl(36, 1, 0, 0, 0):
    raise OSError(ctypes.get_errno(), "PR_SET_CHILD_SUBREAPER")
worker = subprocess.Popen(sys.argv[1:], env={**os.environ, "BENCH_SUBREAPER": str(os.getpid())})
while True:
    pid, status = os.waitpid(-1, 0)
    if pid == worker.pid:
        sys.exit(os.waitstatus_to_exitcode(status))
`;

/** Runs `main` in a copy of this process whose parent adopts detached descendants. @param {() => Promise<void>} main */
export async function underSubreaper(main) {
  if (process.env.BENCH_SUBREAPER) return main();
  const child = spawn('python3', ['-c', subreaper, process.execPath, ...process.argv.slice(1)], { stdio: 'inherit' });
  const [code, signal] = await once(child, 'exit');
  if (signal) throw new Error('Benchmark interrupted: ' + signal);
  process.exitCode = code;
}
