#!/usr/bin/env bash
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
ORCA_BIN="${ORCA_CLI_COMMAND:-/Applications/Orca.app/Contents/Resources/bin/orca}"
URL='http://127.0.0.1:18960'

# Opening the canvas must never install, replace or restart a service.
cd "$ROOT_DIR"
node scripts/setup.mjs --doctor
env -u ORCA_SHARED_TOOL_PROCESS_PROVIDER -u ORCA_STRUCTURED_SESSION -u ORCA_PROVIDER_TREE \
  "$ORCA_BIN" tab create --environment local --url "$URL" --json >/dev/null || open "$URL"
echo "MindFlow 画布已打开 $URL"
