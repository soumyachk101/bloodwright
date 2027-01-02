import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';

// Freezes the process that writes localStorage for `ms`, as on a slow machine, so a close that does not wait for it loses data.
export async function pauseStorage(profile, ms = 400) {
  if (process.platform !== 'linux') return;
  const pids = (await readdir('/proc')).filter(name => /^\d+$/.test(name));
  const matches = await Promise.all(pids.map(async pid => {
    const cmdline = await readFile('/proc/' + pid + '/cmdline', 'utf8').catch(() => '');
    return cmdline.includes('storage.mojom.StorageService') && cmdline.includes('--user-data-dir=' + profile);
  }));
  const found = pids.filter((_, i) => matches[i]).map(Number);
  assert.equal(found.length, 1, 'expected one storage process for ' + profile);
  process.kill(found[0], 'SIGSTOP');
  setTimeout(() => {
    try {
      process.kill(found[0], 'SIGCONT');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }, ms);
}
