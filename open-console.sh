#!/usr/bin/env bash
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
ORCA_BIN="/Applications/Orca.app/Contents/Resources/bin/orca"

if ! curl -fs http://127.0.0.1:18960/api/health | grep -q context-dock-local; then
  "$ROOT_DIR/scripts/install-dashboard.sh"
fi

if [ -x "$ORCA_BIN" ]; then
  env -u ORCA_SHARED_TOOL_PROCESS_PROVIDER -u ORCA_STRUCTURED_SESSION -u ORCA_PROVIDER_TREE \
    "$ORCA_BIN" tab create --environment local --url "http://127.0.0.1:18960" --json >/dev/null || open "http://127.0.0.1:18960"
else
  open "http://127.0.0.1:18960"
fi
echo "ContextDock 全宽三栏总控台已打开: http://127.0.0.1:18960"
