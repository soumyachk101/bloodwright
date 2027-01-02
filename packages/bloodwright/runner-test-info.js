import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { basename, dirname, extname, join, normalize, parse, relative, resolve, sep } from 'node:path';
import { inspect } from 'node:util';
import { userFrames, withLocation } from './runner-location.js';
import { attach } from './runner-steps.js';

export class SkipTest extends Error {}
/** Ends the running test when the whole run stops. */
export class Interruption extends Error {}
export class TestTimeout extends Error { name = ''; }

/** Thrown after an error is already recorded, to leave the running phase. */
export const recorded = new Error('Recorded in testInfo.errors');

const pathLength = 60;
const sha1 = text => createHash('sha1').update(text).digest('hex');
const posix = path => path.split(sep).join('/');
const sanitize = text => text.replace(/[\x00-\x2C\x2E-\x2F\x3A-\x40\x5B-\x60\x7B-\x7F]+/g, '-');
const sanitizeStem = (path, extension) => sanitize(path.slice(0, path.length - extension.length)) + extension;
function shorten(text, length = 100) {
  if (text.length <= length) return text;
  const middle = '-' + sha1(text).slice(0, 5) + '-';
  const start = Math.floor((length - middle.length) / 2);
  return text.slice(0, start) + middle + text.slice(-(length - middle.length - start));
}

export function serializeError(error) {
  if (!(error instanceof Error)) return { value: inspect(error) };
  const message = (error.name ? error.name + ': ' : '') + error.message;
  return {
    message, stack: [message, ...userFrames(error.stack).map(frame => frame.replace(/^( +at )(?:async )?<anonymous> \((.*)\)$/, '$1$2'))].join('\n'),
    cause: error.cause instanceof Error ? serializeError(error.cause) : undefined,
  };
}

/** The description of a `skip()`, `fixme()`, `fail()` or `slow()` call, or undefined when its condition is false. */
export function modifierAnnotation(type, location, args) {
  if (args.length && !args[0]) return;
  return { type, description: args.length === 1 && typeof args[0] === 'string' ? args[0] : args[1], location };
}

let current;
export const currentTestInfo = () => current;
export function setCurrentTestInfo(info) { current = info; }

const snapshotTemplate = '{snapshotDir}/{testFileDir}/{testFileName}-snapshots/{arg}{-projectName}{-snapshotSuffix}{ext}';
const ariaTemplate = '{snapshotDir}/{testFileDir}/{testFileName}-snapshots/{arg}{ext}';

export class TestInfo {
  duration = 0;
  annotations = [];
  attachments = [];
  errors = [];
  status = 'passed';
  expectedStatus = 'passed';
  snapshotSuffix = process.platform;
  /** Whether a failure can be retried. Aborts and missing snapshots in the default mode cannot. */
  canRetry = true;
  /** Whether an error outside any awaited promise hit the test, after which its worker is not used again. */
  hasStrayError = false;
  /** The time budget of the test: its fixtures, `beforeEach` hooks and body. */
  #slot;
  #running;
  #tripled = false;
  #seen = new WeakSet();
  #requireFile;
  #configDir;
  #expect;
  #snapshotPathTemplate;
  #snapshotNames = [{ anonymous: 0, named: new Map() }, { anonymous: 0, named: new Map() }];

  constructor(entry, { config, projectIndex, workerIndex, parallelIndex, timeout }, { testId, tags, annotations, retry, repeatEachIndex }) {
    const { project, id, expect, snapshotPathTemplate } = config.projects[projectIndex];
    this.config = config.config;
    this.project = project;
    this.#configDir = config.configDir;
    this.#expect = expect;
    this.#snapshotPathTemplate = snapshotPathTemplate;
    this.#requireFile = entry.file;
    this.#slot = { timeout, elapsed: 0 };
    this.testId = testId;
    this.title = entry.title;
    this.titlePath = [...entry.titlePath];
    this.file = entry.location.file;
    this.line = entry.location.line;
    this.column = entry.location.column;
    this.tags = [...tags];
    this.locks = [...new Set(entry.locks)];
    this.fn = entry.body;
    this.retry = retry;
    this.repeatEachIndex = repeatEachIndex;
    this.workerIndex = workerIndex;
    this.parallelIndex = parallelIndex;
    const source = relative(project.testDir, entry.file).replace(/\.(spec|test)\.(js|ts|jsx|tsx|mjs|mts|cjs|cts)$/, '');
    this.outputDir = join(project.outputDir, [
      shorten(source.replaceAll(sep, '-') + '-' + sanitize(this.titlePath.slice(1).join(' ')), pathLength),
      ...(id ? [sanitize(id)] : []),
      ...(retry ? ['retry' + retry] : []),
      ...(repeatEachIndex ? ['repeat' + repeatEachIndex] : []),
    ].join('-'));
    this.snapshotDir = join(project.snapshotDir, relative(project.testDir, entry.file) + '-snapshots');
    for (const type of ['skip', 'fixme', 'fail', 'slow']) {
      this[type] = withLocation((location, ...args) => this.modify(type, location, args));
    }
    for (const annotation of annotations) this.annotate(annotation);
  }

  get error() { return this.errors[0]; }
  set error(error) {
    if (error === undefined) throw new Error('Cannot assign testInfo.error undefined value!');
    this.errors[0] = error;
  }

  get timeout() { return this.#slot.timeout; }
  set timeout(_) {}
  get slot() { return this.#slot; }

  /** Makes `deadline` the one that `setTimeout()` and `slow()` change, until the returned function runs. */
  enter(deadline) {
    const previous = this.#running;
    this.#running = deadline;
    return () => { this.#running = previous; };
  }

  setTimeout(timeout) {
    (this.#running?.slot ?? this.#slot).timeout = timeout;
    this.#running?.update();
  }

  /** Applies an annotation that was declared before the test ran. */
  annotate(annotation) {
    this.annotations.push(annotation);
    const { type } = annotation;
    if (type === 'skip' || type === 'fixme') this.expectedStatus = 'skipped';
    else if (type === 'fail' && this.expectedStatus !== 'skipped') this.expectedStatus = 'failed';
    else if (type === 'slow' && !this.#tripled) {
      this.#tripled = true;
      this.setTimeout((this.#running?.slot ?? this.#slot).timeout * 3);
    }
  }

  modify(type, location, args) {
    if (typeof args[1] === 'function') {
      throw new Error('test.' + type + '() inside a test takes a condition and a description, not a callback');
    }
    const annotation = modifierAnnotation(type, location, args);
    if (!annotation) return;
    this.annotate(annotation);
    if (type === 'skip' || type === 'fixme') throw new SkipTest('Test is skipped: ' + (annotation.description ?? ''));
  }

  abort(location, message) {
    this.canRetry = false;
    this.annotations.push({ type: 'abort', description: message, location });
    throw new Error('Test aborted' + (message ? ': ' + message : ''));
  }

  record(error) {
    if (error === recorded) return;
    if (error instanceof Interruption) {
      if (this.status === 'passed') this.status = 'interrupted';
      return;
    }
    if (error instanceof SkipTest) {
      if (this.status === 'passed') this.status = 'skipped';
      return;
    }
    if (error && typeof error === 'object') {
      if (this.#seen.has(error)) return;
      this.#seen.add(error);
    }
    if (this.status === 'passed' || this.status === 'skipped') this.status = error instanceof TestTimeout ? 'timedOut' : 'failed';
    this.errors.push(serializeError(error));
    if (Array.isArray(error?.errors)) for (const child of error.errors) this.record(child);
  }

  /** What failed so far, for the step that it ended. */
  get failure() { return this.errors.length ? Object.assign(new Error(this.errors[0].message ?? this.errors[0].value), this.errors[0]) : undefined; }

  isFailure() { return this.status !== 'skipped' && this.status !== this.expectedStatus; }

  attach = withLocation(async (location, name, options) => {
    const attachment = await attach(this, name, options);
    if (!this.steps) return this.addAttachment(attachment);
    const step = this.steps.begin({ title: 'Attach "' + name + '"', category: 'test.attach', location });
    this.addAttachment(attachment, step);
    step.end();
  });
  addAttachment(attachment, step) {
    Array.prototype.push.call(this.attachments, attachment);
    this.steps?.attach(attachment, step);
  }

  /** Sends the steps and attachments of this test to reporters as they happen. */
  reportSteps(steps) {
    this.steps = steps;
    Object.defineProperty(this, 'steps', { enumerable: false });
    Object.defineProperty(this.attachments, 'push', { enumerable: false, value: (...attachments) => {
      for (const attachment of attachments) this.addAttachment(attachment);
      return this.attachments.length;
    } });
  }

  outputPath(...segments) {
    const path = join(...segments);
    const output = resolve(this.outputDir, path);
    if (output !== this.outputDir && !output.startsWith(this.outputDir + sep)) {
      throw new Error('The outputPath is not allowed outside of the parent directory. Please fix the defined path.\n\n\toutputPath: ' + path);
    }
    mkdirSync(this.outputDir, { recursive: true });
    return output;
  }

  snapshotPath(...name) {
    const options = name.at(-1) && !Array.isArray(name.at(-1)) && typeof name.at(-1) === 'object' ? name.pop() : undefined;
    const kind = options?.kind ?? 'snapshot';
    if (!['snapshot', 'screenshot', 'aria'].includes(kind)) {
      throw new Error('testInfo.snapshotPath: unknown kind "' + kind + '", must be one of "snapshot", "screenshot" or "aria"');
    }
    return this.resolveSnapshot(kind, name.length <= 1 ? name[0] : name).path;
  }

  snapshotOptions(kind) {
    return this.#expect?.[{ snapshot: 'toMatchSnapshot', screenshot: 'toHaveScreenshot', aria: 'toMatchAriaSnapshot' }[kind]] ?? {};
  }

  resolveSnapshot(kind, name, { increment, anonymousExtension } = {}) {
    const titles = this.titlePath.slice(1);
    const expect = this.snapshotOptions(kind);
    const names = this.#snapshotNames[Number(kind === 'aria')];
    const extensionOf = path => kind === 'aria' && path.endsWith('.aria.yml') ? '.aria.yml' : extname(path);
    let path, output, extension;
    if (Array.isArray(name)) {
      output = path = join(...name);
      extension = extensionOf(path);
    } else if (name) {
      extension = extensionOf(name);
      path = sanitizeStem(name, extension);
      output = sanitizeStem(shorten(name, pathLength), extension);
    } else {
      const index = names.anonymous + 1;
      if (increment) names.anonymous = index;
      const title = [...titles, index].join(' ');
      extension = anonymousExtension ?? { aria: '.aria.yml', screenshot: '.' + (expect.type ?? 'png'), snapshot: '.txt' }[kind];
      path = sanitize(shorten(title)) + extension;
      output = sanitize(shorten(title, pathLength)) + extension;
    }
    if (name) {
      const index = (names.named.get(output) ?? 0) + 1;
      if (increment) names.named.set(output, index);
      if (index > 1) output = snapshotSuffix(output, '-' + (index - 1));
    }
    const file = relative(this.project.testDir, this.#requireFile);
    const values = {
      testDir: this.project.testDir, snapshotDir: this.project.snapshotDir, snapshotSuffix: this.snapshotSuffix,
      testFileDir: parse(file).dir, platform: process.platform, projectName: sanitize(this.project.name),
      testName: sanitize(shorten(titles.join(' '))), testFileBaseName: parse(file).name, testFileName: parse(file).base,
      testFilePath: file, arg: join(dirname(path), basename(path, extension)), ext: extension,
    };
    const optional = ['snapshotSuffix', 'projectName', 'ext'];
    const template = (kind !== 'snapshot' && expect.pathTemplate) || this.#snapshotPathTemplate || (kind === 'aria' ? ariaTemplate : snapshotTemplate);
    return {
      output,
      path: normalize(resolve(this.#configDir, template.replace(new RegExp('\\{(.)?(' + Object.keys(values).join('|') + ')\\}', 'g'),
        (_, prefix = '', key) => optional.includes(key) && !values[key] ? '' : prefix + values[key]))),
    };
  }
}

export function snapshotSuffix(file, suffix, extension = extname(file)) {
  return file.slice(0, file.length - extension.length) + suffix + extension;
}
