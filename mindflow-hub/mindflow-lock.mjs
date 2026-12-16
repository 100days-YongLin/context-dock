import fs from 'node:fs'
import path from 'node:path'
import {createHash,randomUUID} from 'node:crypto'

// Dashboard and MCP servers have separate heaps. Publish a non-empty directory
// atomically. A stale owner may only remove its own unique marker.
function claim(root,name) {
  const lock=path.join(root,'.mindflow-lock-'+name)
  const token=process.pid+'-'+randomUUID()
  const tmp=lock+'-'+token
  function release(owner) {
    fs.rmSync(path.join(lock,owner),{force:true})
    try { fs.rmdirSync(lock) } catch (e) {
      if (!['ENOENT','ENOTEMPTY','EEXIST'].includes(e.code)) throw e
    }
  }
  fs.mkdirSync(tmp,{mode:0o700})
  try {
    fs.writeFileSync(path.join(tmp,token),'')
    for (;;) {
      try {
        fs.renameSync(tmp,lock)
        return ()=>release(token)
      } catch (e) {
        if (!['ENOTEMPTY','EEXIST'].includes(e.code)) throw e
      }
      let owner
      try { [owner]=fs.readdirSync(lock) }
      catch (e) { if (e.code==='ENOENT') continue; throw e }
      if (!owner) continue
      if (!/^[1-9]\d*-[a-f0-9-]+$/.test(owner)) return
      try { process.kill(Number(owner.split('-')[0]),0); return }
      catch (e) { if (e.code!=='ESRCH') return }
      release(owner)
    }
  } finally { fs.rmSync(tmp,{recursive:true,force:true}) }
}

// Only synchronous read/modify/write transactions can hold this short lock.
export function graphTransaction(root,fn) {
  const deadline=Date.now()+3000
  const wait=new Int32Array(new SharedArrayBuffer(4))
  for (;;) {
    const release=claim(root,'graph')
    if (release) {
      try { return fn() } finally { release() }
    }
    if (Date.now()>=deadline) throw Error('画布正在保存，请稍后重试')
    Atomics.wait(wait,0,0,10)
  }
}

export function claimDispatch(root,pageId,nodeId) {
  return claim(root,createHash('sha256').update(JSON.stringify([pageId,nodeId])).digest('hex'))
}
