#!/usr/bin/env bash
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
ORCA_BIN="/Applications/Orca.app/Contents/Resources/bin/orca"

if ! lsof -iTCP:18960 -sTCP:LISTEN -t >/dev/null 2>&1; then
  nohup /usr/local/bin/node "$ROOT_DIR/context-dock-plugin/src/dashboard-server.mjs" >/tmp/contextdock-dashboard.log 2>&1 &
  sleep 0.5
fi

if [ -x "$ORCA_BIN" ]; then
  env -u ORCA_SHARED_TOOL_PROCESS_PROVIDER -u ORCA_STRUCTURED_SESSION -u ORCA_PROVIDER_TREE \
    "$ORCA_BIN" tab create --environment local --url "http://127.0.0.1:18960" --json >/dev/null || open "http://127.0.0.1:18960"
else
  open "http://127.0.0.1:18960"
fi
echo "ContextDock 全宽三栏总控台已打开: http://127.0.0.1:18960"
