import nodeModule from 'node:module';
import { sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageFiles = [import.meta.dirname + sep, 'node:', 'internal/'];

const filePath = name => name?.startsWith('file:') ? fileURLToPath(name) : name ?? '';

/** Where `callee` was called from. */
function callerOf(callee) {
  const { prepareStackTrace, stackTraceLimit } = Error;
  const target = {};
  try {
    Error.prepareStackTrace = (_, frames) => frames[0];
    Error.stackTraceLimit = 1;
    Error.captureStackTrace(target, callee);
    const frame = target.stack;
    if (!frame) return { file: '', line: 0, column: 0 };
    const name = frame.getFileName();
    const position = { line: frame.getLineNumber() ?? 0, column: frame.getColumnNumber() ?? 0 };
    const original = (/\.m?ts$/.test(name) ? nodeModule.findSourceMap(name) : undefined)?.findEntry(position.line - 1, position.column - 1);
    return original?.originalLine === undefined ? { file: filePath(name), ...position }
      : { file: filePath(name), line: original.originalLine + 1, column: original.originalColumn + 1 };
  } finally {
    Error.prepareStackTrace = prepareStackTrace;
    Error.stackTraceLimit = stackTraceLimit;
  }
}

/** Wraps `callback` so that it receives the location of its caller first. */
export function withLocation(callback) {
  return function located(...args) { return callback(callerOf(located), ...args); };
}

/** The stack frames of `stack` that belong to the user's code. */
export function userFrames(stack = '') {
  return stack.split('\n').filter(line => /^\s+at /.test(line)
    && !packageFiles.some(prefix => filePath(/\(?((?:file:|node:|internal\/|\/|[A-Z]:\\)[^()]*?)(?::\d+)*\)?$/.exec(line)?.[1]).startsWith(prefix)))
    // Node names ES modules by URL. Playwright shows paths.
    .map(line => line.replace(/file:\/\/[^()]*?(?=(?::\d+)*\)?$)/, filePath));
}
