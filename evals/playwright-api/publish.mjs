// Writes the results of `run.mjs --json <path>` into the documents that quote them and into supported.txt.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { apiList, count, countsTable, readSupported, supportedFile } from './lib/report.mjs';

const repository = join(import.meta.dirname, '../..');
const report = 'evals/playwright-api/README.md';

/** @param {string} text @param {string} name @param {string} content */
function replaceBlock(text, name, content) {
  const block = new RegExp(`(<!-- ${name}:start -->\n)[^]*?(\n<!-- ${name}:end -->)`);
  if (!block.test(text)) throw new Error(`${report} has no ${name} block`);
  return text.replace(block, (_, start, end) => `${start}\n${content}\n${end}`);
}

/** @param {string} file @param {(text: string) => string} edit */
function rewrite(file, edit) {
  const path = join(repository, file);
  writeFileSync(path, edit(readFileSync(path, 'utf8')));
}

/** @param {string} file @param {RegExp} pattern @param {string} replacement */
function replaceIn(file, pattern, replacement) {
  rewrite(file, (text) => {
    if (!pattern.test(text)) throw new Error(`${file} no longer has the sentence with the API counts (${pattern})`);
    return text.replace(pattern, replacement);
  });
}

/** @type {{ commit: string, apis: import('./lib/report.mjs').Api[] }} */
const { commit, apis } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const current = readFileSync(join(repository, report), 'utf8');
const updated = replaceBlock(replaceBlock(current, 'counts', countsTable(apis)), 'apis', apiList(apis));
// The named commit is the one that last changed the results, so an unchanged run leaves every file alone.
if (updated !== current) {
  const { supported, partial, missing, total } = count(apis);
  const all = total.toLocaleString('en-US');
  const sentence =
    /(Of )[\d,]+( [^\n]*?APIs and behaviors checked[^\n]*?supports )\d+(, partly supports )\d+(, and lacks )\d+/;
  const counts = `$1${all}$2${supported}$3${partial}$4${missing}`;
  const measuredCommit = /(on `main` at commit )`[0-9a-f]+`/;
  writeFileSync(join(repository, report), updated);
  for (const file of [report, 'README.md', 'packages/bloodwright/README.md']) replaceIn(file, sentence, counts);
  for (const file of [report, 'packages/bloodwright/README.md']) replaceIn(file, measuredCommit, `$1\`${commit}\``);
  replaceIn(
    'docs/MIGRATION.md',
    /\d+ of [\d,]+ APIs and behaviors checked, with \d+ more partly supported/,
    `${supported} of ${all} APIs and behaviors checked, with ${partial} more partly supported`,
  );
  const names = apis.filter(({ status }) => status === 'supported').map(({ api }) => api);
  writeFileSync(supportedFile, `${[...new Set([...readSupported(), ...names])].sort().join('\n')}\n`);
}
