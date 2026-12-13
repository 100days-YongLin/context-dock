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

if [[ -z "$TOKEN" ]]; then
  TOKEN="$(openssl rand -hex 16 2>/dev/null || head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
fi

mkdir -p "$DATA_DIR"

SERVICE_FILE="/etc/systemd/system/mindflow-hub.service"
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
Environment=MINDFLOW_TOKEN=${TOKEN}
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
echo "MindFlow 24/7 Ubuntu Hub is ONLINE"
echo "------------------------------------------------------------------"
echo "Local Listen : http://0.0.0.0:${PORT}"
echo "Auth Token   : ${TOKEN}"
echo "Data Dir     : ${DATA_DIR}"
echo "------------------------------------------------------------------"
echo "1) Expose http://127.0.0.1:${PORT} via Nginx / Caddy / Cloudflare / FRP."
echo "2) On your 24/7 Mac Mini, run:"
echo "   bash mindflow-hub/deploy/install-mac-worker.sh \\"
echo "     --hub https://<YOUR_UBUNTU_ENDPOINT> \\"
echo "     --token ${TOKEN} \\"
echo "     --id mac-mini --name \"Mac Mini\""
echo "3) On your MacBook Pro Orca canvas, click [独立后端 Hub] and paste"
echo "   the same URL & Token — MacBook Pro will join automatically whenever open."
echo "=================================================================="
