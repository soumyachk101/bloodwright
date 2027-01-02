// Prints the README tables from runs.jsonl: the medians of the first five-round batch per suite, arm and mode.
// Round 0 of every batch is a warmup and is dropped.
import { readFileSync } from 'node:fs';

const rows = readFileSync(new URL('runs.jsonl', import.meta.url), 'utf8').trim().split('\n').map(line => JSON.parse(line));
const suites = { todomvc: 'TodoMVC (24)', json: 'Mermaid JSON-fold (6)', dom: 'Mermaid full DOM (63)',
  astro: 'Astro Alpine (3)', hash: 'SvelteKit hash routing (13)', node: 'SvelteKit adapter-node (20)' };
const pairs = [['stockshell', 'bwshell'], ['stock', 'bw'], ['stockshell', 'bw']];
const median = values => values.toSorted((a, b) => a - b)[values.length >> 1];

function cell(suite, arm, mode) {
  const batches = [];
  for (const row of rows) {
    if (row.s !== suite || row.a !== arm || row.mode !== mode) continue;
    if (row.i === 0) batches.push([]);
    else batches.at(-1).push(mode === 'mem' ? row.peak.total : row.ms / 1000);
  }
  const values = batches.find(batch => batch.length === 5);
  return { mid: median(values), min: Math.min(...values), max: Math.max(...values) };
}

for (const [mode, unit, digits] of [['time', 's', 2], ['mem', 'MiB', 0]]) {
  const show = value => value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  console.log(`\n${mode} (${unit}), median (min–max)\n`);
  for (const [id, name] of Object.entries(suites)) {
    const cells = Object.fromEntries(['stockshell', 'bwshell', 'stock', 'bw'].map(arm => [arm, cell(id, arm, mode)]));
    const medians = Object.values(cells).map(({ mid, min, max }) => `${show(mid)} (${show(min)}–${show(max)})`);
    const ratios = pairs.map(([stock, bw]) => `${(cells[stock].mid / cells[bw].mid).toFixed(2)}×`);
    console.log(`| ${[name, ...medians, ...ratios].join(' | ')} |`);
  }
}

console.log('\nFailed runs / all runs');
for (const arm of ['stockshell', 'bwshell', 'stock', 'bw']) {
  for (const id of Object.keys(suites)) {
    const runs = rows.filter(row => row.s === id && row.a === arm);
    const failed = runs.filter(row => row.code !== 0).length;
    if (failed) console.log(`${arm} ${id}: ${failed} / ${runs.length}`);
  }
}
