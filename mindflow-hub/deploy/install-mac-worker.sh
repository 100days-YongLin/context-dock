#!/usr/bin/env bash
# Optional macOS launchd installation for a dedicated Orca worker.
umask 077
set -euo pipefail

HUB_URL="${MINDFLOW_HUB_URL:-}"
TOKEN="${MINDFLOW_TOKEN:-}"
WORKER_ID="${MINDFLOW_WORKER_ID:-}"
WORKER_NAME="${MINDFLOW_WORKER_NAME:-}"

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
  echo "Usage: bash install-mac-worker.sh --hub https://hub.example.org [--id unique-id] [--name display-name] (set MINDFLOW_TOKEN in the environment)"
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HUB_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
NODE_BIN="$(command -v node)"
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

# Retain the identity of an installed worker even after a display-name change.
# Read legacy --token values only for the same Hub. Do not put secrets in argv.
export HUB_URL TOKEN WORKER_ID WORKER_NAME ORCA_BIN HUB_DIR ORCA_PLIST WORKER_PLIST
"$NODE_BIN" --input-type=commonjs <<'NODE'
const {execFileSync}=require('node:child_process')
const fs=require('node:fs')
const os=require('node:os')
const {HUB_URL,TOKEN,WORKER_ID,WORKER_NAME,ORCA_BIN,HUB_DIR,ORCA_PLIST,WORKER_PLIST,HOME}=process.env
const endpoint=new URL(HUB_URL)
if (!['https:','http:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
  throw Error('Provide a Hub address without embedded credentials or query parameters')
const old=fs.existsSync(WORKER_PLIST)
  ? JSON.parse(execFileSync('plutil',['-convert','json','-o','-',WORKER_PLIST],{encoding:'utf8'})) : {}
const args=old.ProgramArguments || []
const previous=flag=>args.includes(flag)?args[args.indexOf(flag)+1]:''
const clean=url=>(url || '').replace(/\/+$/,'')
const same=clean(previous('--hub'))===clean(HUB_URL)
const saved=old.EnvironmentVariables?.MINDFLOW_TOKEN || previous('--token')
if (saved && !same && (!TOKEN || TOKEN===saved)) throw Error('Supply the new Hub credential before changing the Hub address')
const token=TOKEN || (same?saved:'')
const host=os.hostname().replace(/\.local$/i,'')
const name=WORKER_NAME || previous('--name') || host || 'Worker'
const id=WORKER_ID || previous('--id') || host.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,32) ||
  'worker-'+require('node:crypto').randomBytes(6).toString('hex')
function write(file,Label,ProgramArguments,env,log) {
  const base=HOME+'/.mindflow-worker/logs/'+log
  const data={Label,ProgramArguments,RunAtLoad:true,KeepAlive:true,
    EnvironmentVariables:{...env,PATH:'/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'},
    StandardOutPath:base+'.log',StandardErrorPath:base+'.err.log'}
  const xml=execFileSync('plutil',['-convert','xml1','-o','-','-'],{input:JSON.stringify(data)})
  const tmp=file+'.tmp-'+process.pid
  fs.writeFileSync(tmp,xml,{flag:'wx',mode:0o600})
  fs.renameSync(tmp,file)
}
write(ORCA_PLIST,'com.contextdock.orca-headless',[ORCA_BIN,'serve','--supervise'],{ORCA_SERVE_RUNTIME:'orcad'},'orca-serve')
write(WORKER_PLIST,'com.contextdock.mindflow-worker',[process.execPath,HUB_DIR+'/worker-agent.mjs','--hub',HUB_URL,'--id',id,'--name',name],
  {ORCA_CLI_COMMAND:ORCA_BIN,MINDFLOW_TOKEN:token || ''},'worker')
NODE
unset TOKEN MINDFLOW_TOKEN

launchctl unload "$ORCA_PLIST" 2>/dev/null || true
launchctl unload "$WORKER_PLIST" 2>/dev/null || true
launchctl load -w "$ORCA_PLIST"
launchctl load -w "$WORKER_PLIST"

echo ""
echo "=================================================================="
echo "macOS Worker installed via launchd. Check its status in MindFlow."
echo "Hub address   : ${HUB_URL}"
echo "Logs          : ~/.mindflow-worker/logs/worker.log"
echo "=================================================================="
