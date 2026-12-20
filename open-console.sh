#!/usr/bin/env bash
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
ORCA_BIN="${ORCA_CLI_COMMAND:-/Applications/Orca.app/Contents/Resources/bin/orca}"
URL='http://127.0.0.1:18960'

# Opening the canvas must never install, replace or restart a service.
cd "$ROOT_DIR"
web=0
standalone="${MINDFLOW_STANDALONE:-0}"
for arg in "$@"; do
  case "$arg" in
    --web) web=1 ;;
    --standalone) standalone=1 ;;
    *) echo "用法：./open-console.sh [--web] [--standalone]" >&2; exit 2 ;;
  esac
done
doctor() {
  if [[ "$standalone" == 1 ]]; then node "$1" --standalone --doctor
  else node "$1" --doctor; fi
}
APP="$HOME/Applications/MindFlow.app"
if [[ "$web" == 0 && -f scripts/setup-macos.mjs && ( -e "$APP" || -L "$APP" ) ]]; then
  doctor scripts/setup-macos.mjs
  open "$APP"
  echo "已打开 MindFlow.app"
  exit 0
fi
doctor scripts/setup.mjs
if [[ "$standalone" == 1 || ! -x "$ORCA_BIN" || ( -f scripts/setup.mjs && ! -f context-dock-plugin/orca-plugin.json ) ]]; then
  open "$URL"
else
  env -u ORCA_SHARED_TOOL_PROCESS_PROVIDER -u ORCA_STRUCTURED_SESSION -u ORCA_PROVIDER_TREE \
    "$ORCA_BIN" tab create --environment local --url "$URL" --json >/dev/null || open "$URL"
fi
echo "MindFlow 画布已打开 $URL"
