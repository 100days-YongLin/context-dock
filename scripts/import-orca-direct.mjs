#!/usr/bin/env node
// Offline only. Never launch a provider or attach an Orca receipt to a direct turn.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {parseArgs} from 'node:util'
import {append,isDirectSid,transaction} from '../mindflow-hub/direct-store.mjs'
import {archiveIndex,checkedFile,digest,inspectArchive,privateDirectory,validId} from '../mindflow-hub/direct-orca-archive.mjs'

const store=path.join(os.homedir(),'.mindflow-direct-v1')
const exists=file=>fs.lstatSync(file,{throwIfNoEntry:false})
const fields=['pageId','nodeId','host','sourceSid','agent','model','effort','cwd']
const valid=item=>item && fields.every(k=>typeof item[k]==='string' && !/[\0\r\n]/.test(item[k])) &&
  item.pageId.trim() && item.nodeId.trim() && ['codex','antigravity'].includes(item.agent) &&
  (!item.sourceSid || (validId(item.sourceSid) && !isDirectSid(item.sourceSid)))

function destination(host,sourceSid) {
  // One identity per device and source, even if the archive epoch changes.
  // A different epoch must fail the reuse check, never overwrite the old chat.
  const h=digest(JSON.stringify(['orca-import-v1',host,sourceSid.toLowerCase()]))
  return [h.slice(0,8),h.slice(8,12),'8'+h.slice(13,16),'b'+h.slice(17,20),h.slice(20,32)].join('-')
}

function folder(dir,create) {
  if (!exists(dir)) {
    if (!create) return false
    try { fs.mkdirSync(dir,{mode:0o700}) } catch (e) { if (e.code!=='EEXIST') throw e }
  }
  privateDirectory(dir)
  return true
}

function checkAttachments(root,session,sid,create,required) {
  if (!session.files.length) return
  const base=path.join(store,sid),dir=path.join(base,'attachments')
  const ready=folder(store,create) && folder(base,create) && folder(dir,create)
  for (const name of session.files) {
    const target=path.join(dir,name),hash=name.slice(0,64)
    if (ready && exists(target)) checkedFile(target,hash)
    else if (required) throw Error()
    else if (create) {
      const bytes=checkedFile(path.join(root,'attachments',name),hash)
      fs.writeFileSync(target,bytes,{flag:'wx',mode:0o600})
    }
  }
}

function relocate(entry,sid) {
  const paths=new Map()
  for (const ref of entry.archiveAttachments || []) {
    const target=path.join(store,sid,'attachments',ref.file)
    paths.set(ref.path,target)
    ref.path=target
  }
  for (const image of entry.images || []) {
    if (!paths.has(image.path)) throw Error()
    image.path=paths.get(image.path)
  }
  if (paths.size && entry.role==='user' && entry.text)
    entry.text=entry.text.replace(/^(- \[(?:附图|附件) \d+: [^\]\r\n]+\] )(\/[^\r\n]+)$/gm,
      (_,label,file)=>label+(paths.get(file) || file))
  return entry
}

function importOne(item,root,index,apply) {
  const {sourceSid,agent,model,effort,host}=item
  if (!sourceSid) return {status:'unbound',item:{...item,sid:''}}
  const session=index.sessions[sourceSid]
  if (!session) return {status:'missing'}
  if (session.busy) return {status:'busy'}
  if (session.missing) return {status:'missing-attachment'}
  const cwd=item.cwd.replace(/^~(?=\/|$)/,()=>os.homedir()) || path.join(os.homedir(),'.mindflow','workspace')
  if (!path.isAbsolute(cwd) || (item.cwd && !fs.statSync(cwd,{throwIfNoEntry:false})?.isDirectory()))
    return {status:'invalid-cwd'}
  const {index:verified,sessions:[history]}=inspectArchive(root,{sid:sourceSid,transcript:true})
  if (verified.host!==host || verified.profile!==index.profile ||
      JSON.stringify(verified.sessions[sourceSid])!==JSON.stringify(session)) throw Error()
  const sid=destination(host,sourceSid)
  const migration={sourceSid,host,epoch:session.epoch,entryCount:session.count,files:session.files}
  const data={version:1,sid,agent,model,effort,cwd,epoch:randomUUID(),
    requests:{},entries:[],state:'done',pendingQuestion:null,migration}
  for (const entry of history.entries) append(data,relocate(entry,sid))
  const result=status=>({status,item:{...item,sid}})
  function reuse(old) {
    if (old.active || ['working','waiting','blocked'].includes(old.state)) return {status:'busy'}
    if (old.version!==1 || old.sid!==sid || old.agent!==agent || old.cwd!==cwd ||
        !Object.keys(migration).every(k=>JSON.stringify(old.migration?.[k])===JSON.stringify(migration[k])) ||
        !Array.isArray(old.entries) || old.entries.length<data.entries.length ||
        JSON.stringify(old.entries.slice(0,data.entries.length))!==JSON.stringify(data.entries))
      return {status:'conflict'}
    checkAttachments(null,session,sid,false,true)
    return result('reused')
  }
  // Reading an active record through transaction() can trigger executor recovery.
  // Inspect existing destinations without acquiring a lease or changing them.
  const file=path.join(store,sid+'.json')
  if (folder(store,false) && exists(file)) {
    return reuse(privateJson(file))
  }
  checkAttachments(path.join(root,sourceSid),session,sid,apply,false)
  if (!apply) return result('ready')
  return transaction(sid,(old,save)=>{
    if (old) return reuse(old)
    save(data)
    return result('imported')
  },{create:true})
}

function privateJson(file) {
  const stat=fs.lstatSync(file)
  if (!stat.isFile() || stat.nlink!==1 || (process.getuid && (stat.uid!==process.getuid() || stat.mode & 0o077)))
    throw Error()
  return JSON.parse(fs.readFileSync(file,'utf8'))
}

function main() {
  const string={type:'string'}
  const {values:{archive,plan,host,out,apply}}=parseArgs({options:{
    archive:string,plan:string,host:string,out:string,apply:{type:'boolean',default:false}
  }})
  if (!archive || !plan || !host || !out || !fs.lstatSync(plan).isFile()) throw Error()
  const root=path.resolve(archive),index=archiveIndex(root)
  const input=JSON.parse(fs.readFileSync(plan,'utf8'))
  if (index.host!==host || input.version!==1 || !Array.isArray(input.items)) throw Error()
  const counts=new Map()
  const keys=item=>[JSON.stringify([item.pageId,item.nodeId]),...(item.sourceSid?[item.sourceSid.toLowerCase()]:[])]
  for (const item of input.items) if (valid(item) && item.host===host)
    for (const key of keys(item)) counts.set(key,(counts.get(key) || 0)+1)
  // A repeated --out can only confirm a completed import, never create new
  // sessions behind an existing (possibly unrelated) receipt.
  const repeat=apply && Boolean(exists(out))
  const previous=repeat ? privateJson(out) : null
  const fd=apply && !repeat ? fs.openSync(out,'wx',0o600) : null
  const items=[]
  try {
    for (const [i,raw] of input.items.entries()) {
      let result
      if (!valid(raw)) result={status:'invalid'}
      else if (raw.host!==host) result={status:'wrong-host'}
      else if (keys(raw).some(key=>counts.get(key)>1)) result={status:'duplicate'}
      else {
        const item=Object.fromEntries(fields.map(k=>[k,raw[k]]))
        try { result=importOne(item,root,index,apply && !repeat) }
        catch { result={status:'verification-or-storage-error'} }
      }
      if (repeat && result.status==='ready') throw Error()
      if (result.item) items.push(result.item)
      console.log(JSON.stringify({index:i+1,status:result.status}))
    }
    const receipt=JSON.stringify({version:1,items})
    if (repeat && JSON.stringify(previous)!==receipt) throw Error()
    if (fd!==null) fs.writeFileSync(fd,receipt+'\n')
    console.log(JSON.stringify({apply,total:input.items.length,accepted:items.length,skipped:input.items.length-items.length}))
  } finally { if (fd!==null) fs.closeSync(fd) }
}

try { main() } catch {
  console.error('导入未完成，请核对归档、设备、清单和输出路径。用法 import-orca-direct.mjs --archive DIR --plan FILE --host HOST --out FILE [--apply]')
  process.exitCode=1
}
