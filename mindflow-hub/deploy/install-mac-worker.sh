#!/usr/bin/env bash
# ==============================================================================
# MindFlow Compute Worker — macOS (Mac Mini 24/7 launchd Installer)
# Starts headless `orca serve --supervise` + `worker-agent.mjs` automatically on boot
# so your Mac Mini stays online 24/7 for commuting phone & remote Ubuntu Hub dispatches.
# ==============================================================================
set -euo pipefail

HUB_URL="${MINDFLOW_HUB_URL:-}"
TOKEN="${MINDFLOW_TOKEN:-}"
WORKER_ID="${MINDFLOW_WORKER_ID:-mac-mini}"
WORKER_NAME="${MINDFLOW_WORKER_NAME:-Mac Mini}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --hub) HUB_URL="$2"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    --id) WORKER_ID="$2"; shift 2 ;;
    --name) WORKER_NAME="$2"; shift 2 ;;
    *) shift ;;
  esac
done

if [[ -z "$HUB_URL" ]]; then
  echo "Usage: bash install-mac-worker.sh --hub https://<ubuntu-endpoint> [--token <token>] [--id mac-mini] [--name \"Mac Mini\"]"
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HUB_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
NODE_BIN="$(command -v node || echo /usr/local/bin/node)"
ORCA_BIN="/Applications/Orca.app/Contents/Resources/bin/orca"

if [[ ! -x "$ORCA_BIN" ]]; then
  ORCA_BIN="$(command -v orca || true)"
fi
if [[ -z "$ORCA_BIN" ]]; then
  echo "Error: Orca CLI not found. Please install Orca.app in /Applications/Orca.app first."
  exit 1
fi

LAUNCH_AGENTS_DIR="$HOME/Library/LaunchAgents"
mkdir -p "$LAUNCH_AGENTS_DIR" "$HOME/.mindflow-worker/logs"

ORCA_PLIST="$LAUNCH_AGENTS_DIR/com.contextdock.orca-headless.plist"
WORKER_PLIST="$LAUNCH_AGENTS_DIR/com.contextdock.mindflow-worker.plist"

cat > "$ORCA_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.contextdock.orca-headless</string>
  <key>ProgramArguments</key>
  <array>
    <string>${ORCA_BIN}</string>
    <string>serve</string>
    <string>--supervise</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>ORCA_SERVE_RUNTIME</key>
    <string>orcad</string>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${HOME}/.mindflow-worker/logs/orca-serve.log</string>
  <key>StandardErrorPath</key>
  <string>${HOME}/.mindflow-worker/logs/orca-serve.err.log</string>
</dict>
</plist>
EOF

cat > "$WORKER_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.contextdock.mindflow-worker</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>${HUB_DIR}/worker-agent.mjs</string>
    <string>--hub</string>
    <string>${HUB_URL}</string>
    <string>--token</string>
    <string>${TOKEN}</string>
    <string>--id</string>
    <string>${WORKER_ID}</string>
    <string>--name</string>
    <string>${WORKER_NAME}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>ORCA_CLI_COMMAND</key>
    <string>${ORCA_BIN}</string>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${HOME}/.mindflow-worker/logs/worker.log</string>
  <key>StandardErrorPath</key>
  <string>${HOME}/.mindflow-worker/logs/worker.err.log</string>
</dict>
</plist>
EOF

launchctl unload "$ORCA_PLIST" 2>/dev/null || true
launchctl unload "$WORKER_PLIST" 2>/dev/null || true
launchctl load -w "$ORCA_PLIST"
launchctl load -w "$WORKER_PLIST"

echo ""
echo "=================================================================="
echo "Mac Compute Worker (${WORKER_NAME}) registered & running via launchd"
echo "Connected Hub : ${HUB_URL}"
echo "Logs          : ~/.mindflow-worker/logs/worker.log"
echo "=================================================================="
