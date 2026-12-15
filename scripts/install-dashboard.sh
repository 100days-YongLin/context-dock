#!/bin/bash
# Per-user, loopback only. Re-running upgrades the same launchd job.
set -euo pipefail
cd "$(dirname "$0")/.."
label=local.context-dock.dashboard
domain="gui/$(id -u)"
plist="$HOME/Library/LaunchAgents/$label.plist"
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
python3 - "$label" "$plist" "$(command -v node)" <<'PY'
import os, pathlib, plistlib, sys
label, plist, node = sys.argv[1:]
root = pathlib.Path.cwd()
log = str(pathlib.Path.home() / 'Library/Logs' / (label + '.log'))
with open(plist+'.new','wb') as out:
    plistlib.dump(dict(Label=label, RunAtLoad=True, KeepAlive=True, ThrottleInterval=10,
        WorkingDirectory=str(root), StandardErrorPath=log, StandardOutPath=log,
        EnvironmentVariables=dict(PATH='/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin',MINDFLOW_FIXED_PORT='1'),
        ProgramArguments=[node,str(root/'context-dock-plugin/src/dashboard-server.mjs')]),out)
os.replace(plist+'.new',plist)
PY
if launchctl print "$domain/$label" >/dev/null 2>&1; then launchctl bootout "$domain/$label"; fi
launchctl bootstrap "$domain" "$plist"
for i in {1..60}; do
  if curl -fs http://127.0.0.1:18960/api/health | grep -q context-dock-local; then exit 0; fi
  sleep .25
done
echo "MindFlow failed to start. See ~/Library/Logs/$label.log" >&2
exit 1
