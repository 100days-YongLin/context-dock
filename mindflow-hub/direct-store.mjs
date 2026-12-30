import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {graphTransaction,claimDispatch} from './mindflow-lock.mjs'

export const isDirectSid=sid=>typeof sid==='string' && /^[a-f\d]{8}-[a-f\d]{4}-8[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(sid)

function root(create=false) {
  const dir=path.join(os.homedir(),'.mindflow-direct-v1')
  if (create) {
    try { fs.mkdirSync(dir,{mode:0o700}) }
    catch (e) { if (e.code!=='EEXIST') throw e }
  }
  const st=fs.lstatSync(dir,{throwIfNoEntry:false})
  if (!st) return
  if (!st.isDirectory() || (process.getuid && (st.uid!==process.getuid() || st.mode & 0o077)))
    throw Error('直连会话目录必须为当前用户私有目录')
  return dir
}

function load(dir,sid,stat) {
  const file=path.join(dir,sid+'.json')
  const st=stat ?? fs.lstatSync(file,{throwIfNoEntry:false})
  if (!st) return
  if (!st.isFile()) throw Error('直连记录不可用')
  let data
  try { data=JSON.parse(fs.readFileSync(file,'utf8')) }
  catch { throw Error('直连会话记录损坏，已保留原文件') }
  if (data.sid!==sid || data.version!==1 || !Array.isArray(data.entries)) throw Error('直连记录格式不兼容')
  return data
}

function save(dir,data) {
  const tmp=path.join(dir,randomUUID()+'.tmp')
  data.updatedAt=Date.now()
  try {
    fs.writeFileSync(tmp,JSON.stringify(data),{flag:'wx',mode:0o600})
    fs.renameSync(tmp,path.join(dir,data.sid+'.json'))
  } finally { fs.rmSync(tmp,{force:true}) }
}

export function append(data,entry) {
  const ordinal=data.entries.length+1
  data.entries.push({...entry,ordinal})
  return ordinal
}

// A polling reader must not acquire a lease or recover an abandoned writer.
// Atomic replacement lets us check project ownership and result in one snapshot.
export function readGroupTurn(sid,key,owns) {
  const unknown={state:'unknown'}
  try {
    const dir=root()
    const d=dir && isDirectSid(sid) && load(dir,sid)
    if (d?.agent!=='codex' || !path.isAbsolute(d.cwd) || !owns(d) ||
        !/^[a-f0-9]{64}$/.test(key) || typeof d.requests?.[key]!=='string' ||
        !/^[a-f0-9]{64}$/.test(d.requests[key])) return unknown
    const record=d.groupTurns?.[key]
    if (record?.fingerprint!==d.requests[key]) return unknown
    if (d.active?.groupKey===key) {
      if (d.active.stop) return {state:'failed'}
      if (record.state==='working' && ['working','waiting'].includes(d.state)) return {state:d.state}
      return unknown
    }
    if (record.state==='failed') return {state:'failed'}
    if (record.state==='done' && typeof record.text==='string' && record.text.trim() && record.text.length<=8000)
      return {state:'done',text:record.text}
  } catch { /* Missing, inaccessible and malformed records carry no text. */ }
  return unknown
}

export function finish(data,state,error,code,groupText) {
  const key=data.active?.groupKey
  const record=key && data.groupTurns?.[key]
  if (record && record.fingerprint===data.requests?.[key]) {
    if (state==='done' && typeof groupText==='string' && groupText.trim() && groupText.length<=8000) {
      record.state='done'
      record.text=groupText
    } else record.state='failed'
  }
  const start=data.active?.start
  for (let i=data.entries.length-1;i>=(start ?? 0);i--) {
    const item=data.entries[i]
    if (start==null && item.role==='user' && !item.answerQuestion) break
    if (item.kind==='tool' && item.state==='running') item.state=state==='done'?'completed':'ended'
  }
  data.state=state
  data.pendingQuestion=null
  delete data.active
  if (state==='interrupted') {
    delete data.lastError
    delete data.lastErrorCode
    delete data.failureKey
  }
  if (state==='failed' && error) {
    data.lastError=error
    if (code) data.lastErrorCode=code
    data.failureKey=data.epoch+':'+append(data,{kind:'error',text:error,...(code && {code})})
  }
}

// Only the executor holds this lease through the provider promise. Mutations
// from other processes (stop/answer) take the short transaction lock only.
const owned=new Set()
// Local dispatch can await model selection, project restore and handoff before
// there is a SID. Track those scopes separately from the durable turn lease.
// Never scan history here: another Dashboard may already own newer turns.
const dispatches=new Set()
export function beginDirectDispatch() {
  const marker=Symbol()
  dispatches.add(marker)
  return ()=>dispatches.delete(marker)
}

export function hasActiveDirectTasks() {
  return dispatches.size>0 || owned.size>0
}

export function acquire(dir,sid) {
  if (owned.has(sid)) return
  const unlock=claimDispatch(dir,'direct',sid)
  if (!unlock) return
  owned.add(sid)
  return ()=>{ owned.delete(sid); unlock() }
}

// Atomic replacement changes the inode. Idle executors need not parse an
// entire transcript or acquire a disk lock on every control poll.
export function revision(sid) {
  const st=fs.lstatSync(path.join(root(),sid+'.json'),{bigint:true})
  return st.ino+':'+st.ctimeNs
}

// Saves publish a complete record by rename. Read an immutable snapshot
// without contending with unrelated writers. Recovery still needs the lock.
let latest
export function historySnapshot(sid,cursor,project,{readOnly=false,older}={}) {
  if (!isDirectSid(sid)) throw Error('无效的直连会话')
  const dir=root()
  if (!dir) throw Error('本机没有该直连会话')
  const file=path.join(dir,sid+'.json')
  const st=fs.lstatSync(file,{bigint:true,throwIfNoEntry:false})
  if (!st) throw Error('本机没有该直连会话')
  if (!st.isFile()) throw Error('直连记录不可用')
  if (readOnly && (st.nlink!==1n || st.mode & 0o077n || process.getuid && st.uid!==BigInt(process.getuid())))
    throw Error('本机直连记录权限异常')
  const stamp=[file,st.dev,st.ino,st.ctimeNs,st.mtimeNs,st.size].join(':')
  if (latest?.stamp===stamp) {
    if (!cursor && latest.head) return structuredClone(latest.head.value)
    if (cursor && cursor.epoch===latest.epoch && latest.pages.has(cursor.before))
      return structuredClone(latest.pages.get(cursor.before))
  }
  const data=load(dir,sid,st)
  if (data.active || data.state==='working' || data.state==='waiting')
    return readOnly || owned.has(sid)?project(data):transaction(sid,project)
  const value=project(data)
  // Keep one revision, its head and one small window of older projections.
  // The shared budget covers all pages. Never retain the parsed record or
  // cache attachment availability, which is checked again on each read.
  if (st.size>32*1024*1024 || data.pendingQuestion || data.pendingApproval ||
      !['done','failed','interrupted'].includes(data.state)) return value
  const head=cursor && latest?.stamp===stamp ? latest.head : undefined
  let remaining=512*1024-(head?.bytes || 0)
  const cache={stamp,epoch:data.epoch,head,pages:new Map()}
  let position=cursor
  for (let i=0;i<4;i++) {
    try {
      const projection=i===0?value:older(data,position)
      const bytes=Buffer.byteLength(JSON.stringify(projection))
      if (bytes>remaining) break
      remaining-=bytes
      const copy=structuredClone(projection)
      if (position) cache.pages.set(position.before,copy)
      else cache.head={value:copy,bytes}
      position=projection.page?.cursor
      if (!older || !position) break
    } catch {
      // An uncacheable older entry must not prevent reading the requested page.
      break
    }
  }
  if (cache.head || cache.pages.size) latest=cache
  return value
}

export function transaction(sid,fn,{create=false}={}) {
  if (!isDirectSid(sid)) throw Error('无效的直连会话')
  const dir=root(create)
  if (!dir) throw Error('本机没有该直连会话')
  return graphTransaction(dir,()=>{
    const data=load(dir,sid)
    if (!data && !create) throw Error('本机没有该直连会话')
    if (data && (data.active || data.state==='working' || data.state==='waiting')) {
      // claimDispatch checks the owning PID and removes only a dead owner's marker.
      const release=acquire(dir,sid)
      if (release) {
        try {
          // A persisted terminal result outranks leftover execution metadata.
          // Neither silence nor a deadline proves that the executor has exited.
          if (['done','failed','interrupted'].includes(data.state)) finish(data,data.state)
          else if (data.active?.stop) finish(data,'interrupted')
          else finish(data,'failed','直连进程已退出，结果未确认，请先核对记录，未自动重发')
          save(dir,data)
        } finally { release() }
      }
    }
    return fn(data,next=>save(dir,next),dir)
  })
}

const summaries=new Map()
export function listSessions(project) {
  const dir=root()
  if (!dir) return []
  const values=[]
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json') || !isDirectSid(name.slice(0,-5))) continue
    const sid=name.slice(0,-5)
    try {
      const stamp=revision(sid)
      let summary=summaries.get(sid)
      if (summary?.stamp!==stamp) {
        const {value,active}=transaction(sid,data=>({value:project(data),active:!!data.active}))
        summary={stamp,value}
        // Active sessions must still check whether the owner has exited.
        if (!active && value.state!=='working' && value.state!=='waiting') summaries.set(sid,summary)
      }
      values.push(structuredClone(summary.value))
    } catch { /* Never replace an unreadable record with an empty session. */ }
  }
  return values
}
