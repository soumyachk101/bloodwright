import { createHash } from 'node:crypto';
import { relative, sep } from 'node:path';
import { withLocation } from './runner-location.js';

const sha1 = text => createHash('sha1').update(text).digest('hex');
const posix = path => path.split(sep).join('/');
const isSkipping = ({ type }) => type === 'skip' || type === 'fixme';

/** A project, file or describe block in the tree that reporters receive. */
export class Suite {
  #type;
  #entries = [];
  #project;
  constructor(title, type, { location, project, mode } = {}) {
    this.title = title;
    this.#type = type;
    this.location = location;
    this.#project = project;
    /** How the tests inside are split over workers: undefined, 'default', 'parallel' or 'serial'. */
    Object.defineProperties(this, { mode: { value: mode, writable: true }, hasAllHooks: { value: false, writable: true } });
  }
  get type() { return this.#type; }
  get suites() { return this.#entries.filter(entry => entry instanceof Suite); }
  get tests() { return this.#entries.filter(entry => entry instanceof TestCase); }
  entries() { return this.#entries; }
  project() { return this.#project ?? this.parent?.project(); }
  allTests() { return this.#entries.flatMap(entry => entry instanceof Suite ? entry.allTests() : [entry]); }
  titlePath() {
    const path = this.parent?.titlePath() ?? [];
    return this.title || this.#type !== 'describe' ? [...path, this.title] : path;
  }

  add(entry, first = false) {
    entry.parent = this;
    if (first) this.#entries.unshift(entry);
    else this.#entries.push(entry);
    return entry;
  }
  sort(compare) { this.#entries.sort(compare); }
  detach(entry) {
    const index = this.#entries.indexOf(entry);
    if (index !== -1) this.#entries.splice(index, 1);
    if (!this.#entries.length) this.parent?.detach(this);
  }
  /** Keeps the tests that `filter` accepts and the suites that still have one. */
  keep(filter) {
    this.#entries = this.#entries.filter(entry => entry instanceof Suite ? entry.keep(filter) : filter(entry));
    return this.#entries.length > 0;
  }
}

/** A declared test in one project, with a result for each time it ran. */
export class TestCase {
  type = 'test';
  results = [];
  expectedStatus = 'passed';
  constructor(entry, { id, project, repeatEachIndex, tags }) {
    const { groups, location, title, annotations } = entry;
    const configuration = Object.assign({}, ...groups.map(group => group.configuration));
    const retryRules = configuration.retries === undefined ? project.retries : normalizeRetries(configuration.retries);
    this.id = id;
    this.title = title;
    this.location = location;
    this.annotations = [...annotations];
    this.tags = [...[...tags, entry.tagPath].join(' ').match(/@\S+/g) ?? [], ...entry.ownTags];
    this.retries = Math.max(0, ...retryRules.map(({ count }) => count));
    this.timeout = configuration.timeout ?? project.project.timeout;
    this.repeatEachIndex = repeatEachIndex;
    if (annotations.some(isSkipping)) this.expectedStatus = 'skipped';
    Object.defineProperties(this, { entry: { value: entry }, retryRules: { value: retryRules },
      planAnnotations: { value: [] }, locks: { value: entry.locks } });
  }
  titlePath() { return [...this.parent.titlePath(), this.title]; }
  outcome() {
    const counts = { interrupted: 0, skipped: 0, unfinished: 0, expected: 0, unexpected: 0 };
    for (const { status } of this.results) {
      if (status === 'interrupted') counts.interrupted++;
      else if (status === 'skipped') counts[this.expectedStatus === 'skipped' ? 'skipped' : 'unfinished']++;
      else counts[status === this.expectedStatus ? 'expected' : 'unexpected']++;
    }
    if (!counts.expected && !counts.unexpected) return 'skipped';
    if (!counts.unexpected) return 'expected';
    return counts.expected || counts.skipped ? 'flaky' : 'unexpected';
  }
  ok() { return this.outcome() !== 'unexpected'; }

  begin() {
    const result = { retry: this.results.length, parallelIndex: -1, workerIndex: -1, duration: 0, startTime: new Date(), stdout: [], stderr: [],
      attachments: [], status: 'skipped', steps: [], errors: [], annotations: [] };
    this.results.push(result);
    return result;
  }
  annotate(annotation) {
    this.annotations.push(annotation);
    this.planAnnotations.push(annotation);
    if (isSkipping(annotation)) this.expectedStatus = 'skipped';
    else if (annotation.type === 'fail' && this.expectedStatus !== 'skipped') this.expectedStatus = 'failed';
  }
}

export function normalizeRetries(retries) {
  const rules = [typeof retries === 'number' ? { count: retries } : retries].flat();
  for (const rule of rules) {
    if (!Number.isSafeInteger(rule?.count) || rule.count < 0) throw new Error('Retries must be a non-negative integer');
  }
  return rules;
}

/** The suite of `project` with the collected tests `cases`, each once per repetition. */
export function projectSuite(project, cases, { rootDir, tags, splitFiles = false, repeatEach = 1 }) {
  const root = new Suite(project.project.name, 'project', { project: project.project, mode: project.fullyParallel ? 'parallel' : undefined });
  const byFile = Map.groupBy(cases, entry => entry.file);
  for (const [file, entries] of byFile) {
    const fileId = sha1(posix(relative(project.project.testDir, file))).slice(0, 20);
    for (let repeatEachIndex = 0; repeatEachIndex < repeatEach; repeatEachIndex++) {
      const suites = new Map();
      for (const entry of entries) {
        let parent = root;
        for (const group of entry.groups) {
          if (!suites.has(group)) {
            const { mode } = group.configuration;
            const suite = new Suite(group.title, group.isRoot ? 'file' : 'describe', { location: group.location,
              mode: mode ?? (group.isRoot && splitFiles && !group.wholeFile ? 'parallel' : undefined) });
            suite.hasAllHooks = group.hooks.beforeAll.length > 0 || group.hooks.afterAll.length > 0;
            suites.set(group, parent.add(suite));
          }
          parent = suites.get(group);
        }
        const expression = ['[project=' + project.id + ']' + posix(relative(rootDir, file)), ...entry.titlePath.slice(1)].join('\x1e')
          + (repeatEachIndex ? ' (repeat:' + repeatEachIndex + ')' : '');
        const id = fileId + '-' + sha1(expression).slice(0, 20);
        parent.add(new TestCase(entry, { id, project, repeatEachIndex, tags }));
      }
    }
  }
  return root;
}

/** Numbers that identify the worker fixtures of each test. Tests share a worker only when theirs are the same. */
const identities = new WeakMap();
let lastIdentity = 0;
function identity(value) {
  if (!identities.has(value)) identities.set(value, ++lastIdentity);
  return identities.get(value);
}
function fixtureSetups({ setup, inherited }) {
  return [identity(setup), ...(inherited ? fixtureSetups(inherited) : [])];
}
function workerKey(project, test) {
  const { fixtures, groups } = test.entry;
  const options = new Map(groups.flatMap(group => [...group.fixtureOptions]));
  const own = [...fixtures].filter(([, { scope }]) => scope === 'worker').map(([name, definition]) =>
    [name, fixtureSetups(definition), options.has(definition.optionKey) ? identity(options.get(definition.optionKey)) : 0]);
  return JSON.stringify([project.id, test.repeatEachIndex, own]);
}

/** Splits a project suite into jobs: tests of one file that must run in order in one worker. */
export function createJobs(project, suite, parallelism) {
  const workers = new Map();
  const upsert = (map, key, create) => map.get(key) ?? map.set(key, create()).get(key);
  for (const test of suite.allTests()) {
    const key = workerKey(project, test);
    const create = () => ({ project, key, file: test.entry.file, tests: [] });
    const files = upsert(workers, key, () => new Map());
    const file = upsert(files, test.entry.file, () => ({ general: create(), parallel: new Map(), withHooks: [] }));
    let isParallel = false, ordered, hasAllHooks = false;
    for (let { parent } = test; parent; { parent } = parent) {
      if (parent.mode === 'serial' || parent.mode === 'default') ordered = parent;
      isParallel ||= parent.mode === 'parallel';
      hasAllHooks ||= parent.hasAllHooks;
    }
    if (!isParallel) file.general.tests.push(test);
    else if (hasAllHooks && !ordered) file.withHooks.push(test);
    else upsert(file.parallel, ordered ?? test, create).tests.push(test);
  }
  const jobs = [];
  for (const files of workers.values()) {
    for (const { general, parallel, withHooks } of files.values()) {
      if (general.tests.length) jobs.push(general);
      jobs.push(...parallel.values());
      const size = Math.ceil(withHooks.length / parallelism);
      for (let start = 0; start < withHooks.length; start += size) jobs.push({ ...general, tests: withHooks.slice(start, start + size) });
    }
  }
  for (const job of jobs) job.locks = [...new Set(job.tests.flatMap(test => test.locks))];
  return jobs;
}

/** The jobs of one shard. Shards get equal numbers of the tests that are not skipped. */
export function shardJobs(jobs, { current, total }, weights = Array(total).fill(1)) {
  if (weights.length !== total) throw new Error('PWTEST_SHARD_WEIGHTS number of weights must match the shard total of ' + total);
  const sum = values => values.reduce((a, b) => a + b, 0);
  const active = jobs.map(({ tests }) => tests.filter(test => test.expectedStatus !== 'skipped').length);
  const sizes = active.some(Boolean) ? active : jobs.map(({ tests }) => tests.length);
  const count = sum(sizes), totalWeight = sum(weights);
  const shards = weights.map(weight => Math.floor(weight * count / totalWeight));
  for (let rest = count - sum(shards), index = 0; rest > 0; rest--, index++) shards[index % total]++;
  const from = sum(shards.slice(0, current - 1)), to = from + shards[current - 1];
  let position = 0;
  return jobs.filter((_, index) => {
    const at = sizes[index] ? position : Math.max(position - 1, 0);
    position += sizes[index];
    return at >= from && at < to;
  });
}

export function shuffleJobs(jobs, seed) {
  const keys = new Map(jobs.map(job => [job, sha1(seed + job.tests[0].id)]));
  return jobs.toSorted((a, b) => keys.get(a).localeCompare(keys.get(b)));
}

/** What a reporter's `preprocess()` can change. `fixed` holds the setup and teardown suites, which always run in full. */
export class TestPlan {
  #root;
  #fixed;
  #open = true;
  #skipsSharding = false;
  constructor(root, fixed) {
    this.#root = root;
    this.#fixed = fixed;
    for (const type of ['skip', 'fixme', 'fail']) this[type] = withLocation((location, target, description) => {
      this.#check(type, target);
      for (const test of target instanceof Suite ? target.allTests() : [target]) test.annotate({ type, description, location });
    });
  }
  #assertOpen(method) {
    if (!this.#open) throw new Error('TestRun.' + method + '() can only be called from Reporter.preprocess().');
  }
  #check(method, target) {
    this.#assertOpen(method);
    if (target === this.#root) throw new Error('TestRun.' + method + '() cannot be called on the root suite.');
    for (let suite = target; suite; suite = suite.parent) {
      if (this.#fixed.has(suite)) {
        throw new Error('TestRun.' + method + '() cannot be called on a setup or teardown project' + (target instanceof TestCase ? ' test' : '')
          + '; these always run in full.');
      }
    }
  }
  mode(suite) {
    this.#assertOpen('mode');
    for (let current = suite; current; current = current.parent) if (current.mode) return current.mode;
    return 'default';
  }
  exclude(target) {
    this.#check('exclude', target);
    target.parent.detach(target);
  }
  skipSharding() {
    this.#assertOpen('skipSharding');
    if (this.#skipsSharding) throw new Error("Multiple reporters called 'skipSharding'. Only one reporter may handle sharding.");
    this.#skipsSharding = true;
  }
  close() {
    this.#open = false;
    return { skipsSharding: this.#skipsSharding };
  }
}
