#!/usr/bin/env bash
# Checks out, builds, and links the suites that real-suites.mjs times.
# Usage: bash benchmarks/real-suites-setup.sh <empty directory>   (needs Node >=22.13, git, curl, network)
set -euo pipefail
root=$(mkdir -p "$1" && cd "$1" && pwd)
bloodwright=$(cd "$(dirname "$0")/../packages/bloodwright" && pwd)
playwright_test=$bloodwright/node_modules/@playwright/test
[ -e "$playwright_test" ] || { echo "Run npm ci --ignore-scripts in packages/bloodwright first" >&2; exit 1; }

checkout() {
  git init -q "$root/$1"
  git -C "$root/$1" fetch -q --depth 1 --filter=blob:none "https://github.com/$2" "$3"
  git -C "$root/$1" -c advice.detachedHead=false checkout -q FETCH_HEAD
}
checkout playwright microsoft/playwright caf60ae7e953a04aca123fe2a356d2b2d7a81c00
checkout mermaid mermaid-js/mermaid 8816152368322bfe6c617ceeafe4269b9c83e7ee
checkout astro withastro/astro 28d9f3450e121d9a8656df593c9e5519c06ce93e
checkout kit sveltejs/kit dd672cba7f8cba5b2ae944a06e827ec5ecc180e4

npm install --silent --ignore-scripts --no-audit --no-fund --prefix "$root/pnpm" pnpm@11.29.1
export PATH=$root/pnpm/node_modules/.bin:$PATH
for suite in mermaid astro kit; do (cd "$root/$suite" && pnpm install --frozen-lockfile --ignore-scripts); done
(cd "$root/astro" && pnpm exec turbo run build:ci --filter='@astrojs/alpinejs...')

# Every arm must load the same Playwright Test package as the stock CLI.
link() { mkdir -p "$root/$1/node_modules/@playwright" && ln -sfn "$playwright_test" "$root/$1/node_modules/@playwright/test"; }
todomvc=playwright/examples/todomvc
alpine=astro/packages/integrations/alpinejs
hash=kit/packages/kit/test/apps/hash-based-routing
node=kit/packages/adapter-node/test/apps/basic
for directory in "$todomvc" mermaid "$alpine" astro/packages/astro kit kit/packages/kit "$node"; do link "$directory"; done

mkdir -p "$root/todomvc-mirror/js"
for file in index.html base.css index.css js/director.js js/bundle.js; do
  curl -sSf "https://demo.playwright.dev/todomvc/$file" -o "$root/todomvc-mirror/$file"
done
sed -i "s#https://demo.playwright.dev/todomvc#http://127.0.0.1:4173/#" "$root/$todomvc/tests/fixtures.ts"
# Upstream imports the .ts file by its .js name.
ln -sf test-utils.ts "$root/$alpine/test/test-utils.js"

# The configs below change only the browser, retries, and reporter.
cat > "$root/$todomvc/playwright.audit.config.mjs" <<'CONFIG'
export default { testDir: './tests', timeout: 15000, expect: { timeout: 5000 }, retries: 0, reporter: 'list',
  use: { viewport: { width: 1280, height: 720 }, launchOptions: { executablePath: process.env.CHROME_PATH } } };
CONFIG
cat > "$root/mermaid/e2e/dom/playwright.audit.config.ts" <<'CONFIG'
import base from './playwright.config.ts';
export default { ...base, retries: 0, reporter: 'list', projects: base.projects.filter(({ name }) => name === 'chromium')
  .map(project => ({ ...project, use: { ...project.use, launchOptions: { executablePath: process.env.CHROME_PATH } } })) };
CONFIG
cat > "$root/$alpine/playwright.audit.config.mjs" <<'CONFIG'
import base from './playwright.config.js';
export default { ...base, retries: 0, projects: [{ name: 'Chrome Stable',
  use: { browserName: 'chromium', launchOptions: { executablePath: process.env.CHROME_PATH } } }] };
CONFIG
for directory in "$hash" "$node"; do cat > "$root/$directory/playwright.audit.config.js" <<'CONFIG'
import base from './playwright.config.js';
export default { ...base, retries: 0, reporter: 'list',
  use: { ...base.use, channel: undefined, launchOptions: { executablePath: process.env.CHROME_PATH } } };
CONFIG
done
echo "Ready: node benchmarks/real-suites.mjs --root $root --browser /path/to/chrome"
