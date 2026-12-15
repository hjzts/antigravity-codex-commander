#!/usr/bin/env bash
set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST_ROOT="${GEMINI_CONFIG_DIR:-$HOME/.gemini/config}/plugins"
DEST_DIR="${DEST_ROOT}/codex-commander"

mkdir -p "$DEST_DIR"

for item in plugin.json README.md README_EN.md LICENSE assets lib skills sidecars; do
  if [ -e "${SRC_DIR}/${item}" ]; then
    rm -rf "${DEST_DIR:?}/${item}"
    cp -R "${SRC_DIR}/${item}" "${DEST_DIR}/${item}"
  fi
done

chmod +x "${DEST_DIR}/skills/codex-commander/scripts/codex-ctl.sh" \
         "${DEST_DIR}/skills/codex-commander/scripts/codex-ctl.mjs" \
         "${DEST_DIR}/lib/codex-guardian.py" 2>/dev/null || true

# Hot-reload running Control Tower sidecar if active
DASH_JSON="${CODEX_HOME:-$HOME/.codex}/antigravity-commander/dashboard.json"
if [ -f "$DASH_JSON" ] && command -v python3 >/dev/null 2>&1; then
  OLD_PID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("pid") or "")' "$DASH_JSON" 2>/dev/null || true)"
  if [ -n "$OLD_PID" ]; then
    kill -15 "$OLD_PID" 2>/dev/null || true
  fi
fi

echo "✔ Codex Commander installed to: ${DEST_DIR}"
echo "  Open in Antigravity chat via: sidecar://codex-commander/tower/"
