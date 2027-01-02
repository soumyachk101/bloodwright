#!/usr/bin/env bash
# Rebuilds packages/bloodwright/babel-bundle.cjs from the Babel packages that package-lock.json pins.
# Usage: bash scripts/babel/build.sh   (needs node, npm, network)
set -euo pipefail
cd "$(dirname "$0")"
npm ci --ignore-scripts --silent
metadata=$(mktemp)
trap 'rm -f "$metadata"' EXIT
target=../../packages/bloodwright/babel-bundle.cjs
node_modules/.bin/esbuild index.js --bundle --minify --platform=node --target=node22 --format=cjs --charset=ascii \
  --legal-comments=none --log-level=warning "--metafile=$metadata" "--outfile=$target" --allow-overwrite
METADATA=$metadata TARGET=$target node <<'NODE'
const { readFileSync, readdirSync, writeFileSync } = require('node:fs');
const { METADATA, TARGET } = process.env;
const [{ inputs }] = Object.values(JSON.parse(readFileSync(METADATA, 'utf8')).outputs);
const folders = new Set(Object.keys(inputs).map(path => /^.*node_modules\/(?:@[^/]+\/)?[^/]+/.exec(path)?.[0]).filter(Boolean));
const packages = new Map();
for (const folder of [...folders].sort()) {
  const { name, version, license } = JSON.parse(readFileSync(folder + '/package.json', 'utf8'));
  const file = readdirSync(folder).find(entry => /^licen[cs]e/i.test(entry));
  if (!file) throw new Error(name + ' has no licence file');
  const text = readFileSync(folder + '/' + file, 'utf8').trim().replaceAll('\r', '').replaceAll('*/', '* /');
  packages.set(text, [...packages.get(text) ?? [], `${name} ${version} (${license})`]);
}
const notices = [...packages].map(([text, names]) => names.join('\n') + '\n\n' + text).join('\n\n' + '-'.repeat(80) + '\n\n');
writeFileSync(TARGET, `/*
Babel and the packages it uses, bundled and minified by scripts/babel/build.sh. Their licences:

${notices.replace(/[ \t]+$/gm, '')}
*/
` + readFileSync(TARGET, 'utf8'));
NODE
