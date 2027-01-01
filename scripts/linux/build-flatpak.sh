#!/usr/bin/env bash
# Build a single-file Flatpak bundle (com.xbuild.desktop) from an existing
# Tauri release directory (the one containing `xbuild` and its resources).
#
# Usage: build-flatpak.sh [RELEASE_DIR]
#   RELEASE_DIR defaults to the first existing Tauri release dir.
#   Output dir: $XBUILD_OUT_DIR (default: $ROOT/ci-out)
#
# The GNOME runtime is only needed to *run* the bundle, not to build it.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
APP_ID="com.xbuild.desktop"
RUNTIME_VERSION="${XBUILD_FLATPAK_RUNTIME:-50}"
RUNTIME="org.gnome.Platform/x86_64/${RUNTIME_VERSION}"

RELEASE_DIR="${1:-}"
if [ -z "$RELEASE_DIR" ]; then
  for cand in \
    "$ROOT/apps/desktop/src-tauri/target/release" \
    "$ROOT/apps/desktop/src-tauri/target/x86_64-unknown-linux-gnu/release"; do
    if [ -x "$cand/xbuild" ]; then
      RELEASE_DIR="$cand"
      break
    fi
  done
fi
if [ -z "$RELEASE_DIR" ] || [ ! -x "$RELEASE_DIR/xbuild" ]; then
  echo "error: cannot locate Tauri release dir (expected an executable 'xbuild')." >&2
  echo "       Pass it as the first argument." >&2
  exit 1
fi

OUT_DIR="${XBUILD_OUT_DIR:-$ROOT/ci-out}"
VERSION="$(node -e 'console.log(require(process.argv[1]).version)' "$ROOT/package.json")"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
APPDIR="$WORK/appdir"
FILES="$APPDIR/files"
mkdir -p "$FILES/bin" "$FILES/lib/XBuild" "$FILES/libexec/git-core" \
  "$FILES/share/applications" "$FILES/share/metainfo" \
  "$FILES/share/icons/hicolor"

# 1. Main binary + Tauri resources (host, pi-core, node_modules, desktop, runtime, ...)
cp "$RELEASE_DIR/xbuild" "$FILES/bin/xbuild"
chmod +x "$FILES/bin/xbuild"
for d in host pi-core node_modules desktop runtime gstreamer-1.0; do
  if [ -d "$RELEASE_DIR/$d" ]; then
    cp -r "$RELEASE_DIR/$d" "$FILES/lib/XBuild/$d"
  fi
done

# 2. Bundle git: the host shells out to it and the GNOME runtime has none.
GIT_BIN="$(command -v git || true)"
if [ -n "$GIT_BIN" ]; then
  GIT_EXEC="$(git --exec-path)"
  cp -r "$GIT_EXEC/." "$FILES/libexec/git-core/"
  cp "$GIT_BIN" "$FILES/bin/git.real"
  chmod +x "$FILES/bin/git.real"
  cat > "$FILES/bin/git" <<'WRAP'
#!/bin/sh
export GIT_EXEC_PATH=/app/libexec/git-core
exec /app/bin/git.real "$@"
WRAP
  chmod +x "$FILES/bin/git"
else
  echo "warning: git not found on build host; flatpak bundle will lack bundled git" >&2
fi

# 3. Desktop entry + AppStream metadata
cat > "$FILES/share/applications/$APP_ID.desktop" <<EOF
[Desktop Entry]
Categories=Development;
Comment=XBuild desktop shell (Tauri)
Exec=xbuild
StartupWMClass=xbuild
Icon=$APP_ID
Name=XBuild
Terminal=false
Type=Application
EOF

cat > "$FILES/share/metainfo/$APP_ID.metainfo.xml" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<component type="desktop-application">
  <id>$APP_ID</id>
  <name>XBuild</name>
  <summary>XBuild desktop shell</summary>
  <metadata_license>CC0-1.0</metadata_license>
  <project_license>Proprietary</project_license>
  <launchable type="desktop-id">$APP_ID.desktop</launchable>
  <description>
    <p>XBuild desktop application.</p>
  </description>
  <content_rating type="oars-1.1"/>
</component>
EOF

# 4. Icons from the Tauri icon set
ICONS="$ROOT/apps/desktop/src-tauri/icons"
for spec in \
  "32x32.png:32x32" \
  "64x64.png:64x64" \
  "128x128.png:128x128" \
  "128x128@2x.png:128x128@2x" \
  "icon.png:512x512"; do
  src="${spec%%:*}"
  dst="${spec##*:}"
  if [ -f "$ICONS/$src" ]; then
    mkdir -p "$FILES/share/icons/hicolor/$dst/apps"
    cp "$ICONS/$src" "$FILES/share/icons/hicolor/$dst/apps/$APP_ID.png"
  fi
done

# 5. Flatpak metadata + sandbox permissions / environment
cat > "$APPDIR/metadata" <<EOF
[Application]
name=$APP_ID
runtime=$RUNTIME
sdk=$RUNTIME
command=xbuild
EOF

flatpak build-finish "$APPDIR" \
  --command=xbuild \
  --share=ipc \
  --share=network \
  --socket=wayland \
  --socket=fallback-x11 \
  --socket=x11 \
  --device=dri \
  --filesystem=home \
  --filesystem=/tmp \
  --env=GIT_EXEC_PATH=/app/libexec/git-core \
  --talk-name=org.freedesktop.Notifications \
  --talk-name=org.freedesktop.portal.Desktop

# 6. Export single-commit repo and bundle it
REPO="$WORK/repo"
flatpak build-export --disable-sandbox "$REPO" "$APPDIR"
mkdir -p "$OUT_DIR"
flatpak build-bundle "$REPO" "$OUT_DIR/XBuild_${VERSION}.flatpak" "$APP_ID"
ls -lh "$OUT_DIR/XBuild_${VERSION}.flatpak"
