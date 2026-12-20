#!/usr/bin/env bash
# Optional macOS launchd installation for a dedicated MindFlow worker.
umask 077
set -euo pipefail

HUB_URL="${MINDFLOW_HUB_URL:-}"
TOKEN="${MINDFLOW_TOKEN:-}"
WORKER_ID="${MINDFLOW_WORKER_ID:-}"
WORKER_NAME="${MINDFLOW_WORKER_NAME:-}"
STANDALONE=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --standalone) STANDALONE=1; shift ;;
    --hub) HUB_URL="$2"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    --id) WORKER_ID="$2"; shift 2 ;;
    --name) WORKER_NAME="$2"; shift 2 ;;
    *) echo "Unknown Worker installation option" >&2; exit 2 ;;
  esac
done

if [[ -z "$HUB_URL" ]]; then
  echo "Usage: bash install-mac-worker.sh [--standalone] --hub https://hub.example.org [--id unique-id] [--name display-name] (set MINDFLOW_TOKEN in the environment)"
  exit 1
fi

HUB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
NODE_BIN="$(command -v node || true)"
if [[ ! -x "$NODE_BIN" ]]; then
  echo "Node.js 22 or newer is required." >&2
  exit 1
fi
ORCA_BIN=""
if [[ "$STANDALONE" == 0 ]]; then
  ORCA_BIN="${ORCA_CLI_COMMAND:-/Applications/Orca.app/Contents/Resources/bin/orca}"
  if [[ ! -f "$ORCA_BIN" || ! -x "$ORCA_BIN" ]]; then
    ORCA_BIN="$(type -P orca || true)"
  fi
fi

LAUNCH_AGENTS_DIR="$HOME/Library/LaunchAgents"
ORCA_PLIST="$LAUNCH_AGENTS_DIR/com.contextdock.orca-headless.plist"
WORKER_PLIST="$LAUNCH_AGENTS_DIR/com.contextdock.mindflow-worker.plist"

# Never include tokens in new worker argv, child diagnostics or launchctl calls.
export HUB_URL TOKEN WORKER_ID WORKER_NAME ORCA_BIN HUB_DIR ORCA_PLIST WORKER_PLIST
cd "$HUB_DIR"
"$NODE_BIN" --input-type=module <<'NODE'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {randomBytes} from 'node:crypto'
import {executable} from './direct-catalog-cli.mjs'

const {HUB_URL,TOKEN,WORKER_ID,WORKER_NAME,ORCA_BIN,HUB_DIR,ORCA_PLIST,WORKER_PLIST,HOME}=process.env
delete process.env.TOKEN
delete process.env.MINDFLOW_TOKEN
if (Number(process.versions.node.split('.')[0])<22) throw Error('Node.js 22 or newer is required')
let endpoint
try { endpoint=new URL(HUB_URL) } catch { /* Do not echo malformed credentials. */ }
if (!endpoint || !['https:','http:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
  throw Error('Provide a Hub address without embedded credentials or query parameters')

function plist(file,label) {
  const stat=fs.lstatSync(file,{throwIfNoEntry:false})
  if (!stat) return {}
  if (!stat.isFile() || stat.uid!==process.getuid()) throw Error('Unexpected LaunchAgent file')
  let data
  try { data=JSON.parse(execFileSync('plutil',['-convert','json','-o','-',file],{encoding:'utf8',stdio:'pipe'})) }
  catch { throw Error('Cannot read existing LaunchAgent. Check the original file before retrying.') }
  if ((data?.Label!==label && !(label==='com.contextdock.mindflow-worker' && data?.Label===undefined)) ||
      data?.Program || !Array.isArray(data?.ProgramArguments) || data.ProgramArguments.length<2 ||
      !data.ProgramArguments.every(arg=>typeof arg==='string')) throw Error('Unrecognized LaunchAgent. Original configuration retained.')
  return data
}
const label='com.contextdock.mindflow-worker',orcaLabel='com.contextdock.orca-headless'
const old=plist(WORKER_PLIST,label)
const args=old.ProgramArguments || []
const prior=old.EnvironmentVariables || {}
const worker=path.join(HUB_DIR,'worker-agent.mjs')
if (!fs.existsSync(worker) || (args.length && args[1]!==worker))
  throw Error('Check the original Worker checkout before installing')
const previous=flag=>args.includes(flag)?args[args.indexOf(flag)+1]:''
const clean=url=>(url || '').replace(/\/+$/,'')
const same=clean(previous('--hub') || prior.MINDFLOW_HUB_URL)===clean(HUB_URL)
const saved=prior.MINDFLOW_TOKEN || previous('--token')
if (saved && !same && (!TOKEN || TOKEN===saved)) throw Error('Supply the new Hub credential before changing the Hub address')
const token=TOKEN || (same?saved:'')
const host=os.hostname().replace(/\.local$/i,'')
const name=WORKER_NAME || previous('--name') || prior.MINDFLOW_WORKER_NAME || host || 'Worker'
const id=WORKER_ID || previous('--id') || prior.MINDFLOW_WORKER_ID || host.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,32) ||
  'worker-'+randomBytes(6).toString('hex')

// Resolve CLIs exactly as the Worker does, including user-local Mac installs.
// Do not persist unrelated shell directories, credentials or relative paths.
const original=process.env.PATH
const existing=(prior.PATH || '').split(':').filter(p=>path.isAbsolute(p))
process.env.PATH=[original,...existing,path.join(HOME,'.local/bin'),path.join(HOME,'.npm-global/bin')].join(':')
if (!process.env.CODEX_BIN && prior.CODEX_BIN) process.env.CODEX_BIN=prior.CODEX_BIN
const codex=executable('codex')
if (process.env.CODEX_BIN && !codex) throw Error('Check CODEX_BIN before installing')
const engines=[codex,executable('agy')].filter(Boolean)
const engineDirs=engines.map(file=>path.dirname(file))
const preferred=process.env.PATH.split(':').filter(dir=>engineDirs.includes(dir))
process.env.PATH=original
if (!ORCA_BIN && !engines.length) throw Error('Install codex or agy for direct execution, or install Orca')
if (engines.length && !ORCA_BIN && !fs.existsSync('../context-dock-plugin/src/mcp-server.mjs') && !fs.existsSync('mcp-server.mjs'))
  throw Error('Direct execution requires the full checkout including context-dock-plugin/src/mcp-server.mjs')
const standard=['/opt/homebrew/bin','/usr/local/bin','/usr/bin','/bin','/usr/sbin','/sbin']
const PATH=[...new Set([...preferred,path.dirname(process.execPath),...existing,...standard])].join(':')
const env={...prior,PATH,MINDFLOW_TOKEN:token || ''}
if (process.env.CODEX_BIN) env.CODEX_BIN=codex
if (ORCA_BIN) env.ORCA_CLI_COMMAND=ORCA_BIN
else delete env.ORCA_CLI_COMMAND
for (const key of ['CONTEXT_DOCK_VAULT','ORCA_USER_DATA_PATH']) {
  if (!args.length && process.env[key]) env[key]=process.env[key]
}
const cli=[process.execPath,worker,'--hub',HUB_URL,'--id',id,'--name',name]
if (previous('--vault')) cli.push('--vault',previous('--vault'))
const orca=ORCA_BIN && plist(ORCA_PLIST,orcaLabel)
if (orca?.Label && orca.ProgramArguments[1]!=='serve') throw Error('Unrecognized Orca LaunchAgent')

function write(file,previous,Label,ProgramArguments,env,log) {
  const base=HOME+'/.mindflow-worker/logs/'+log
  const data={StandardOutPath:base+'.log',StandardErrorPath:base+'.err.log',...previous,
    Label,ProgramArguments,RunAtLoad:true,KeepAlive:true,EnvironmentVariables:env}
  const xml=execFileSync('plutil',['-convert','xml1','-o','-','-'],{input:JSON.stringify(data),stdio:'pipe'})
  const tmp=file+'.tmp-'+process.pid
  fs.writeFileSync(tmp,xml,{flag:'wx',mode:0o600})
  try {fs.renameSync(tmp,file)} finally {fs.rmSync(tmp,{force:true})}
}
fs.mkdirSync(path.dirname(WORKER_PLIST),{recursive:true})
fs.mkdirSync(HOME+'/.mindflow-worker/logs',{recursive:true})
if (ORCA_BIN) write(ORCA_PLIST,orca,orcaLabel,[ORCA_BIN,'serve','--supervise'],
  {PATH:standard.join(':'),...orca.EnvironmentVariables,ORCA_SERVE_RUNTIME:'orcad'},'orca-serve')
write(WORKER_PLIST,old,label,cli,env,'worker')
NODE
unset TOKEN MINDFLOW_TOKEN

if [[ -n "$ORCA_BIN" ]]; then
  launchctl unload "$ORCA_PLIST" 2>/dev/null || true
fi
launchctl unload "$WORKER_PLIST" 2>/dev/null || true
if [[ -n "$ORCA_BIN" ]]; then
  launchctl load -w "$ORCA_PLIST"
fi
launchctl load -w "$WORKER_PLIST"

echo "macOS Worker installed via launchd. Check its status in MindFlow."
echo "Logs          : ~/.mindflow-worker/logs/worker.log"
