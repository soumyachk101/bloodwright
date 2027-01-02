const exclusive = '-exclusive-';

const matchingRetries = (rules, errors) => Math.max(0, ...rules
  .filter(({ condition }) => !condition || errors.some(({ message }) => condition.test(message ?? ''))).map(({ count }) => count));

/** The suites around `test`, innermost first. */
function* suitesOf(test) {
  for (let { parent } = test; parent; { parent } = parent) yield parent;
}

/** Sorts tests of one file as they are declared there, the order in which a worker runs them. */
function inFileOrder(tests) {
  const order = new Map([...suitesOf(tests[0])].find(suite => suite.type === 'file').allTests().map((test, index) => [test, index]));
  return tests.sort((a, b) => order.get(a) - order.get(b));
}

/** One job in one worker: turns the worker's messages into results, and decides what has to run again. */
class JobRun {
  #state;
  #ignoresMaxFailures;
  #onMaxFailures;
  #remaining;
  #running = new Map();
  #failed = new Set();
  #notRetriable = new Set();
  /** Results of tests that lost the browser they shared. Each runs again in a worker with a browser of its own. */
  #lost = new Map();

  constructor(job, state, onMaxFailures) {
    this.job = job;
    this.#state = state;
    this.#ignoresMaxFailures = !onMaxFailures;
    this.#onMaxFailures = onMaxFailures;
    this.#remaining = new Map(job.tests.map(test => [test.id, test]));
  }

  #isStopped() { return !this.#ignoresMaxFailures && this.#state.hasMaxFailures(); }

  begin({ testId, startTime }, { workerIndex, parallelIndex }) {
    const test = this.#remaining.get(testId);
    if (!test) return;
    const isResumed = Boolean(this.job.begun?.has(testId));
    const result = Object.assign(this.#open(test), { workerIndex, parallelIndex, startTime: new Date(startTime) });
    this.#running.set(testId, { test, result, steps: new Map() });
    this.current = { test, result };
    if (!isResumed) this.#state.reporter.onTestBegin(test, result);
  }

  /** The result to fill in: a new one, or the one that an ended browser left open. */
  #open(test) {
    const begun = this.job.begun?.get(test.id);
    if (!begun) return test.begin();
    this.job.begun.delete(test.id);
    test.results.push(begun);
    return begun;
  }

  stepBegin({ testId, stepId, parentStepId, title, subtitle, category, location, params, wallTime }) {
    const running = this.#running.get(testId);
    if (!running) return;
    const { test, result, steps } = running;
    const parent = steps.get(parentStepId);
    const step = { title, subtitle, titlePath: () => [...parent?.titlePath() ?? [], title], parent, category, params, startTime: new Date(wallTime),
      duration: -1, steps: [], attachments: [], annotations: [], location };
    steps.set(stepId, step);
    (parent ?? result).steps.push(step);
    this.#state.reporter.onStepBegin(test, result, step);
  }

  stepEnd({ testId, stepId, wallTime, error, annotations }) {
    const { test, result, steps } = this.#running.get(testId) ?? {};
    const step = steps?.get(stepId);
    if (!step) return;
    Object.assign(step, { duration: wallTime - step.startTime, annotations }, error && { error });
    steps.delete(stepId);
    this.#state.reporter.onStepEnd(test, result, step);
  }

  attach({ testId, stepId, attachment }) {
    const running = this.#running.get(testId);
    running?.result.attachments.push(attachment);
    running?.steps.get(stepId)?.attachments.push(attachment);
  }

  /** What a worker printed belongs to the test that runs in it. */
  print(stream, chunk) {
    const { test, result } = this.current ?? {};
    result?.[stream].push(chunk);
    this.#state.reporter[stream === 'stdout' ? 'onStdOut' : 'onStdErr'](chunk, test, result);
  }

  end({ testId, duration, status, expectedStatus, errors, annotations, timeout, attachments, canRetry }, { lostBrowser }) {
    const running = this.#running.get(testId);
    if (!running) return;
    if (this.#isStopped()) [status, errors] = ['interrupted', []];
    this.#running.delete(testId);
    const { test, result } = running;
    // Another test can have ended the browser. A serial suite can only run again as a whole, which its retries decide.
    if (lostBrowser && !['passed', 'skipped', 'interrupted'].includes(status) && ![...suitesOf(test)].some(suite => suite.mode === 'serial')) {
      test.results.pop();
      this.#lost.set(testId, Object.assign(result, { steps: [], attachments: [] }));
      this.current = undefined;
      return;
    }
    this.#remaining.delete(testId);
    Object.assign(result, { duration, status, errors, error: errors[0], annotations });
    result.attachments.push(...attachments);
    Object.assign(test, { annotations: [...annotations], expectedStatus, timeout });
    if (status !== 'skipped' && status !== expectedStatus) this.#failed.add(test);
    if (!canRetry) {
      this.#notRetriable.add(test);
      for (const suite of suitesOf(test)) if (suite.mode === 'serial') this.#notRetriable.add(suite);
    }
    this.#report(test, result);
    this.current = undefined;
  }

  #report(test, result) {
    const state = this.#state;
    if (result.status !== test.expectedStatus) test.retries = matchingRetries(test.retryRules, result.errors);
    state.reporter.onTestEnd(test, result);
    const wasStopped = this.#isStopped();
    if (test.outcome() === 'unexpected' && test.results.length > test.retries) state.failedCount++;
    if (!wasStopped && this.#isStopped()) {
      this.#onMaxFailures();
      state.reporter.onError({ message: 'Testing stopped early after ' + state.maxFailures + ' maximum allowed failures.' });
    }
  }

  #failWith(test, errors) {
    const running = this.#running.get(test.id);
    const isResumed = Boolean(this.job.begun?.has(test.id));
    const result = running?.result ?? this.#open(test);
    if (!running && !isResumed) this.#state.reporter.onTestBegin(test, result);
    this.#running.delete(test.id);
    Object.assign(result, { errors: [...errors], error: errors[0], status: errors.length ? 'failed' : 'skipped' });
    this.#report(test, result);
    this.#failed.add(test);
  }

  /** Ends tests that the worker did not run. The first gets `errors` and the others count as not run. */
  #skip(ids, errors = []) {
    for (const [id, test] of this.#remaining) {
      if (!ids.has(id)) continue;
      if (!this.#isStopped()) {
        this.#failWith(test, errors);
        errors = [];
      }
      this.#remaining.delete(id);
    }
    for (const error of errors) this.#state.addError(error);
  }

  /** Ends the running test when the run stops before its worker could. */
  interrupt() {
    for (const { test, result } of this.#running.values()) {
      Object.assign(result, { status: 'interrupted', duration: Date.now() - result.startTime });
      this.#state.reporter.onTestEnd(test, result);
    }
    this.#running.clear();
    this.#remaining.clear();
  }

  /** What is left to do after the worker finished the job: nothing, or tests for a fresh worker. */
  finish({ errors = [], failedSetup = [], exitError, isStopped = false }) {
    if (this.#lost.size) {
      const tests = inFileOrder([...this.#remaining.values()]);
      return { didFail: true, next: { ...this.job, key: this.job.key + ' alone', isAlone: true, tests, begun: this.#lost } };
    }
    if (!this.#remaining.size && !this.#failed.size && !errors.length && !exitError && !isStopped) return { didFail: false };
    if (errors.length) this.#skip(new Set(this.#remaining.keys()), errors);
    this.#skip(new Set(failedSetup));
    if (exitError) this.#skip(this.current ? new Set([this.current.test.id]) : new Set(this.#remaining.keys()), [exitError]);
    const candidates = new Set(), serialRetries = new Map();
    for (const test of this.#failed) {
      if (this.#notRetriable.has(test)) continue;
      candidates.add(test);
      const serial = [...suitesOf(test)].findLast(suite => suite.mode === 'serial');
      if (serial && !this.#notRetriable.has(serial)) serialRetries.set(serial, Math.max(serialRetries.get(serial) ?? 0, test.retries));
    }
    this.#skip(new Set([...this.#remaining.values()].filter(test => [...suitesOf(test)].some(suite => serialRetries.has(suite))).map(({ id }) => id)));
    for (const [suite, retries] of serialRetries) {
      for (const test of suite.allTests()) {
        test.retries = retries;
        candidates.add(test);
      }
    }
    const retries = [...candidates].filter(test => test.results.length <= test.retries);
    const { retryStrategy } = this.#state;
    const isImmediate = retryStrategy === 'immediate';
    const remaining = [...this.#remaining.values(), ...isImmediate ? retries : []];
    return {
      didFail: true,
      next: remaining.length ? { ...this.job, tests: inFileOrder(remaining) } : undefined,
      deferred: !isImmediate && retries.length ? { ...this.job, tests: inFileOrder(retries),
        locks: retryStrategy === 'isolated' ? [...new Set([...this.job.locks, exclusive])] : this.job.locks } : undefined,
    };
  }

  /** Reports a job in which every test is skipped, without a worker. */
  skipsAll() {
    if (this.#isStopped() || !this.job.tests.every(test => test.expectedStatus === 'skipped')) return false;
    for (const test of this.job.tests) {
      const result = test.begin();
      this.#state.reporter.onTestBegin(test, result);
      result.annotations = [...test.annotations];
      this.#report(test, result);
    }
    return true;
  }
}

/** Runs jobs in up to `slots` workers at a time. After a failure the rest of a job continues in a fresh worker, as in Playwright. */
export class Dispatcher {
  #slots;
  #state;
  #createWorker;
  #queue = [];
  #demand = new Map();
  #finished = Promise.withResolvers();
  #stopping;
  #ignoresMaxFailures;
  /** Environment variables that the workers of a project set, by project. */
  producedEnv = new Map();

  constructor(slots, state, createWorker, { ignoresMaxFailures = false } = {}) {
    this.#slots = Array.from({ length: slots }, () => ({ worker: undefined, run: undefined }));
    this.#state = state;
    this.#createWorker = createWorker;
    this.#ignoresMaxFailures = ignoresMaxFailures;
  }

  async run(jobs) {
    this.#queue = [...jobs];
    for (const { key } of jobs) this.#count(key, 1);
    if (this.#state.stopReason || !this.#ignoresMaxFailures && this.#state.hasMaxFailures()) void this.stop();
    this.#schedule();
    await this.#finished.promise;
    await this.stop();
  }

  stop() {
    return this.#stopping ??= (async () => {
      // A worker that started after the stop has nothing to run.
      await Promise.all(this.#slots.map(slot => this.#retire(slot)));
      this.#schedule();
    })();
  }

  /** Reports what runs as interrupted without waiting for it. */
  abandon() {
    this.#stopping ??= Promise.resolve();
    for (const { run } of this.#slots) run?.interrupt();
    this.#finished.resolve();
  }

  #count(key, change) { this.#demand.set(key, (this.#demand.get(key) ?? 0) + change); }

  #nextJob() {
    const running = this.#slots.filter(({ run }) => run).map(({ run }) => run.job);
    const held = new Set(running.flatMap(({ locks }) => locks));
    if (held.has(exclusive)) return -1;
    return this.#queue.findIndex(({ locks, project }) => !(running.length && locks.includes(exclusive)) && !locks.some(lock => held.has(lock))
      && !(project.project.workers && running.filter(job => job.project === project).length >= project.project.workers));
  }

  #schedule() {
    while (!this.#stopping && this.#slots.some(({ run }) => !run)) {
      const index = this.#nextJob();
      if (index === -1) break;
      const [job] = this.#queue.splice(index, 1);
      const free = this.#slots.filter(({ run }) => !run);
      const slot = free.find(({ worker }) => worker?.key === job.key) ?? free.find(({ worker }) => !worker) ?? free[0];
      slot.run = new JobRun(job, this.#state, this.#ignoresMaxFailures ? undefined : () => { void this.stop(); });
      void this.#runJob(slot).catch(error => {
        this.#state.addError({ message: error.message, stack: error.stack });
      }).then(() => {
        slot.run = undefined;
        this.#schedule();
      });
    }
    if ((this.#stopping || !this.#queue.length) && this.#slots.every(({ run }) => !run)) this.#finished.resolve();
  }

  async #runJob(slot) {
    const { run } = slot;
    const { job } = run;
    if (run.skipsAll()) return this.#count(job.key, -1);
    if (slot.worker && slot.worker.key !== job.key) await this.#retire(slot);
    if (this.#stopping) return;
    slot.worker ??= Object.assign(this.#createWorker(job, this.#slots.indexOf(slot)), { key: job.key });
    const { worker } = slot;
    const { didFail, next, deferred } = run.finish(await worker.run(job, this.#listener(run, worker)));
    this.#count(job.key, -1);
    const workers = this.#slots.filter(other => other.worker?.key === job.key).length;
    if (!this.#stopping) {
      if (next) this.#queue.unshift(next);
      if (deferred) this.#queue.push(deferred);
      for (const { key } of [next, deferred].filter(Boolean)) this.#count(key, 1);
    }
    if (didFail || worker.lostBrowser || workers > this.#demand.get(job.key)) await this.#retire(slot);
  }

  #listener(run, worker) {
    return {
      testBegin: message => run.begin(message, worker),
      testEnd: message => run.end(message, worker),
      stepBegin: message => run.stepBegin(message),
      stepEnd: message => run.stepEnd(message),
      attach: message => run.attach(message),
      stdOut: ({ chunk }) => run.print('stdout', chunk),
      stdErr: ({ chunk }) => run.print('stderr', chunk),
    };
  }

  async #retire(slot) {
    const { worker } = slot;
    if (!worker) return;
    const { errors = [], env = {} } = await worker.stop();
    if (slot.worker === worker) slot.worker = undefined;
    else return;
    this.producedEnv.set(worker.project, { ...this.producedEnv.get(worker.project), ...env });
    for (const error of errors) this.#state.addError(error, { config: this.#state.fullConfig, project: worker.project.project,
      workerIndex: worker.workerIndex, parallelIndex: worker.parallelIndex });
  }
}
