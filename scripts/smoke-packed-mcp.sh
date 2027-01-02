#!/bin/sh
# Installs a packed bloodwright-core in a clean Ubuntu 22.04 container and opens a page with `npx bloodwright mcp`.
# Usage: scripts/smoke-packed-mcp.sh <bloodwright-core.tgz>
set -eu
package=$(realpath -- "$1")
scripts=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
node=$(dirname -- "$(dirname -- "$(node -p 'fs.realpathSync(process.execPath)')")")

docker run --rm -i -v "$package:/bloodwright-core.tgz:ro" -v "$scripts:/scripts:ro" -v "$node:/opt/node:ro" ubuntu:22.04 sh -eu <<'EOF'
export PATH="/opt/node/bin:$PATH"
mkdir /app
cd /app
npm init -y > /dev/null
npm install --no-audit --no-fund /bloodwright-core.tgz playwright@1.66.1
npx playwright install --with-deps --no-shell chromium > /dev/null
# Chromium's sandbox does not run as root.
cat > /usr/local/bin/chromium <<SH
#!/bin/sh
exec "$(node -p 'require("playwright").chromium.executablePath()')" --no-sandbox "\$@"
SH
chmod +x /usr/local/bin/chromium
export BLOODWRIGHT_BROWSER_PATH=/usr/local/bin/chromium
node /scripts/smoke-packed-mcp.mjs /app
EOF
