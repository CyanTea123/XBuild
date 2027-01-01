#!/usr/bin/env bash
# Download a Node.js >= 22.19 binary into .linux-build/runtime/node-dir/node so
# Tauri can bundle it as the `runtime/node` resource (see tauri.linux.conf.json).
set -euo pipefail

NODE_VERSION="${XBUILD_NODE_VERSION:-22.22.2}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DEST="$ROOT/.linux-build/runtime/node-dir"
NODE="$DEST/node"

if [ -x "$NODE" ] && [ "$("$NODE" -v)" = "v$NODE_VERSION" ]; then
  echo "bundled node v$NODE_VERSION already present at $NODE"
  exit 0
fi

case "$(uname -m)" in
  x86_64) NODE_ARCH="x64" ;;
  aarch64 | arm64) NODE_ARCH="arm64" ;;
  *)
    echo "error: unsupported architecture $(uname -m)" >&2
    exit 1
    ;;
esac

URL="https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "downloading $URL"
curl -fsSL --retry 3 "$URL" -o "$TMP/node.tar.xz"
tar -xJf "$TMP/node.tar.xz" --touch -C "$TMP" --strip-components=2 \
  "node-v${NODE_VERSION}-linux-${NODE_ARCH}/bin/node"

mkdir -p "$DEST"
mv "$TMP/node" "$NODE"
chmod +x "$NODE"
echo "bundled node: $("$NODE" -v)"
