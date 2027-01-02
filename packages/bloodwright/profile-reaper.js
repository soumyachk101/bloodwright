import { execFile } from 'node:child_process';
import { readdir, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { linuxGroupHasLiveProcesses, trackedProfileEnv } from './launcher.js';

const exec = promisify(execFile);

export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'EPERM') return true;
    if (error.code !== 'ESRCH') throw error;
    return false;
  }
}

export async function deadDirectories(dir, owners) {
  const stale = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const pid = owners.exec(entry.name)?.[1];
    if (entry.isDirectory() && pid && !processAlive(Number(pid))) {
      stale.push(join(dir, entry.name));
    }
  }
  return stale;
}

export async function removeDirectories(paths) {
  for (const path of paths) await rm(path, { recursive: true, force: true, maxRetries: 3 });
}

async function readProcessFile(pid, name) {
  return readFile('/proc/' + pid + '/' + name, 'utf8').catch(error => {
    if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    return '';
  });
}

async function ownedProfileGroup(pid, profileArg) {
  const env = await readProcessFile(pid, 'environ');
  if (!env.split('\0').includes(trackedProfileEnv + '=' + profileArg.slice('--user-data-dir='.length))) return;
  const stat = await readProcessFile(pid, 'stat');
  const [, , group, session] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  // A detached browser and its children run in a dedicated session.
  if (group === session && Number(group) > 1) return Number(group);
}

async function chromiumProfilesInUse(profiles, ownedGroups, signaledGroups, signal) {
  const inUse = new Set();
  if (process.platform === 'darwin') {
    const { stdout } = await exec('/bin/ps', ['-wwax', '-o', 'command='], { maxBuffer: 16 * 1024 * 1024 });
    for (const [arg, profile] of profiles) {
      const escaped = arg.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
      if (new RegExp('(?:^|[^\\S\\n])' + escaped + '(?=[^\\S\\n]|$)', 'm').test(stdout)) inUse.add(profile);
    }
    return inUse;
  }
  const pids = (await readdir('/proc')).filter(name => /^\d+$/.test(name));
  const seenGroups = new Set();
  for (let i = 0; i < pids.length; i += 64) {
    await Promise.all(pids.slice(i, i + 64).map(async pid => {
      const arg = (await readProcessFile(pid, 'cmdline')).split('\0').find(value => profiles.has(value));
      if (!arg) return;
      const profile = profiles.get(arg);
      inUse.add(profile);
      const group = await ownedProfileGroup(pid, arg);
      if (!group) return;
      seenGroups.add(group);
      ownedGroups.set(group, profile);
    }));
  }
  for (const [group, profile] of ownedGroups) {
    if (!seenGroups.has(group) && !await linuxGroupHasLiveProcesses(group)) {
      ownedGroups.delete(group);
      continue;
    }
    inUse.add(profile);
    if (!signal) continue;
    try {
      process.kill(-group, signal);
      signaledGroups.add(group);
    } catch (error) {
      if (!['ESRCH', 'EPERM'].includes(error.code)) throw error;
    }
  }
  return inUse;
}

export async function reapZombieProfiles(profileDir, { signal } = {}) {
  signal?.throwIfAborted();
  const stale = await deadDirectories(resolve(profileDir), /^chromium-(\d+)-[\da-z]{6}$/i).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  const signaledGroups = new Set();
  const ownedGroups = new Map();
  let unused = stale;
  if (stale.length && ['linux', 'darwin'].includes(process.platform)) {
    // Give the pipe time to close before stopping owned browsers that did not exit.
    // Never remove a profile while another process is still using it.
    const profiles = new Map(stale.map(path => ['--user-data-dir=' + join(path, 'profile'), path]));
    const started = performance.now();
    let terminated = false;
    let killed = false;
    let inUse = await chromiumProfilesInUse(profiles, ownedGroups, signaledGroups);
    while (inUse.size && performance.now() - started < 4_000) {
      await delay(50, undefined, { signal });
      const elapsed = performance.now() - started;
      if (!terminated && elapsed >= 500) {
        terminated = true;
        inUse = await chromiumProfilesInUse(profiles, ownedGroups, signaledGroups, 'SIGTERM');
      } else if (!killed && elapsed >= 2_000) {
        killed = true;
        inUse = await chromiumProfilesInUse(profiles, ownedGroups, signaledGroups, 'SIGKILL');
      } else {
        inUse = await chromiumProfilesInUse(profiles, ownedGroups, signaledGroups);
      }
    }
    unused = stale.filter(path => !inUse.has(path));
  }
  signal?.throwIfAborted();
  await removeDirectories(unused);
  const zombiesReaped = [...signaledGroups].filter(group => !ownedGroups.has(group)).length;
  return { zombiesReaped, profilesCleaned: unused.length };
}
