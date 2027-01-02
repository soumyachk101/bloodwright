#!/usr/bin/env bash
# Rebuilds packages/bloodwright/playwright-selectors.js from Playwright's own selector parser and engines,
# packages/bloodwright/playwright-picker.js from its highlight, element picker and selector generator, and
# packages/bloodwright/playwright-webauthn.js from its virtual authenticator.
# Usage: bash scripts/playwright-selectors/build.sh   (needs git, node, npx, python3, network)
set -euo pipefail
version=1.66.1
here=$(cd "$(dirname "$0")" && pwd)
target=$here/../../packages/bloodwright
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
git -c advice.detachedHead=false clone -q --depth 1 --branch "v$version" https://github.com/microsoft/playwright "$work/playwright"
packages=$work/playwright/packages
python3 "$here/extract.py" "$packages/injected/src/injectedScript.ts" > "$work/engines.ts"
echo "export { parseSelector, visitAllSelectorParts } from '@isomorphic/selectorParser';" > "$work/parser.ts"
cat > "$work/strings.ts" <<'TS'
export { asLocator } from '@isomorphic/locatorGenerators';
export { getByAltTextSelector, getByLabelSelector, getByPlaceholderSelector, getByTestIdSelector, getByTextSelector, getByTitleSelector } from '@isomorphic/locatorUtils';
export { stringifySelector } from '@isomorphic/selectorParser';
export { escapeForTextSelector } from '@isomorphic/stringUtils';
TS
cat > "$work/picker.ts" <<'TS'
import { InjectedScript } from '@injected/injectedScript';
import { Recorder } from '@injected/recorder/recorder';
export const create = (testIdAttributeName: string, customEngines: { name: string, source: string }[]) => {
  const injected = new InjectedScript(window, {
    isUnderTest: false, sdkLanguage: 'javascript', frameSeq: 0, testIdAttributeName, stableRafCount: 1, browserName: 'chromium',
    isUtilityWorld: true, customEngines,
  });
  return { injected, createRecorder: () => new Recorder(injected, { hideToolbar: true }) };
};
TS
echo "export { inject } from '@injected/webAuthn';" > "$work/webauthn.ts"
bundle() {
  npx --yes esbuild@0.28.2 "$work/$1.ts" --bundle --minify --charset=ascii --legal-comments=none --log-level=warning \
    "--alias:@isomorphic=$packages/isomorphic" "--alias:@injected=$packages/injected/src" "${@:2}"
}
bundle parser --format=esm --platform=neutral > "$work/parser.js"
bundle engines --format=iife --global-name=bundle > "$work/engines.js"
bundle strings --format=esm --platform=neutral > "$work/strings.js"
bundle picker --format=iife --global-name=bundle --loader:.css=text > "$work/picker.js"
bundle webauthn --format=iife --global-name=bundle > "$work/webauthn.js"
WORK=$work VERSION=$version TARGET=$target node <<'NODE'
const { readFileSync, writeFileSync } = require('node:fs');
const { WORK, VERSION, TARGET } = process.env;
const engines = '(() => {' + readFileSync(WORK + '/engines.js', 'utf8').trim() + 'return bundle.engines})()';
const notice = readFileSync(WORK + '/playwright/NOTICE', 'utf8').trim().split('\n').map(line => (' * ' + line).trimEnd()).join('\n');
const header = (title, changes) => `/**
 * Playwright ${VERSION}'s ${title}, from https://github.com/microsoft/playwright.
 * Changed from the original: scripts/playwright-selectors ${changes}.
 *
${notice}
 *
 * Copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

`;
writeFileSync(TARGET + '/playwright-selectors.js', header('selector parser and selector engines',
  'takes the engines out of InjectedScript, lets them run one\n * selector part at a time, and bundles and minifies them') + `/** An expression for the page that creates the selector engines. */
export const enginesSource = ${JSON.stringify(engines)};
${readFileSync(WORK + '/parser.js', 'utf8')}`);
writeFileSync(TARGET + '/playwright-picker.js', header('highlight, element picker and selector generator', 'bundles and minifies them') + `/** An expression for the page that creates the highlight and the element picker. */
export const pickerSource = ${JSON.stringify('(() => {' + readFileSync(WORK + '/picker.js', 'utf8').trim() + 'return bundle.create})()')};
${readFileSync(WORK + '/strings.js', 'utf8')}`);
writeFileSync(TARGET + '/playwright-webauthn.js', header('virtual WebAuthn authenticator', 'bundles and minifies its page side') + `/** A script that answers navigator.credentials in the page through the __pwWebAuthnBinding function. */
export const webAuthnSource = ${JSON.stringify('(() => {' + readFileSync(WORK + '/webauthn.js', 'utf8').trim() + 'bundle.inject(globalThis)})()')};
`);
NODE
