import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';

// Saves what each tool reports, so that the two can be compared.
export function record(name, value) {
  // Only Playwright colors its output here.
  const plain = JSON.stringify([name, value]).replace(/\\u001b\[\d+m/g, '');
  appendFileSync(process.env.ASSERTION_RECORD, plain + '\n');
}

const clean = (error, frames) => {
  let message = error.message.replace(/\x1b\[\d+m/g, '');
  // The stack of a thrown error, and the source lines above it, differ by tool.
  if (frames) message = message.split(/\n\s+(?:at |(?:> *)?\d+ \|)/)[0].trimEnd();
  return error.name + ': ' + message;
};

export function failure(name, body, { frames = false } = {}) {
  const save = error => {
    record(name, clean(error, frames));
    return error;
  };
  let result;
  try { result = body(); } catch (error) { return save(error); }
  if (typeof result?.then === 'function') {
    return result.then(() => assert.fail(name + ' should fail'), save);
  }
  // Some calls are only recorded: whether they fail is what the comparison checks.
  record(name, 'passed');
}

// Saves how a web assertion ends. How many times it looked at the page depends on the speed of the tool,
// and only Playwright suggests a better locator for each element after "aka".
export async function outcome(name, body, normalize = message => message) {
  let result = 'passed';
  try { await body(); } catch (error) { result = normalize(clean(error)).replace(/^ +(?:\d+ × |- )/gm, '- ').replace(/ aka .*/g, ''); }
  record(name, result);
}
