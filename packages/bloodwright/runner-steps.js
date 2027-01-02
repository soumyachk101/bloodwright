import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { copyFile, mkdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { TimeoutError } from './runner-events.js';
import { withLocation } from './runner-location.js';

class StepSkip extends Error {}

const contentTypes = {
  avif: 'image/avif', bmp: 'image/bmp', css: 'text/css', csv: 'text/csv', gif: 'image/gif', gz: 'application/gzip', har: 'application/json',
  htm: 'text/html', html: 'text/html', ico: 'image/vnd.microsoft.icon', jpeg: 'image/jpeg', jpg: 'image/jpeg', js: 'text/javascript',
  json: 'application/json', log: 'text/plain', map: 'application/json', md: 'text/markdown', mjs: 'text/javascript', mp3: 'audio/mpeg',
  mp4: 'video/mp4', ogg: 'audio/ogg', pdf: 'application/pdf', png: 'image/png', svg: 'image/svg+xml', tar: 'application/x-tar',
  tiff: 'image/tiff', txt: 'text/plain', wasm: 'application/wasm', wav: 'audio/wav', webm: 'video/webm', webp: 'image/webp',
  woff: 'font/woff', woff2: 'font/woff2', xml: 'text/xml', yaml: 'text/yaml', yml: 'text/yaml', zip: 'application/zip',
};
const sanitize = text => text.replace(/[\x00-\x2C\x2E-\x2F\x3A-\x40\x5B-\x60\x7B-\x7F]+/g, '-');

/** Adds an attachment to `info`. An attached file is copied, so that the test may delete it. */
export async function attach(info, name, { path, body, contentType } = {}) {
  let attachment;
  if (path === undefined && body === undefined) attachment = { name, contentType: 'text/plain' };
  else if (path !== undefined && body !== undefined) throw new Error('Exactly one of "path" and "body" must be specified');
  else if (path === undefined) {
    attachment = { name, contentType: contentType ?? (typeof body === 'string' ? 'text/plain' : 'application/octet-stream'),
      body: typeof body === 'string' ? Buffer.from(body) : body };
  } else {
    if (typeof name !== 'string') throw new Error('"name" should be string.');
    const extension = extname(path);
    const folder = join(info.outputPath(), 'attachments');
    const copy = join(folder, sanitize(name) + '-' + createHash('sha1').update(path).digest('hex') + extension);
    await mkdir(folder, { recursive: true });
    await copyFile(path, copy);
    attachment = { name, contentType: contentType ?? contentTypes[extension.slice(1).toLowerCase()] ?? 'application/octet-stream', path: copy };
  }
  return attachment;
}

/** Step parameters as reporters receive them: as JSON, or not at all when that is impossible. */
function reportedParams(params) {
  try { return params && JSON.parse(JSON.stringify(params)); }
  catch { return undefined; }
}

const currentStep = new AsyncLocalStorage();
const isPhase = ({ category }) => category === 'hook' || category === 'fixture';

/** Sends the steps of one test run to the reporters. Attached files belong to the step that is open then. */
export class StepLog {
  #send;
  #serialize;
  #count = 0;
  #phases = [];

  /** `send` has the functions `stepBegin`, `stepEnd` and `attach`. */
  constructor(send, serialize) {
    this.#send = send;
    this.#serialize = serialize;
  }

  begin({ title, subtitle, category, location, params }) {
    const step = { id: 'step@' + ++this.#count, category, annotations: [] };
    const parent = isPhase(step) ? this.#phases.at(-1) : this.#current();
    this.#send.stepBegin({ stepId: step.id, parentStepId: parent?.id, title, subtitle, category, location, params: reportedParams(params), wallTime: Date.now() });
    if (isPhase(step)) this.#phases.push(step);
    step.end = error => {
      if (step.isOver) return;
      step.isOver = true;
      this.#phases = this.#phases.filter(phase => phase !== step);
      this.#send.stepEnd({ stepId: step.id, wallTime: Date.now(), error: error && this.#serialize(error), annotations: step.annotations });
    };
    return step;
  }

  #current() {
    const step = currentStep.getStore();
    return step && !step.isOver ? step : this.#phases.at(-1);
  }

  /** Without `step`, the attachment belongs to the open step; with null, to the test only. */
  attach(attachment, step = this.#current()) { this.#send.attach({ stepId: step?.id, attachment }); }

  /** Runs `body` as a step. */
  async run(details, body) {
    const step = this.begin(details);
    try {
      const result = await (isPhase(step) ? body() : currentStep.run(step, body));
      step.end();
      return result;
    } catch (error) {
      step.end(error);
      throw error;
    }
  }
}

/** Runs the synchronous or asynchronous `body` inside `step`, which the caller ends. */
export const inStep = (step, body) => currentStep.run(step, body);

/** Runs `body` as a step when reporters receive the steps of `info`. */
export const asStep = (info, details, body) => info?.steps ? info.steps.run(details, body) : body();

const currentTitles = new AsyncLocalStorage();

class TestStepInfo {
  #info;
  #step;
  #titlePath;
  constructor(info, title, step) {
    this.#info = info;
    this.#step = step;
    this.annotations = step?.annotations ?? [];
    this.#titlePath = [...currentTitles.getStore() ?? info.titlePath, title];
  }
  get titlePath() { return [...this.#titlePath]; }
  async attach(name, options) { this.#info.addAttachment(await attach(this.#info, name, options), this.#step); }
  skip = withLocation((location, ...args) => {
    if (args.length && !args[0]) return;
    this.annotations.push({ type: 'skip', description: args[1], location });
    throw new StepSkip(args[1]);
  });
}

/** Runs `body` as a step of the test that `info` describes. */
export async function runStep(info, { location, title, subtitle, body, timeout, box }) {
  const reported = info.steps?.begin({ title, subtitle, category: 'test.step', location });
  const step = new TestStepInfo(info, title, reported);
  let timer, timedOut = false, failure;
  const running = currentStep.run(reported, () => currentTitles.run(step.titlePath, async () => {
    try { return await body(step); }
    catch (error) {
      if (error instanceof StepSkip) return undefined;
      if (timedOut) info.record(error);
      throw error;
    }
  }));
  try {
    if (!timeout) return await running;
    return await Promise.race([running, new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new TimeoutError('Step timeout of ' + timeout + 'ms exceeded.'));
      }, timeout);
    })]);
  } catch (error) {
    failure = error ?? new Error(String(error));
    if (box && error instanceof Error) {
      const { file, line, column } = location;
      error.stack = error.name + ': ' + error.message + '\n    at ' + file + ':' + line + ':' + column;
    }
    throw error;
  } finally {
    clearTimeout(timer);
    reported?.end(failure);
  }
}
