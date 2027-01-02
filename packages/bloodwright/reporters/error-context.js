// Adapted from Playwright 1.66.1 (Apache-2.0). See NOTICE.
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { parseErrorStack, stripAnsiEscapes } from './utils.js';

const instructions = `# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.
`;
const linesAround = 100;

function testSource({ stack, message }) {
  const location = stack && parseErrorStack(stack).location;
  if (!location) return;
  let source;
  try { source = readFileSync(location.file, 'utf8').split('\n'); } catch { return; }
  const start = Math.max(0, location.line - linesAround - 1);
  const end = Math.min(source.length, location.line + linesAround);
  const width = String(end).length;
  const frame = source.slice(start, end).map((line, index) => {
    const number = start + index + 1;
    return `${number === location.line ? '> ' : '  '}${String(number).padEnd(width)} | ${line}`;
  });
  const [summary] = stripAnsiEscapes(message).split('\n');
  if (summary) frame.splice(location.line - start, 0, `${' '.repeat(width + 2)} | ${' '.repeat(Math.max(0, location.column - 2))} ^ ${summary}`);
  return frame.join('\n');
}

/** The Markdown that describes the failure of a test, or undefined when no error has a message. */
export function buildErrorContext({ titlePath, file, line, column, errors }) {
  const described = errors.filter(error => error.message);
  if (!described.length) return;
  const source = testSource(described.at(-1));
  return [
    instructions, '# Test info', '', `- Name: ${titlePath.join(' >> ')}`,
    `- Location: ${relative(process.cwd(), file)}:${line}:${column}`, '', '# Error details',
    ...described.flatMap(({ message }) => ['', '```', stripAnsiEscapes(message), '```']),
    ...source ? ['', '# Test source', '', '```ts', source, '```'] : [],
  ].join('\n');
}
