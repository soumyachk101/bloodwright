// Adapted from gitCommitInfoPlugin.ts of Playwright 1.66.1 (https://github.com/microsoft/playwright).
// Copyright (c) Microsoft Corporation. Licensed under the Apache License, Version 2.0.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const separator = '---786eec917292---';
const diffLimit = 100_000;
const print = (...args) => console.log('GitCommitInfo:', ...args);

/** The trimmed output of a git command, or undefined when it fails. */
function git(cwd, ...args) {
  return new Promise(done => {
    execFile('git', ['-c', 'credential.interactive=false', ...args], {
      cwd, timeout: 3000, maxBuffer: Infinity, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }, (error, stdout) => {
      if (error?.killed) print('timeout of 3000ms exceeded while running "git ' + args.join(' ') + '"');
      done(error ? undefined : stdout.trim());
    });
  });
}

async function ciInfo(env) {
  if (env.GITHUB_ACTIONS) {
    const repository = env.GITHUB_SERVER_URL + '/' + env.GITHUB_REPOSITORY;
    let pr;
    try {
      const { pull_request: { title, number, base } } = JSON.parse(await readFile(env.GITHUB_EVENT_PATH, 'utf8'));
      pr = { title, number, baseHash: base.sha };
    } catch { /* not a pull request */ }
    return {
      commitHref: repository + '/commit/' + env.GITHUB_SHA,
      commitHash: env.GITHUB_SHA,
      prHref: pr && repository + '/pull/' + pr.number,
      prTitle: pr?.title,
      prBaseHash: pr?.baseHash,
      buildHref: repository + '/actions/runs/' + env.GITHUB_RUN_ID,
    };
  }
  if (env.GITLAB_CI) {
    return { commitHref: env.CI_PROJECT_URL + '/-/commit/' + env.CI_COMMIT_SHA, commitHash: env.CI_COMMIT_SHA, buildHref: env.CI_JOB_URL,
      branch: env.CI_COMMIT_REF_NAME };
  }
  if (env.JENKINS_URL && env.BUILD_URL) return { commitHref: env.BUILD_URL, commitHash: env.GIT_COMMIT, branch: env.GIT_BRANCH };
}

async function commitInfo(cwd) {
  const log = await git(cwd, 'log', '-1', '--pretty=format:' + ['%H', '%h', '%s', '%B', '%an', '%ae', '%at', '%cn', '%ce', '%ct'].join(separator));
  if (!log) return;
  const branch = await git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD') ?? '';
  const [hash, shortHash, subject, body, authorName, authorEmail, authorTime, name, email, time] = log.split(separator);
  return { shortHash, hash, subject, body, author: { name: authorName, email: authorEmail, time: authorTime * 1000 },
    committer: { name, email, time: time * 1000 }, branch };
}

async function diff(cwd, ci) {
  if (ci?.prBaseHash) {
    if (await git(cwd, 'cat-file', '-e', ci.prBaseHash + '^{commit}') === undefined) {
      const isShallow = await git(cwd, 'rev-parse', '--is-shallow-repository') === 'true';
      await git(cwd, 'fetch', 'origin', ci.prBaseHash, '--no-auto-maintenance', '--no-auto-gc', '--no-tags', '--no-recurse-submodules',
        ...isShallow ? ['--depth=1'] : []);
    }
    const changes = await git(cwd, 'diff', ci.prBaseHash, 'HEAD');
    if (changes) return changes.slice(0, diffLimit);
  }
  if (ci) return;
  const uncommitted = await git(cwd, 'diff');
  if (uncommitted === undefined) return;
  return (uncommitted || await git(cwd, 'diff', 'HEAD~1'))?.slice(0, diffLimit);
}

/** Adds what `captureGitInfo` asks for to `metadata`. On CI, Playwright captures it by default. */
export async function addGitInfo(metadata, { commit, diff: wantsDiff } = {}, cwd) {
  const ci = await ciInfo(process.env);
  if (!metadata.ci && ci) metadata.ci = ci;
  if (commit ?? ci) {
    const info = await commitInfo(cwd);
    if (info) metadata.gitCommit = info;
  }
  if (wantsDiff ?? ci) {
    const changes = await diff(cwd, ci);
    if (changes) metadata.gitDiff = changes;
  }
}

/** The paths of the files that differ from `base`, and of the untracked ones. */
export async function changedFiles(base, folder) {
  const list = (args, separator) => new Promise((done, fail) => execFile('git', args, { cwd: folder, maxBuffer: 1 << 30 }, (error, stdout, stderr) => {
    if (!error) return done(stdout.split(separator).filter(Boolean));
    fail(Object.assign(new Error(['Cannot detect changed files for --only-changed mode:', 'git ' + args.join(' '), '', stdout, stderr].join('\n')), { stderr }));
  }));
  const untracked = await list(['ls-files', '--others', '--exclude-standard', '-z'], '\0');
  const [root] = await list(['rev-parse', '--show-toplevel'], '\n');
  const changed = await list(['diff', base, '--name-only', '-z'], '\0').catch(async error => {
    if (error.stderr.includes('unknown revision') && (await list(['rev-parse', '--is-shallow-repository'], '\n'))[0] === 'true') {
      throw new Error("The repository is a shallow clone and does not have '" + base + "' available locally.\n"
        + 'Note that GitHub Actions checkout is shallow by default: https://github.com/actions/checkout');
    }
    throw error;
  });
  return [...untracked.map(file => join(folder, file)), ...changed.map(file => join(root, file))];
}
