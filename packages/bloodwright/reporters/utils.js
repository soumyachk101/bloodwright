// Adapted from Playwright 1.66.1 (Apache-2.0). See NOTICE.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

const codes = { reset: [0, 0], bold: [1, 22], dim: [2, 22], italic: [3, 23], underline: [4, 24], inverse: [7, 27], hidden: [8, 28],
  strikethrough: [9, 29], black: [30, 39], red: [31, 39], green: [32, 39], yellow: [33, 39], blue: [34, 39], magenta: [35, 39],
  cyan: [36, 39], white: [37, 39], gray: [90, 39], grey: [90, 39] };
const palette = (enabled, style) => ({ enabled, ...Object.fromEntries(Object.entries(codes).map(([name, code]) => [name, style(...code)])) });
export const ansiColors = palette(true, (open, close) => text => '\x1b[' + open + 'm' + text + '\x1b[' + close + 'm');
export const noColors = palette(false, () => text => text);
const { FORCE_COLOR, TERM } = process.env;
const supportsColor = FORCE_COLOR === undefined ? process.stdout.isTTY && TERM !== 'dumb' : parseInt(FORCE_COLOR, 10) !== 0;
/** The colors that the terminal supports, kept in error snippets. */
export const supportedColors = supportsColor ? ansiColors : noColors;

export const stripAnsiEscapes = text => stripVTControlCharacters(text);
export const toPosixPath = file => file.split(path.sep).join('/');

export const sanitizeForFilePath = text => text.replace(/[\x00-\x2C\x2E-\x2F\x3A-\x40\x5B-\x60\x7B-\x7F]+/g, '-');

/** The id that the runner gave to a public project. */
export const getProjectId = project => project.__projectId;

export class MultiMap {
  #map = new Map();
  set(key, value) {
    if (!this.#map.has(key)) this.#map.set(key, []);
    this.#map.get(key).push(value);
  }
  get(key) { return this.#map.get(key) ?? []; }
  keys() { return this.#map.keys(); }
  [Symbol.iterator]() { return this.#map[Symbol.iterator](); }
}

export function msToString(ms) {
  if (ms < 0 || !isFinite(ms)) return '-';
  if (ms === 0) return '0ms';
  if (ms < 1000) return ms.toFixed(0) + 'ms';
  const seconds = ms / 1000;
  if (seconds < 60) return seconds.toFixed(1) + 's';
  const minutes = seconds / 60;
  if (minutes < 60) return minutes.toFixed(1) + 'm';
  const hours = minutes / 60;
  return hours < 24 ? hours.toFixed(1) + 'h' : (hours / 24).toFixed(1) + 'd';
}

export function getAsBooleanFromENV(name, defaultValue) {
  const value = process.env[name];
  if (value === 'false' || value === '0') return false;
  return value ? true : !!defaultValue;
}

export function getPackageManagerExecCommand() {
  const agent = process.env.npm_config_user_agent ?? '';
  if (agent.includes('yarn')) return 'yarn';
  return agent.includes('pnpm') ? 'pnpm exec' : 'npx';
}

/** `defaultValue` inside the package that holds `configDir`. */
export function resolveReporterOutputPath(defaultValue, configDir) {
  for (let folder = configDir; ; folder = path.dirname(folder)) {
    if (existsSync(path.join(folder, 'package.json'))) return path.resolve(folder, defaultValue);
    if (folder === path.dirname(folder)) return path.resolve(defaultValue);
  }
}

const frame = /^\s*at (?:.*\()?((?:file:\/\/|\/|[a-zA-Z]:[\\/]).*?):(\d+):(\d+)\)?$/;
export function parseErrorStack(stack) {
  const lines = stack.split('\n');
  const first = lines.findIndex(line => line.startsWith('    at '));
  const stackLines = first === -1 ? [] : lines.slice(first);
  let location;
  for (const line of stackLines) {
    const match = line.match(frame);
    if (!match) continue;
    const file = match[1].startsWith('file://') ? fileURLToPath(match[1]) : match[1];
    if (file.includes(path.sep + 'node_modules' + path.sep)) continue;
    location = { file, column: Number(match[3]), line: Number(match[2]) };
    break;
  }
  return { message: (first === -1 ? lines : lines.slice(0, first)).join('\n'), stackLines, location };
}

const segments = text => [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)].map(({ segment }) => segment);
const wide = /^[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6]|^\p{Emoji_Presentation}|^[\u{20000}-\u{3fffd}]/u;
const widthOf = text => segments(text).reduce((width, segment) => width + (wide.test(segment) ? 2 : 1), 0);
function suffixOfWidth(text, width) {
  let suffix = '';
  for (const segment of segments(text).reverse()) {
    width -= widthOf(segment);
    if (width < 0) break;
    suffix = segment + suffix;
  }
  return suffix;
}

/** The end of `line` that fits into `width` columns after `prefix`, with its colors. */
export function fitToWidth(line, width, prefix) {
  width -= prefix ? stripAnsiEscapes(prefix).length : 0;
  if (widthOf(line) <= width) return line;
  const taken = [];
  for (const [index, part] of [...line.split(/(\x1b\[[\d;]*m)/).entries()].reverse()) {
    if (index % 2) { taken.push(part); continue; }
    let end = suffixOfWidth(part, width);
    if (end.length < part.length) end = '\u2026' + suffixOfWidth(part, width - 1);
    taken.push(end);
    width -= widthOf(end);
  }
  return taken.reverse().join('');
}
