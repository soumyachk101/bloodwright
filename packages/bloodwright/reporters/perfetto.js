// Adapted from Playwright 1.66.1 (Apache-2.0). See NOTICE.
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { formatError, nonTerminalScreen, resolveOutputFile } from './base.js';
import { stripAnsiEscapes, toPosixPath } from './utils.js';

const kStatusColors = {
  passed: "good",
  failed: "bad",
  timedOut: "terrible",
  interrupted: "yellow",
  skipped: "grey"
};
const kProcessId = 1;
const kRunThreadId = 0;
export class PerfettoReporter {
  constructor(options) {
    this._events = [];
    this._laneEndTime = new Map();
    this._globalErrors = [];
    this._resolvedOutputFile = resolveOutputFile("PERFETTO", {
      ...options,
      default: {
        fileName: "perfetto.json",
        outputDir: "test-results"
      }
    }).outputFile;
  }
  version() {
    return "v2";
  }
  printsToStdio() {
    return false;
  }
  onConfigure(config) {
    this._config = config;
  }
  onBegin(suite) {
    this._suite = suite;
  }
  onError(error) {
    this._globalErrors.push({ error, timestamp: Date.now() });
  }
  async onEnd(result) {
    const entries = [];
    for (const test of this._suite?.allTests() ?? []) {
      for (const testResult of test.results)
        entries.push({ test, result: testResult });
    }
    entries.sort((a, b) => a.result.startTime.getTime() - b.result.startTime.getTime());
    for (const entry of entries)
      this._appendTestResult(entry.test, entry.result);
    for (const { error, timestamp } of this._globalErrors) {
      this._events.push({
        name: "error",
        cat: "error",
        ph: "i",
        s: "g",
        ts: timestamp,
        pid: kProcessId,
        tid: kRunThreadId,
        cname: "bad",
        args: { error: this._formatError(error) }
      });
    }
    await this._writeReport(result);
  }
  _appendTestResult(test, result) {
    const startMs = result.startTime.getTime();
    let endMs = startMs + Math.max(0, result.duration);
    for (const step of result.steps)
      endMs = Math.max(endMs, stepEndTime(step));
    const lane = this._allocateLane(result.parallelIndex, startMs);
    this._laneEndTime.set(lane, endMs);
    const tid = lane + 1;
    this._events.push({
      name: test.title,
      cat: "test",
      ph: "X",
      ts: startMs,
      dur: endMs - startMs,
      pid: kProcessId,
      tid,
      cname: kStatusColors[result.status],
      args: this._testArgs(test, result)
    });
    for (const step of result.steps)
      this._appendStep(step, tid, startMs, endMs);
  }
  _allocateLane(preferredLane, startMs) {
    const preferred = Math.max(0, preferredLane);
    if (!(this._laneEndTime.get(preferred) > startMs))
      return preferred;
    for (let lane = 0; ; ++lane) {
      if (!(this._laneEndTime.get(lane) > startMs))
        return lane;
    }
  }
  _appendStep(step, tid, parentStart, parentEnd) {
    const stepStart = step.startTime.getTime();
    const startMs = clamp(stepStart, parentStart, parentEnd);
    const endMs = clamp(step.duration >= 0 ? stepStart + step.duration : parentEnd, startMs, parentEnd);
    this._events.push({
      name: step.subtitle ? `${step.title} ${step.subtitle}` : step.title,
      cat: step.category,
      ph: "X",
      ts: startMs,
      dur: endMs - startMs,
      pid: kProcessId,
      tid,
      cname: step.error ? "bad" : void 0,
      args: this._stepArgs(step)
    });
    for (const child of step.steps)
      this._appendStep(child, tid, startMs, endMs);
  }
  _testArgs(test, result) {
    const [, projectName, , ...titles] = test.titlePath();
    const args = {
      status: result.status,
      expectedStatus: test.expectedStatus,
      testId: test.id,
      workerIndex: result.workerIndex,
      parallelIndex: result.parallelIndex,
      timeout: test.timeout,
      location: this._formatLocation(test.location)
    };
    if (titles.length > 1)
      args.title = titles.join(" \u203A ");
    if (projectName)
      args.project = projectName;
    if (result.retry)
      args.retry = result.retry;
    if (test.tags.length)
      args.tags = test.tags.join(" ");
    if (result.annotations.length)
      args.annotations = result.annotations.map((annotation) => formatAnnotation(annotation));
    if (result.attachments.length)
      args.attachments = result.attachments.map((attachment) => this._formatAttachment(attachment));
    if (result.errors.length)
      args.errors = result.errors.map((error) => this._formatError(error));
    const stdout = concatChunks(result.stdout);
    if (stdout)
      args.stdout = stdout;
    const stderr = concatChunks(result.stderr);
    if (stderr)
      args.stderr = stderr;
    return args;
  }
  _stepArgs(step) {
    const args = {};
    if (step.params)
      args.params = step.params;
    if (step.location)
      args.location = this._formatLocation(step.location);
    if (step.annotations.length)
      args.annotations = step.annotations.map((annotation) => formatAnnotation(annotation));
    if (step.attachments.length)
      args.attachments = step.attachments.map((attachment) => this._formatAttachment(attachment));
    if (step.error)
      args.error = this._formatError(step.error);
    return Object.keys(args).length ? args : void 0;
  }
  _formatAttachment(attachment) {
    return attachment.path ? this._relativePath(attachment.path) : attachment.name;
  }
  _formatLocation(location) {
    if (!location)
      return void 0;
    return `${this._relativePath(location.file)}:${location.line}:${location.column}`;
  }
  _formatError(error) {
    return stripAnsiEscapes(formatError(nonTerminalScreen, error).message);
  }
  _relativePath(file) {
    return toPosixPath(path.relative(this._config.rootDir, file));
  }
  async _writeReport(result) {
    let timeOrigin = result.startTime.getTime();
    for (const event of this._events)
      timeOrigin = Math.min(timeOrigin, event.ts);
    const metadataEvents = [
      { name: "process_name", cat: "__metadata", ph: "M", ts: 0, pid: kProcessId, tid: kRunThreadId, args: { name: "Playwright Test" } },
      { name: "process_sort_index", cat: "__metadata", ph: "M", ts: 0, pid: kProcessId, tid: kRunThreadId, args: { sort_index: 0 } }
    ];
    for (const lane of [...this._laneEndTime.keys()].sort((a, b) => a - b)) {
      metadataEvents.push({ name: "thread_name", cat: "__metadata", ph: "M", ts: 0, pid: kProcessId, tid: lane + 1, args: { name: `Worker ${lane}` } });
      metadataEvents.push({ name: "thread_sort_index", cat: "__metadata", ph: "M", ts: 0, pid: kProcessId, tid: lane + 1, args: { sort_index: lane + 1 } });
    }
    this._events.sort((a, b) => a.ts - b.ts);
    for (const event of this._events) {
      event.ts = Math.round((event.ts - timeOrigin) * 1e3);
      if (event.dur !== void 0)
        event.dur = Math.round(event.dur * 1e3);
    }
    const metadata = {
      "playwright-version": this._config.version,
      "start-time": result.startTime.toISOString(),
      "duration": result.duration,
      "status": result.status
    };
    await fs.promises.mkdir(path.dirname(this._resolvedOutputFile), { recursive: true });
    const writer = new ChunkWriter(this._resolvedOutputFile);
    await writer.write('{"traceEvents":[');
    let separator = "";
    for (const events of [metadataEvents, this._events]) {
      for (const event of events) {
        await writer.write(separator + JSON.stringify(event));
        separator = ",";
      }
    }
    await writer.write(`],"displayTimeUnit":"ms","metadata":${JSON.stringify(metadata)}}`);
    await writer.close();
  }
};
class ChunkWriter {
  constructor(file) {
    const fileStream = fs.createWriteStream(file);
    const gzip = file.endsWith(".gz") ? zlib.createGzip() : void 0;
    gzip?.pipe(fileStream);
    this._stream = gzip ?? fileStream;
    if (gzip)
      fileStream.on("error", (error) => gzip.destroy(error));
    this._closed = new Promise((resolve) => fileStream.on("close", resolve));
    for (const stream of new Set([this._stream, fileStream]))
      stream.on("error", (error) => this._error ??= error);
  }
  async write(chunk) {
    if (this._error)
      throw this._error;
    if (!this._stream.write(chunk))
      await once(this._stream, "drain");
  }
  async close() {
    this._stream.end();
    await this._closed;
    if (this._error)
      throw this._error;
  }
};
function stepEndTime(step) {
  let end = step.startTime.getTime() + Math.max(0, step.duration);
  for (const child of step.steps)
    end = Math.max(end, stepEndTime(child));
  return end;
}
function formatAnnotation(annotation) {
  return annotation.description ? `${annotation.type}: ${annotation.description}` : annotation.type;
}
function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}
function concatChunks(chunks) {
  return chunks.map((chunk) => typeof chunk === "string" ? chunk : chunk.toString("utf8")).join("");
}
