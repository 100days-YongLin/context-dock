#!/bin/bash
# Per-user, loopback only. Re-running upgrades the same launchd job.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "${2:-}" == --standalone ]]; then
  [[ "${1:-}" == --if-absent && -n "${MINDFLOW_INSTALL_PATH:-}" ]] || exit 2
elif [[ $# -gt 1 || ( $# -eq 1 && "$1" != --if-absent ) ]]; then
  exit 2
fi
label=local.context-dock.dashboard
domain="gui/$(id -u)"
plist="$HOME/Library/LaunchAgents/$label.plist"
# setup.mjs uses create-only mode. Never boot out a job that appeared during setup.
if [[ "${1:-}" == --if-absent ]] && launchctl print "$domain/$label" >/dev/null 2>&1; then
  echo "Dashboard already registered. Re-run node scripts/setup.mjs --doctor" >&2
  exit 1
fi
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
python3 - "$label" "$plist" "$(command -v node)" "${1:-}" "${2:-}" <<'PY'
import os, pathlib, plistlib, sys, tempfile
label, plist, node, mode, option = sys.argv[1:]
root = pathlib.Path.cwd()
log = str(pathlib.Path.home() / 'Library/Logs' / (label + '.log'))
env=dict(PATH='/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin',MINDFLOW_FIXED_PORT='1')
if option == '--standalone':
    env['MINDFLOW_STANDALONE']='1'
    env['PATH']=os.environ['MINDFLOW_INSTALL_PATH']
    for key in ('CONTEXT_DOCK_VAULT','ORCA_USER_DATA_PATH','CODEX_BIN'):
        if os.environ.get(key):
            env[key]=os.environ[key]
elif os.environ.get('ORCA_CLI_COMMAND'):
    env['ORCA_CLI_COMMAND']=os.environ['ORCA_CLI_COMMAND']
with tempfile.NamedTemporaryFile(dir=os.path.dirname(plist),delete=False) as out:
    plistlib.dump(dict(Label=label, RunAtLoad=True, KeepAlive=True, ThrottleInterval=10,
        WorkingDirectory=str(root), StandardErrorPath=log, StandardOutPath=log,
        EnvironmentVariables=env,
        ProgramArguments=[node,str(root/'context-dock-plugin/src/dashboard-server.mjs')]),out)
if mode == '--if-absent':
    try:
        os.link(out.name,plist)
    finally:
        os.unlink(out.name)
else:
    os.replace(out.name,plist)
PY
if [[ "${1:-}" != --if-absent ]] && launchctl print "$domain/$label" >/dev/null 2>&1; then launchctl bootout "$domain/$label"; fi
launchctl bootstrap "$domain" "$plist"
for i in {1..60}; do
  if curl -q --noproxy '*' --max-time 2 -fs http://127.0.0.1:18960/api/health | grep -q context-dock-local; then exit 0; fi
  sleep .25
done
echo "MindFlow failed to start. See ~/Library/Logs/$label.log" >&2
exit 1
