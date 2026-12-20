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
import os, pathlib, plistlib, subprocess, sys, tempfile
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
# Never infer a grant from the vault, current directory or another Worker.
# An explicit empty value clears it. Only a reinstall of this checkout may
# retain the same user's existing Dashboard grant.
key='MINDFLOW_WORKER_PROJECTS'
grant=os.environ.get(key)
prior=pathlib.Path(plist)
dashboard=str(root/'context-dock-plugin/src/dashboard-server.mjs')
previous={}
if not mode and prior.is_file() and not prior.is_symlink():
    st=prior.stat()
    if st.st_uid==os.getuid() and not st.st_mode & 0o022:
        with prior.open('rb') as stream:
            old=plistlib.load(stream)
        if (old.get('Label')==label and old.get('WorkingDirectory')==str(root)
                and old.get('ProgramArguments',[])[1:]==[dashboard]):
            previous=old.get('EnvironmentVariables',{})
            if grant is None:
                grant=previous.get(key)
if os.environ.get('MINDFLOW_NATIVE_ONLY',previous.get('MINDFLOW_NATIVE_ONLY'))=='1':
    env.pop('ORCA_CLI_COMMAND',None)
    env.pop('ORCA_USER_DATA_PATH',None)
    for name in ('CONTEXT_DOCK_VAULT','CODEX_BIN','MINDFLOW_ORCA_ARCHIVE'):
        value=os.environ.get(name,previous.get(name))
        if value:
            env[name]=value
    env['MINDFLOW_NATIVE_ONLY']='1'
    env['MINDFLOW_DEFAULT_WORKER']=os.environ.get('MINDFLOW_DEFAULT_WORKER') or previous.get('MINDFLOW_DEFAULT_WORKER') or 'macbook-pro'
if grant:
    # Validate with the exact same allowlist as the Worker. Neither paths nor
    # inherited process credentials belong in command arguments or diagnostics.
    check="""import {workerProjects} from './context-dock-plugin/src/worker-projects.mjs'
import {readFileSync} from 'node:fs'
const roots=workerProjects(readFileSync(0,'utf8'))
if (roots.size) process.stdout.write(JSON.stringify(Object.fromEntries(roots)))"""
    if not isinstance(grant,str):
        sys.exit('Invalid MindFlow project grant')
    result=subprocess.run([node,'--input-type=module','-e',check],input=grant,text=True,
                          env={'HOME':str(pathlib.Path.home())},capture_output=True)
    if result.returncode:
        sys.exit('Check MindFlow project grants and rebuild the Dashboard')
    if result.stdout:
        env[key]=result.stdout
with tempfile.NamedTemporaryFile(dir=os.path.dirname(plist),delete=False) as out:
    plistlib.dump(dict(Label=label, RunAtLoad=True, KeepAlive=True, ThrottleInterval=10,
        WorkingDirectory=str(root), StandardErrorPath=log, StandardOutPath=log,
        EnvironmentVariables=env,
        ProgramArguments=[node,dashboard]),out)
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
