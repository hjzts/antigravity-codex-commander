#!/usr/bin/env bash
set -euo pipefail

DEST_DIR="${GEMINI_CONFIG_DIR:-$HOME/.gemini/config}/plugins/codex-commander"

DASH_JSON="${CODEX_HOME:-$HOME/.codex}/antigravity-commander/dashboard.json"
if [ -f "$DASH_JSON" ] && command -v python3 >/dev/null 2>&1; then
  OLD_PID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("pid") or "")' "$DASH_JSON" 2>/dev/null || true)"
  if [ -n "$OLD_PID" ]; then
    kill -15 "$OLD_PID" 2>/dev/null || true
  fi
fi

if [ -d "$DEST_DIR" ]; then
  rm -rf "$DEST_DIR"
  echo "✔ Removed plugin directory: ${DEST_DIR}"
else
  echo "Plugin directory not found: ${DEST_DIR}"
fi
echo "Note: Runtime job logs & settings under ~/.codex/antigravity-commander/ were preserved."
