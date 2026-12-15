#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_MJS="${SCRIPT_DIR}/codex-ctl.mjs"

if command -v node >/dev/null 2>&1; then
  exec node "$TARGET_MJS" "$@"
fi

if [ -n "${ANTIGRAVITY_NODE_PATH:-}" ] && [ -x "${ANTIGRAVITY_NODE_PATH}" ]; then
  exec "${ANTIGRAVITY_NODE_PATH}" "$TARGET_MJS" "$@"
fi

case "$(uname -s)" in
  Darwin)
    AGY_NODE="${ANTIGRAVITY_USER_DATA_DIR:-$HOME/Library/Application Support/Antigravity}/bin/agy-node"
    if [ -x "$AGY_NODE" ]; then
      exec "$AGY_NODE" "$TARGET_MJS" "$@"
    fi
    if [ -x "/Applications/Antigravity.app/Contents/MacOS/Antigravity" ]; then
      exec env ELECTRON_RUN_AS_NODE=1 "/Applications/Antigravity.app/Contents/MacOS/Antigravity" "$TARGET_MJS" "$@"
    fi
    ;;
  *)
    AGY_NODE="${ANTIGRAVITY_USER_DATA_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/Antigravity}/bin/agy-node"
    if [ -x "$AGY_NODE" ]; then
      exec "$AGY_NODE" "$TARGET_MJS" "$@"
    fi
    ;;
esac

echo '{"ok":false,"error":"Node.js runtime not found. Please install Node.js 20+ or launch from Google Antigravity."}' >&2
exit 1
