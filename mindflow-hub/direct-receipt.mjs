// Read an atomic snapshot without transaction(): a transaction may finalize
// an abandoned writer. Receipt probes must never change the session.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {isDirectSid} from './direct-store.mjs'

export function directReceipt(sid,proof,mobileProbe=false,owns) {
  const unknown={delivery:'unknown'}
  if (!isDirectSid(sid) || !proof?.directKey) return unknown
  try {
    const dir=path.join(os.homedir(),'.mindflow-direct-v1')
    const st=fs.lstatSync(dir)
    if (!st.isDirectory() || (process.getuid && (st.uid!==process.getuid() || st.mode & 0o077))) return unknown
    const file=path.join(dir,sid+'.json')
    if (!fs.lstatSync(file).isFile()) return unknown
    const d=JSON.parse(fs.readFileSync(file,'utf8'))
    if (d.version!==1 || d.sid!==sid || !d.requests || typeof d.requests!=='object' || Array.isArray(d.requests)) return unknown
    // Check the very same record as the receipt. Enumerating live sessions
    // would also finalize abandoned writers, which a probe must never do.
    if (owns && !owns({agent:d.agent,cwd:d.cwd})) return unknown
    // A request key is reserved before the provider starts. Even while busy
    // it precludes another enqueue, but cannot attest to completion.
    if (mobileProbe) return {...unknown,orcaSessionId:sid,proofId:proof.id,mobileSeen:Object.hasOwn(d.requests,proof.directKey)}
    if (d.state!=='done' || d.active || d.pendingQuestion || d.lastError ||
        !Array.isArray(d.entries) || !d.entries.some(e=>e?.kind==='message' && e.role==='user') ||
        !Object.hasOwn(d.requests,proof.directKey)) return unknown
    const fingerprint=d.requests[proof.directKey]
    if (typeof fingerprint!=='string' || !/^[a-f0-9]{64}$/.test(fingerprint)) return unknown
    return {orcaSessionId:sid,proofId:proof.id,delivery:'confirmed'}
  } catch { return unknown }
}
