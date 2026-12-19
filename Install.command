#!/bin/bash
# Run from Finder or from the original full Git clone. Never replace a checkout.
set -euo pipefail
cd "$(dirname "$0")"
if [[ ! -d .git ]]; then
  echo '请按 README 从 GitHub 完整克隆到长期保留的目录。已有安装请回原仓库运行。' >&2
  exit 1
fi
if ! command -v node >/dev/null; then
  echo '请安装 Node.js 22 或更新版本，再从能运行 node 的终端执行 ./Install.command。' >&2
  exit 1
fi
node scripts/setup-macos.mjs --standalone
node scripts/setup-macos.mjs --standalone --doctor
open "$HOME/Applications/MindFlow.app"
