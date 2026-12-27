#!/usr/bin/env bash
# ==============================================================================
# MindFlow Standalone Hub — Ubuntu 24/7 One-Command systemd Installer
# Run on your Ubuntu server:
#   bash mindflow-hub/deploy/install-ubuntu-hub.sh --port 18960
# ==============================================================================
set -euo pipefail

PORT="${MINDFLOW_PORT:-18960}"
TOKEN="${MINDFLOW_TOKEN:-}"
DATA_DIR="${MINDFLOW_DATA_DIR:-$HOME/.mindflow-hub/data}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port) PORT="$2"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    --data-dir) DATA_DIR="$2"; shift 2 ;;
    *) shift ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HUB_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
NODE_BIN="$(command -v node || true)"

if [[ -z "$NODE_BIN" ]]; then
  echo "Error: Node.js (>= 18) not found on this Ubuntu machine."
  echo "Install via: curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - && sudo apt-get install -y nodejs"
  exit 1
fi

if [[ ! -r "$HUB_DIR/direct-quota-rpc.mjs" ]]; then
  echo "Missing Hub module direct-quota-rpc.mjs" >&2
  exit 1
fi

SERVICE_FILE="/etc/systemd/system/mindflow-hub.service"
SECRET_FILE="/etc/mindflow-hub.env"
# Keep an existing key on upgrades, including the original inline unit format.
if [[ -z "$TOKEN" && -f "$SERVICE_FILE" ]] && ! grep -Fxq "EnvironmentFile=$SECRET_FILE" "$SERVICE_FILE"; then
  TOKEN="$(sudo sed -n 's/^Environment=MINDFLOW_TOKEN=//p' "$SERVICE_FILE")"
  if [[ -z "$TOKEN" ]]; then
    echo 'Existing service has a custom configuration. Provide MINDFLOW_TOKEN explicitly.' >&2
    exit 1
  fi
fi
if [[ -z "$TOKEN" && ! -f "$SECRET_FILE" ]]; then
  if [[ -f "$SERVICE_FILE" ]]; then
    echo 'Existing service credential file is missing. Provide MINDFLOW_TOKEN explicitly.' >&2
    exit 1
  fi
  TOKEN="$(openssl rand -hex 16)"
fi
if [[ -n "$TOKEN" ]]; then
  if [[ "$TOKEN" == *$'\n'* || "$TOKEN" == *$'\r'* || "$TOKEN" == *"'"* ]]; then
    echo 'Use a single-line MINDFLOW_TOKEN without single quotes.' >&2
    exit 1
  fi
  printf "MINDFLOW_TOKEN='%s'\n" "$TOKEN" | sudo install -m 600 /dev/stdin "$SECRET_FILE"
fi
unset TOKEN MINDFLOW_TOKEN
mkdir -p "$DATA_DIR"

RUN_USER="$(whoami)"

echo "Installing systemd service: $SERVICE_FILE ..."
sudo tee "$SERVICE_FILE" > /dev/null <<EOF
[Unit]
Description=MindFlow 24/7 Standalone AI Context & Workflow Hub
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${RUN_USER}
WorkingDirectory=${HUB_DIR}
Environment=NODE_ENV=production
Environment=MINDFLOW_PORT=${PORT}
Environment=MINDFLOW_BIND=0.0.0.0
EnvironmentFile=${SECRET_FILE}
Environment=MINDFLOW_DATA_DIR=${DATA_DIR}
ExecStart=${NODE_BIN} ${HUB_DIR}/server.mjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable mindflow-hub.service
sudo systemctl restart mindflow-hub.service

echo ""
echo "=================================================================="
echo "MindFlow Hub service installed. Check with systemctl is-active mindflow-hub.service"
echo "Local listen  : http://0.0.0.0:${PORT}"
echo "Credential    : ${SECRET_FILE} (root only; keep private)"
echo "Data directory: ${DATA_DIR}"
echo "Restrict network access before connecting devices. Use HTTPS for remote access."
echo "In MindFlow, open 运行设备 → 连接 Hub. For a dedicated macOS worker,"
echo "set MINDFLOW_HUB_URL and MINDFLOW_TOKEN privately, then run:"
echo "  bash mindflow-hub/deploy/install-mac-worker.sh"
