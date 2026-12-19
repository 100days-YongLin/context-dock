#!/usr/bin/env bash
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
ORCA_BIN="${ORCA_CLI_COMMAND:-/Applications/Orca.app/Contents/Resources/bin/orca}"
URL='http://127.0.0.1:18960'

# Opening the canvas must never install, replace or restart a service.
cd "$ROOT_DIR"
if [[ $# -gt 1 || ( $# -eq 1 && "$1" != --web ) ]]; then
  echo "用法：./open-console.sh [--web]" >&2
  exit 2
fi
APP="$HOME/Applications/MindFlow.app"
if [[ $# -eq 0 && -f scripts/setup-macos.mjs && ( -e "$APP" || -L "$APP" ) ]]; then
  node scripts/setup-macos.mjs --doctor
  open "$APP"
  echo "已打开 MindFlow.app"
  exit 0
fi
node scripts/setup.mjs --doctor
if [[ ! -x "$ORCA_BIN" || ( -f scripts/setup.mjs && ! -f context-dock-plugin/orca-plugin.json ) ]]; then
  open "$URL"
else
  env -u ORCA_SHARED_TOOL_PROCESS_PROVIDER -u ORCA_STRUCTURED_SESSION -u ORCA_PROVIDER_TREE \
    "$ORCA_BIN" tab create --environment local --url "$URL" --json >/dev/null || open "$URL"
fi
echo "MindFlow 画布已打开 $URL"
