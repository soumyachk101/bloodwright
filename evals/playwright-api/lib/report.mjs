import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** @typedef {{ id: string, status: 'pass' | 'fail', error?: string }} Result */
/** @typedef {'supported' | 'partial' | 'missing'} Status */
/** @typedef {{ api: string, area: string, status: Status, failed: Result[], checks: number }} Api */

const directory = join(import.meta.dirname, '..');
/** @type {Record<string, Record<string, string[]>>} */
const areas = JSON.parse(readFileSync(join(directory, 'apis.json'), 'utf8'));

/** Every mapped API with its area. @type {Map<string, string>} */
export const mapped = new Map(
  Object.entries(areas).flatMap(([area, classes]) =>
    Object.entries(classes).flatMap(([owner, members]) =>
      members.map((member) => /** @type {const} */ ([`${owner}.${member}`, area])),
    ),
  ),
);

/** The API that a check belongs to: "Locator.click" for "Locator.click#force". @param {string} id */
export const apiOf = (id) => id.split('#')[0];

/** The file that lists the APIs that must stay supported. */
export const supportedFile = join(directory, 'supported.txt');

export function readSupported() {
  const names = readFileSync(supportedFile, 'utf8').split(/\r?\n/).filter(Boolean);
  for (const name of names)
    if (!mapped.has(name)) throw new Error(`supported.txt lists ${name}, which is not in apis.json`);
  return new Set(names);
}

/**
 * An API is supported when every check passes, partial when some do, and missing when none do or it has no check yet.
 * @param {Iterable<Result>} results @returns {Api[]}
 */
export function classify(results) {
  /** @type {Map<string, Result[]>} */
  const byApi = new Map([...mapped.keys()].map((api) => [api, []]));
  for (const result of results) {
    const checks = byApi.get(apiOf(result.id));
    if (!checks) throw new Error(`Check ${result.id} is for an API that is not in apis.json`);
    checks.push(result);
  }
  return [...byApi].map(([api, checks]) => {
    const failed = checks.filter(({ status }) => status === 'fail').sort((a, b) => a.id.localeCompare(b.id));
    const status = failed.length === checks.length ? 'missing' : failed.length ? 'partial' : 'supported';
    return { api, area: /** @type {string} */ (mapped.get(api)), status, failed, checks: checks.length };
  });
}

/** @param {Api[]} apis */
export function count(apis) {
  const of = (/** @type {Status} */ status) => apis.filter((api) => api.status === status).length;
  return { supported: of('supported'), partial: of('partial'), missing: of('missing'), total: apis.length };
}

/** @param {{ supported: number, total: number }} counts */
export const share = ({ supported, total }) => `${((100 * supported) / total).toFixed(1)}%`;

/** @param {Api[]} apis */
export function countsTable(apis) {
  const row = (/** @type {string} */ name, /** @type {Api[]} */ group, mark = '') => {
    const { supported, partial, missing, total } = count(group);
    return `| ${[name, supported, partial, missing, total].map((cell) => mark + cell + mark).join(' | ')} |`;
  };
  return [
    '| Area | Supported | Partial | Missing | Total |',
    '|---|---:|---:|---:|---:|',
    ...Object.keys(areas).map((area) =>
      row(
        area,
        apis.filter((api) => api.area === area),
      ),
    ),
    row('Total', apis, '**'),
  ].join('\n');
}

/** @param {Api[]} apis @param {Status} status */
function memberList(apis, status) {
  /** @type {Map<string, string[]>} */
  const owners = new Map();
  for (const { api } of apis.filter((entry) => entry.status === status)) {
    const [owner, ...member] = api.split('.');
    owners.set(owner, [...(owners.get(owner) ?? []), `\`${member.join('.')}\``]);
  }
  return [...owners].map(([owner, members]) => `- **${owner}:** ${members.join(', ')}`).join('\n');
}

/** The status of every API. @param {Api[]} apis */
export function apiList(apis) {
  const { supported, partial, missing } = count(apis);
  const aspects = (/** @type {Result[]} */ failed) =>
    failed.map(({ id }) => id.split('#')[1] ?? 'basic use').join(', ');
  return [
    `### Missing (${missing})`,
    memberList(apis, 'missing'),
    `### Partial (${partial})`,
    [
      '| API | Failed checks |',
      '|---|---|',
      ...apis
        .filter(({ status }) => status === 'partial')
        .map(({ api, failed }) => `| \`${api}\` | ${aspects(failed)} |`),
    ].join('\n'),
    `### Supported (${supported})`,
    memberList(apis, 'supported'),
  ].join('\n\n');
}
