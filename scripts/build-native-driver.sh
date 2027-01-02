#!/bin/sh
set -eu

if [ "$#" -ne 1 ]; then
    printf 'Usage: %s <output-path>\n' "$0" >&2
    exit 2
fi

case "$1" in
    /*) output=$1 ;;
    *) output=$PWD/$1 ;;
esac
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
version=$(sed -n 's/^[[:space:]]*toolchain[[:space:]]*=[[:space:]]*"\([^"]*\)".*$/\1/p' "$root/driver/blood.toml")
version=${version:-0.0.26}

target="$(uname -s)-$(uname -m)"
case "$target" in
    Linux-x86_64) asset_platform=linux-x86_64 ;;
    Linux-aarch64|Linux-arm64) asset_platform=linux-arm64 ;;
    Darwin-arm64) asset_platform=macos-arm64 ;;
    *) printf 'Unsupported Blood toolchain target: %s\n' "$target" >&2; exit 1 ;;
esac

asset=blood-$version-$asset_platform.tar.gz
url=https://github.com/anomalyco/blood/releases/download/v$version
toolchain=$(mktemp -d)
trap 'rm -rf "$toolchain"' EXIT
trap 'exit 1' HUP INT TERM
curl --fail --silent --show-error --location --retry 3 -o "$toolchain/$asset" "$url/$asset"
curl --fail --silent --show-error --location --retry 3 -o "$toolchain/SHA256SUMS.txt" "$url/SHA256SUMS.txt"
(
    cd "$toolchain"
    awk -v asset="$asset" '$2 == asset || $2 == "*" asset { print; matches++ } END { if (matches != 1) exit 1 }' \
        SHA256SUMS.txt > checksum
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum -c checksum
    else
        shasum -a 256 -c checksum
    fi
    tar -xzf "$asset"
)

mkdir -p "$(dirname -- "$output")"
cd "$root/driver"
export BLOOD_CPU=${BLOOD_CPU:-generic}
# Packed relative relocations make glibc older than 2.36 refuse the binary.
export BLOOD_NO_RELR=1
"$toolchain/blood" check
"$toolchain/blood" test
"$toolchain/blood" build --opt 3 -o "$output"
chmod +x "$output"
