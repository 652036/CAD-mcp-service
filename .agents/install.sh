#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

# Ensure ~/.local/bin is on PATH in non-interactive shells as well.
mkdir -p "$HOME/.local/bin"
if [ -f "$HOME/.bashrc" ]; then
  sed -i '/case \$- in/,/esac/d' "$HOME/.bashrc" 2>/dev/null || true
fi
touch "$HOME/.bashrc"
grep -qxF 'export PATH="$HOME/.local/bin:$PATH"' "$HOME/.bashrc" || \
  echo 'export PATH="$HOME/.local/bin:$PATH"' >> "$HOME/.bashrc"
export PATH="$HOME/.local/bin:$PATH"

# Install Node.js dependencies and build dist/index.js.
npm ci --no-audit --no-fund
npm run build

# Materialize gitignored local mcp.config.json if absent.
if [ ! -f "$REPO_ROOT/mcp.config.json" ] && [ -f "$REPO_ROOT/mcp.config.example.json" ]; then
  node -e '
    const fs = require("node:fs");
    const cfg = fs.readFileSync("mcp.config.example.json", "utf8")
      .replaceAll("${workspaceFolder}", process.cwd());
    fs.writeFileSync("mcp.config.json", cfg);
  '
fi

# On Linux, ensure LibreDWG CLI tools (dwg2dxf / dxf2dwg) are installed for DWG import/export.
if [ "$(uname -s)" = "Linux" ] && { ! command -v dwg2dxf >/dev/null 2>&1 || ! command -v dxf2dwg >/dev/null 2>&1; }; then
  LIBREDWG_VERSION="0.15"
  TARBALL="libredwg-${LIBREDWG_VERSION}.tar.xz"
  LIBREDWG_SHA256="fa24ad4798fcb68ac3432bc6658f037a58d094bde764fa2ca32d86a25266b48d"
  URL="https://github.com/LibreDWG/libredwg/releases/download/${LIBREDWG_VERSION}/${TARBALL}"

  if command -v apt-get >/dev/null 2>&1 && { ! command -v gcc >/dev/null 2>&1 || ! command -v make >/dev/null 2>&1 || ! command -v xz >/dev/null 2>&1; }; then
    SUDO=""
    if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then
      SUDO="sudo"
    fi
    $SUDO env DEBIAN_FRONTEND=noninteractive apt-get update -qq
    $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends build-essential xz-utils ca-certificates curl
  fi

  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "$TMP_DIR"' EXIT

  if ! curl -fsSL "$URL" -o "$TMP_DIR/$TARBALL"; then
    gh release download "$LIBREDWG_VERSION" -R LibreDWG/libredwg -p "$TARBALL" -D "$TMP_DIR" --clobber
  fi

  if ! (cd "$TMP_DIR" && printf '%s  %s\n' "$LIBREDWG_SHA256" "$TARBALL" | sha256sum --check --status); then
    printf 'LibreDWG %s archive failed SHA-256 verification.\n' "$LIBREDWG_VERSION" >&2
    exit 1
  fi

  tar -xf "$TMP_DIR/$TARBALL" -C "$TMP_DIR"
  (
    cd "$TMP_DIR/libredwg-${LIBREDWG_VERSION}"
    ./configure --prefix="$HOME/.local" --disable-bindings --disable-shared --enable-static --disable-docs
    make -j"$(nproc)"
    make install
  )

  strip "$HOME/.local/bin/dwg2dxf" "$HOME/.local/bin/dxf2dwg" "$HOME/.local/bin/dwgadd" \
    "$HOME/.local/bin/dwgread" "$HOME/.local/bin/dwgwrite" "$HOME/.local/bin/dxfread" \
    "$HOME/.local/bin/dxfwrite" "$HOME/.local/bin/dwgbmp" "$HOME/.local/bin/dwg2SVG" \
    "$HOME/.local/bin/dwglayers" "$HOME/.local/bin/dwggrep" "$HOME/.local/bin/dwgrewrite" 2>/dev/null || true
fi
