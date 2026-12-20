import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {claimDispatch} from './mindflow-lock.mjs'

// Follow symlinks so different launch paths to one binary share a guard.
export function codexVersion(file) {
  if (!file) return
  try {
    const {dev,ino,size,mtimeNs,ctimeNs}=fs.statSync(file,{bigint:true})
    return [dev,ino,size,mtimeNs,ctimeNs].join('-')
  } catch { return undefined }
}

export function launchDenied({code,signal,killed}) {
  // execFile marks its own timeout and buffer-limit kills as killed.
  return code==='EPERM' || code==='EACCES' || (signal==='SIGKILL' && !killed)
}

const unavailable=()=>({status:'error',models:[]})
const blocked=new Set()

// Dashboard, Worker and short-lived MCP hosts can all discover the same CLI.
// Persist only an empty denial marker, never model or account information.
async function guarded(file,version,run) {
  const root=path.join(process.env.HOME || os.homedir(),'.mindflow-catalog-v1')
  const marker=path.join(root,version+'.blocked')
  fs.mkdirSync(root,{recursive:true,mode:0o700})
  const st=fs.lstatSync(root)
  if (!st.isDirectory() || (process.getuid && (st.uid!==process.getuid() || st.mode & 0o077))) return unavailable()
  const release=claimDispatch(root,'codex',version)
  if (!release) return unavailable()
  try {
    if (fs.lstatSync(marker,{throwIfNoEntry:false}) || codexVersion(file)!==version) return unavailable()
    const result=await run()
    if (!result.blocked) return result
    blocked.add(version)
    fs.writeFileSync(marker,'',{flag:'wx',mode:0o600})
    return unavailable()
  } finally { release() }
}

export function probeCodexOnce(file,version,run) {
  if (!version || blocked.has(version)) return unavailable()
  return guarded(file,version,run).catch(unavailable)
}
