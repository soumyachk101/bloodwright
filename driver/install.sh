#!/bin/sh
# Builds the native client and puts it on PATH as `bloodwright`.
# Usage: driver/install.sh [bin-directory]
set -eu
driver=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
bin=${1:-"$HOME/.local/bin"}
(cd "$driver" && blood build --opt 3 -o build/bloodwright)
mkdir -p "$bin"
ln -sf "$driver/build/bloodwright" "$bin/bloodwright"
printf 'Installed %s. Keep it before any npm bloodwright on PATH.\n' "$bin/bloodwright"
