#!/usr/bin/env node
// Offline only. Never launch a provider or attach an Orca receipt to a direct turn.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {parseArgs} from 'node:util'
import {execFileSync} from 'node:child_process'
import {pathToFileURL} from 'node:url'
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

function owned(file,dir=false) {
  const st=fs.lstatSync(file)
  if (st.uid!==process.getuid() || (dir?!st.isDirectory():!st.isFile() || st.nlink!==1)) throw Error()
  return st
}

// A positional "empty" backup report proves neither identity nor absence of
// hidden rows. Read both databases together, including any committed WAL.
function readSource(db,tabs,sql) {
  const uri=file=>{
    const {dev,ino,size,ctimeMs}=owned(file)
    const wal=Boolean(exists(file+'-wal'))
    if (exists(file+'-journal') || wal!==Boolean(exists(file+'-shm'))) throw Error()
    if (wal) { owned(file+'-wal'); owned(file+'-shm') }
    return {url:pathToFileURL(file).href.replaceAll("'","''")+'?mode=ro'+(wal?'':'&immutable=1'),
      stamp:[dev,ino,wal,...(wal?[]:[size,ctimeMs])]}
  }
  const files=[db,tabs],before=files.map(uri)
  const input=`.timeout 3000
    PRAGMA trusted_schema=OFF;
    ATTACH '${before[0].url}' AS src;
    ATTACH '${before[1].url}' AS profile;
    PRAGMA query_only=ON;
    BEGIN;
    ${sql};
    COMMIT;`
  const raw=execFileSync('/usr/bin/sqlite3',['-init','/dev/null','-batch','-bail','-readonly','-json',':memory:'],
    {input,encoding:'utf8',stdio:'pipe',timeout:15000,maxBuffer:8*1024*1024})
  if (JSON.stringify(before)!==JSON.stringify(files.map(uri))) throw Error()
  return JSON.parse(raw || '[]')
}

const visible=row=>row && !row.hidden && !row.isHidden && !row.hiddenAt && !row.deleted && !row.isDeleted &&
  !row.deletedAt && !row.signedOut && !row.archived && !row.isArchived && !row.archivedAt && !row.connectionId

function idleRecord(record,id,agent) {
  const lease=record.lease
  return visible(record) && record.sessionId===id && record.provider===agent &&
    Array.isArray(record.providerHandleChain) && !record.providerHandleChain.length && record.lastTurn==null &&
    !record.threadId && !record.providerSessionId && !record.nativeId && !record.providerHandle && !record.providerId &&
    !record.active && !record.activeTurn && !record.pendingQuestion && !record.sessionOccupied && !record.hasPendingQueue &&
    !record.busy && !record.running && [record.state,record.status].every(s=>s==null || ['done','idle'].includes(s)) &&
    (lease==null || (lease.sessionId===id && lease.claimStatus==='released' &&
      Number.isSafeInteger(lease.leaseDeadlineAt) && lease.leaseDeadlineAt<Date.now() &&
      !lease.ownerProcess && !lease.unreconciled && !lease.handoffStage && !lease.handoffOperationId &&
      !lease.provenHandleLinkId && !lease.reservedSpawnToken))
}

function localWorkspace(row,record,profile,single) {
  const loc=record.location
  if (!visible(loc) || loc.executionHostId!=='local' || loc.wslDistro ||
      (record.profileId!=null && record.profileId!==profile) || !row.workspace_id ||
      loc.workspaceId!==row.workspace_id || row.workspace_id.includes('|') ||
      row.workspace_id.includes('/.mindflow-custom-')) return false
  const key=row.workspace_id.split('::')[0]
  const repos=JSON.parse(row.repos).filter(r=>r.id===key)
  const folders=JSON.parse(row.folders).filter(f=>'folder:'+f.id===key && path.isAbsolute(f.folderPath || ''))
  const projects=[...repos,...folders]
  if (projects.length!==1 || !visible(projects[0]) ||
      [projects[0].path,projects[0].folderPath].some(p=>p?.includes('/.mindflow-custom-'))) return false
  const tabs=JSON.parse(row.tabs)
  if (!tabs.length) return single || record.profileId===profile
  const [{owner,tab}]=tabs
  return tabs.length===1 && (owner===row.workspace_id || owner==='local|'+row.workspace_id) &&
    visible(tab) && tab.contentType==='agent-session' && (!tab.agentSessionAgent || tab.agentSessionAgent===record.provider)
}

function emptySession(source,profile,{sourceSid:id,agent}) {
  if (!source || !validId(id) || !/^[\w-][\w.-]*$/.test(profile)) return
  const root=path.resolve(source),profiles=path.join(root,'profiles'),current=path.join(profiles,profile)
  const index=path.join(root,'orca-profile-index.json')
  const active=()=>{
    for (const dir of [root,profiles,current]) owned(dir,true)
    if (!exists(index)) return profile==='local-default'
    owned(index)
    return JSON.parse(fs.readFileSync(index,'utf8')).activeProfileId===profile
  }
  if (!active()) return
  const db=path.join(root,'agent-session-domain.db'),tabs=path.join(current,'profile-state.db')
  // Do not filter on epoch, visibility, message kind or queue state. Even a
  // tombstone, an old submission or a non-message event disqualifies the SID.
  const describe=`SELECT m.name,group_concat(p.name) AS cols FROM src.sqlite_schema m
    JOIN pragma_table_info(m.name,'src') p WHERE m.type='table' GROUP BY m.name ORDER BY m.name`
  const schema=readSource(db,tabs,describe)
  const tables=new Map(schema.map(({name,cols})=>[name,cols.split(',')]))
  const evidence=[...tables].filter(([name,cols])=>cols.includes('session_id') &&
    (name.startsWith('journal_') || ['agent_session_background','agent_session_command_receipts',
      'agent_session_attachment_claims'].includes(name)) && name!=='journal_chat_state').map(([name])=>name)
  if (!tables.has('agent_session_records') || !tables.has('journal_chat_state')) return
  if (!['journal_items','journal_events','journal_removed_turns','journal_rewind_checkpoints',
    'journal_queue_cards','journal_item_tombstones'].every(name=>evidence.includes(name)) ||
    !evidence.every(name=>/^\w+$/.test(name))) return
  const empty=evidence.map(name=>`NOT EXISTS(SELECT 1 FROM src."${name}" WHERE session_id='${id}' COLLATE NOCASE)`)
  const docs=domain=>`(SELECT json_group_array(json(j.value)) FROM profile.profile_state_documents d,
    json_each(d.payload) j WHERE d.domain='${domain}')`
  const rows=readSource(db,tabs,`SELECT s.*,r.record_json,${docs('repos')} AS repos,${docs('folderWorkspaces')} AS folders,
    (SELECT json_group_object(name,cols) FROM (${describe})) AS layout,
    (SELECT json_group_array(json_object('owner',json_extract(d.part_key,'$[1]'),'tab',json(t.value)))
      FROM profile.profile_state_document_parts d,json_each(d.payload) t
      WHERE d.domain='workspaceSession' AND json_extract(d.part_key,'$[0]')='unifiedTabs'
      AND json_extract(t.value,'$.id')='structured-agent-session-${id}' COLLATE NOCASE) AS tabs
    FROM src.agent_session_records r JOIN src.journal_chat_state s USING(session_id)
    WHERE r.session_id='${id}'
    AND (SELECT count(*) FROM src.agent_session_records WHERE session_id='${id}' COLLATE NOCASE)=1
    AND (SELECT count(*) FROM src.journal_chat_state WHERE session_id='${id}' COLLATE NOCASE)=1
    AND ${empty.join(' AND ')}
    ${tables.get('agent_session_records')?.includes('adopted_native_id')?'AND r.adopted_native_id IS NULL':''}`)
  if (rows.length!==1 || !active()) return
  const [row]=rows,record=JSON.parse(row.record_json)
  if (row.layout!==JSON.stringify(Object.fromEntries(schema.map(({name,cols})=>[name,cols])))) return
  if (!validId(row.epoch) || row.last_sequence!==0 || row.last_activity_at!==0 ||
      row.derived_turn_item_id!==null || row.history_origin_json!==null ||
      Object.entries(row).some(([k,v])=>/^(queue_|retained_sequence|highest_fence|context_boundary|accepted_handover_sequence|submissions_revision)/.test(k) &&
        v!==null && v!==0) || !idleRecord(record,id,agent) ||
      !localWorkspace(row,record,profile,fs.readdirSync(profiles).every(name=>name===profile))) return
  return {epoch:row.epoch,count:0,files:[]}
}

function importOne(item,root,index,apply,source) {
  const {sourceSid,agent,model,effort,host}=item
  if (!sourceSid) return {status:'unbound',item:{...item,sid:''}}
  const archived=Object.hasOwn(index.sessions,sourceSid)
  if (!archived && (!source || Object.keys(index.sessions).some(id=>id.toLowerCase()===sourceSid.toLowerCase())))
    return {status:'missing'}
  const session=archived ? index.sessions[sourceSid] : emptySession(source,index.profile,item)
  if (!session) return {status:'unverified-empty'}
  if (session.busy) return {status:'busy'}
  if (session.missing) return {status:'missing-attachment'}
  const cwd=item.cwd.replace(/^~(?=\/|$)/,()=>os.homedir()) || path.join(os.homedir(),'.mindflow','workspace')
  if (!path.isAbsolute(cwd) || (item.cwd && !fs.statSync(cwd,{throwIfNoEntry:false})?.isDirectory()))
    return {status:'invalid-cwd'}
  const sid=destination(host,sourceSid)
  const migration={sourceSid,host,epoch:session.epoch,entryCount:session.count,files:session.files}
  const data={version:1,sid,agent,model,effort,cwd,epoch:randomUUID(),
    requests:{},entries:[],state:'done',pendingQuestion:null,migration}
  if (archived) {
    const {index:verified,sessions:[history]}=inspectArchive(root,{sid:sourceSid,transcript:true})
    if (verified.host!==host || verified.profile!==index.profile ||
        JSON.stringify(verified.sessions[sourceSid])!==JSON.stringify(session)) throw Error()
    for (const entry of history.entries) append(data,relocate(entry,sid))
  }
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
  const {values:{archive,plan,host,out,apply,'empty-source':source}}=parseArgs({options:{
    archive:string,plan:string,host:string,out:string,'empty-source':string,apply:{type:'boolean',default:false}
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
        try { result=importOne(item,root,index,apply && !repeat,source) }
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
  console.error('导入未完成，请核对归档、设备、清单和输出路径。用法 import-orca-direct.mjs --archive DIR --plan FILE --host HOST --out FILE [--empty-source DIR] [--apply]')
  process.exitCode=1
}
