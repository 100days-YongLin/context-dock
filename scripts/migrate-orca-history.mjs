import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {isDeepStrictEqual,parseArgs} from 'node:util'
import {journalPage,querySqliteJson} from '../mindflow-hub/history.mjs'
import {onlineCopy,selectedDigest} from './migrate-orca-online.mjs'
import {archiveIndex,archivedLaunchPrompt,buildArchivedHandoff,digest,inspectArchive,validId} from '../mindflow-hub/direct-orca-archive.mjs'

const help=`仅备份当前用户的 Orca 本地可见会话。离线备份前停止写入并退出 Orca，保留原目录和资料库的加密备份。
已有归档可直接离线使用 list、export、verify、restore 和 handoff，无需安装 Orca。
  backup --source ORCA数据目录 (--session UUID | --all | --sids FILE [--online] [--base 旧归档目录]) --out 新备份目录 [--host WorkerID]
  verify --source 备份目录
  restore --source 备份目录 --out 新归档目录
  list --source 归档目录
  export --source 归档目录 --session UUID --out 完整历史.json
  handoff --source 归档目录 --session UUID --out 接力.txt [--instruction-file 新指令.txt]
默认归档目录为 ~/.mindflow-orca-archive-v1，可用 MINDFLOW_ORCA_ARCHIVE 指定。
重复执行时核验后复用相同输出，不覆盖不同内容。先 verify 再 restore 到新目录，核对数量、附件缺失和分页，再切换目录；
回退时改回旧目录并重启读取服务。默认只迁移当前档案可见标签的可见历史，未复制外部引用。
--sids 只接收本人本机绑定的非空 JSON UUID 字符串数组。可包含关闭标签或项目 hiddenAt 的会话，仍排除隐藏、删除和外机会话。
清单模式可归档本机默认 Orca 库中与 Codex 线程匹配的生成图。原生上传子目录须有同会话认领记录。普通外部路径仍不读取。
清单报告按从 1 开始的位置列出缺失、不可用、空历史及忙碌项。忙碌历史只读。部分成功会标记 incomplete，请核对后再切换。
--base 要求完整清单，核验旧归档同档案同设备、原历史和附件未变后另存新快照，不就地追加。
--online 仅限 --sids，使用 SQLite 只读在线备份。所选会话或归属变化时整批停止，请将仍在写入的会话另列一批。
在线读取需要 sqlite3 的 sha3_query，允许 SQLite 维护临时共享内存读标记。校验截止到末次只读事务，不冻结后续写入。
默认限 local。只有明确需要共享时才指定所属 Worker ID。归档、接力文本含隐私，请勿上传。
接力仅生成背景或附带新指令的文件，核对后供新直连节点使用。不会启动推理、重发消息或改写原绑定。`

const write=(file,data)=>fs.writeFileSync(file,data,{flag:'wx',mode:0o600})
const mkdir=dir=>fs.mkdirSync(dir,{mode:0o700})
function owned(file,dir=false) {
  const st=fs.lstatSync(file)
  if ((dir?!st.isDirectory():!st.isFile()) || st.uid!==process.getuid() || (!dir && st.nlink!==1))
    throw Error('仅可读取本人所有的普通文件和目录')
  return st
}

// Copy the main file and WAL while quiescent. SQLite may create sidecars only
// in the private scratch directory, never in the source profile.
function snapshot(file,dest) {
  if (fs.existsSync(file+'-journal')) throw Error('请先正常关闭 Orca 再备份')
  const stamp=()=>['','-wal'].map(ext=>{
    if (ext && !fs.existsSync(file+ext)) return null
    const {ino,size,mtimeMs,ctimeMs}=owned(file+ext)
    return [ino,size,mtimeMs,ctimeMs]
  })
  const before=stamp()
  fs.copyFileSync(file,dest)
  if (before[1]) fs.copyFileSync(file+'-wal',dest+'-wal')
  const check=()=>{
    if (fs.existsSync(file+'-journal') || JSON.stringify(before)!==JSON.stringify(stamp())) throw Error('源库有变化，请停止写入后重新备份')
  }
  check()
  const result=execFileSync('/usr/bin/sqlite3',['-init','/dev/null',dest,'PRAGMA wal_checkpoint(TRUNCATE); PRAGMA quick_check;'],{encoding:'utf8',stdio:'pipe'})
  if (!/^0\|.*\nok\s*$/.test(result)) throw Error('源库一致性验证失败')
  return check
}

const visible=row=>row && !row.hidden && !row.isHidden && !row.hiddenAt && !row.deleted && !row.isDeleted && !row.deletedAt &&
  !row.signedOut && !row.isArchived && !row.archivedAt && !row.connectionId
function readIds(file) {
  if (!file || owned(file).size>1024*1024) throw Error('请提供不超过 1 MiB 的会话清单')
  let ids
  try { ids=JSON.parse(fs.readFileSync(file,'utf8')) } catch {}
  if (!Array.isArray(ids) || !ids.length || !ids.every(validId) ||
      new Set(ids.map(id=>id.toLowerCase())).size!==ids.length)
    throw Error('清单必须是非空 JSON UUID 字符串数组，不可重复')
  return ids
}

async function activeTabs(profile,explicit) {
  const repos=new Map()
  for (const row of await querySqliteJson(profile,"SELECT payload FROM profile_state_documents WHERE domain='repos'"))
    for (const repo of JSON.parse(row.payload)) repos.set(repo.id,repo)
  for (const row of await querySqliteJson(profile,"SELECT payload FROM profile_state_documents WHERE domain='folderWorkspaces'"))
    for (const folder of JSON.parse(row.payload)) {
      if (folder.id && path.isAbsolute(folder.folderPath || '') && !folder.folderPath.includes('/.mindflow-custom-'))
        repos.set('folder:'+folder.id,folder)
    }
  // hiddenAt on a project only removes it from the sidebar. Never relax
  // visibility on the tab, session or journal, even for an explicit binding.
  const allowed=worktree=>{
    if (typeof worktree!=='string' || worktree.includes('|') || worktree.includes('/.mindflow-custom-')) return false
    const repo=repos.get(worktree.split('::')[0])
    return repo && !repo.path?.includes('/.mindflow-custom-') && visible(explicit?{...repo,hiddenAt:null}:repo)
  }
  const tabs=new Map(),denied=new Set(),owners=new Map()
  for (const row of await querySqliteJson(profile,"SELECT part_key,payload FROM profile_state_document_parts WHERE domain='workspaceSession' AND part_key LIKE '[\"unifiedTabs\",%'")) {
    const owner=JSON.parse(row.part_key)[1],worktree=owner.replace(/^local\|/,'')
    for (const tab of JSON.parse(row.payload)) {
      if (!tab.id?.startsWith('structured-agent-session-')) continue
      const sid=tab.id.slice('structured-agent-session-'.length)
      if (!validId(sid)) continue
      if (owners.has(sid)) denied.add(sid)
      owners.set(sid,owner)
      if (!allowed(worktree) || !visible(tab) || tab.contentType!=='agent-session') denied.add(sid)
      else tabs.set(sid,tab.customLabel || tab.label || '')
    }
  }
  return {tabs,denied,allowed,owners}
}

function eligible(record,id,profile,{tabs,denied,allowed},singleProfile) {
  if (!visible(record) || denied.has(id) || (record.sessionId && record.sessionId!==id) ||
      (record.profileId && record.profileId!==profile)) return false
  const loc=record.location
  if (loc && (!visible(loc) || loc.wslDistro || (loc.executionHostId && loc.executionHostId!=='local'))) return false
  if (tabs.has(id)) return true
  // A closed tab no longer proves profile membership. A UUID alone is insufficient.
  if (loc && !allowed(loc.workspaceId)) return false
  return record.profileId===profile || (singleProfile && loc?.executionHostId==='local' && record.sessionId===id)
}

// Only structured image references may extend the flat attachment store.
// An arbitrary source database must never authorize reads from this user's Codex home.
async function attachmentBytes(original,entry,{folder,db,id,record,claims,generated}) {
  if (path.normalize(original)!==original) return
  const parent=path.dirname(original),key=path.basename(parent)
  const nested=parent!==folder
  let root=folder
  if (nested) {
    if (!validId(key) || !entry.images?.some(image=>image.path===original)) return
    if (path.dirname(parent)===folder && claims && entry.role==='user') {
      const rows=await querySqliteJson(db,`SELECT session_id FROM agent_session_attachment_claims WHERE upload_id='${key}' LIMIT 2`)
      if (rows.length!==1 || rows[0].session_id!==id) return
    } else if (generated && path.dirname(parent)===generated && entry.role==='assistant' &&
        record.provider==='codex' && record.sessionId===id &&
        Array.isArray(record.providerHandleChain) && record.providerHandleChain.some(h=>h?.handle?.threadId===key) &&
        /^[a-zA-Z0-9]{4}[-_]/.test(path.basename(original)) && original.endsWith('.png') &&
        validId(path.basename(original,'.png').slice(5))) {
      root=generated
    } else return
  }
  let fd
  try {
    if (root===generated) owned(path.dirname(root),true)
    owned(root,true)
    if (nested) owned(parent,true)
    const st=owned(original)
    if (nested && (!st.size || st.size>8*1024*1024)) return
    fd=fs.openSync(original,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
    const opened=fs.fstatSync(fd)
    if (opened.dev!==st.dev || opened.ino!==st.ino || opened.nlink!==1 ||
        fs.realpathSync(original)!==path.join(fs.realpathSync(root),...(nested?[key]:[]),path.basename(original))) return
    const data=fs.readFileSync(fd)
    if (data.length!==st.size || fs.fstatSync(fd).ctimeMs!==st.ctimeMs) return
    if (nested && !/^(?:\x89PNG\r\n\x1a\n|\xff\xd8\xff|GIF8[79]a|RIFF[\s\S]{4}WEBP)/.test(data.toString('latin1',0,12))) return
    return data
  } catch { return }
  finally { if (fd!==undefined) fs.closeSync(fd) }
}

async function attachments(entry,context,out,session) {
  const refs=new Set(entry.images?.map(image=>image.path))
  if (entry.role==='user') for (const match of entry.text.matchAll(/^- \[(?:附图|附件) \d+: [^\]\r\n]+\] (\/[^\r\n]+)$/gm)) refs.add(match[1])
  if (!refs.size) return
  entry.archiveAttachments=[]
  for (const original of refs) {
    const ref={original}
    entry.archiveAttachments.push(ref)
    const data=await attachmentBytes(original,entry,context)
    if (!data) { session.missing++; continue }
    const ext=path.extname(original)
    const file=digest(data)+(/^\.[a-zA-Z0-9]{1,12}$/.test(ext)?ext:'')
    if (!session.files.includes(file)) {
      write(path.join(out,file),data)
      session.files.push(file)
    }
    ref.file=file
  }
}

async function backup(source,out,{session:sid,all,sids,base,online,host='local'},validate) {
  if ([sid,all,sids].filter(v=>v!==undefined).length!==1 || (sid!==undefined && !validId(sid)) ||
      (online && !sids) || (base!==undefined && (!base || !sids)) || !/^[\w.-]{1,128}$/.test(host) || host==='auto') throw Error(help)
  const ids=sids===undefined?null:readIds(sids)
  const report=ids && {requested:ids.length,missingSessions:[],unavailable:[],empty:[],busyPositions:[]}
  owned(source,true)
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'orca-migration-'))
  try {
    const indexFile=path.join(source,'orca-profile-index.json')
    let profile='local-default',initialIndex
    if (fs.existsSync(indexFile)) {
      owned(indexFile)
      initialIndex=fs.readFileSync(indexFile,'utf8')
      profile=JSON.parse(initialIndex).activeProfileId
      if (typeof profile!=='string' || !/^[\w-][\w.-]*$/.test(profile)) throw Error('无法确认活动档案')
    }
    const profiles=path.join(source,'profiles'),current=path.join(profiles,profile)
    owned(profiles,true); owned(current,true)
    const db=path.join(temp,'sessions.db'),tabsDb=path.join(temp,'tabs.db')
    const tabsFile=path.join(current,'profile-state.db'),dbFile=path.join(source,'agent-session-domain.db')
    const capture=online?onlineCopy:snapshot
    const checkTabs=capture(tabsFile,tabsDb,owned)
    const checkDb=capture(dbFile,db,owned)
    const claims=(await querySqliteJson(db,"SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_session_attachment_claims'")).length===1
    const initial=online && selectedDigest(db,ids,owned,claims)
    const scope=await activeTabs(tabsDb,!!ids)
    const recordsById=new Map()
    const singleProfile=fs.readdirSync(profiles).every(name=>name===profile)
    const index={version:1,createdAt:new Date().toISOString(),source:'orca',profile,host,sessions:{}}
    const local=path.join(os.homedir(),'Library/Application Support/orca')
    const native=ids && fs.existsSync(local) && fs.realpathSync(source)===fs.realpathSync(local)
    const folder=path.join(native?local:source,'agent-session-attachments')
    const generated=native && path.join(os.homedir(),'.codex','generated_images')
    for (const [pos,id] of (ids || [...scope.tabs.keys()]).entries()) {
      if (sid && sid!==id) continue
      const records=await querySqliteJson(db,`SELECT record_json,
        (SELECT epoch FROM journal_chat_state WHERE session_id='${id}') AS epoch
        FROM agent_session_records WHERE session_id='${id}'`)
      if (records.length!==1) { report?.missingSessions.push(pos+1); continue }
      const record=JSON.parse(records[0].record_json)
      if (online) recordsById.set(id,record)
      if (!eligible(record,id,profile,scope,singleProfile)) { report?.unavailable.push(pos+1); continue }
      if (!validId(records[0].epoch)) { report?.missingSessions.push(pos+1); continue }
      const title=scope.tabs.get(id) || ''
      let page=await journalPage(id,null,db,folder)
      const busy=Boolean(page?.pendingQuestion || page?.journal?.hasPendingQueue || page?.sessionOccupied ||
        ['working','waiting','blocked'].includes(page?.state))
      if (busy) report?.busyPositions.push(pos+1)
      if (!page?.entries.length) { report?.empty.push(pos+1); continue }
      const dir=path.join(out,id),files=path.join(dir,'attachments')
      const context={folder,db,id,record,claims,generated}
      mkdir(dir); mkdir(files)
      const session=index.sessions[id]={epoch:page.epoch,title,model:record.options?.model || '',
        busy,pages:{},files:[],missing:0,count:0}
      let key='latest'
      for (;;) {
        const {epoch,entries,cursor}=page
        if (epoch!==records[0].epoch || !entries.length || Object.hasOwn(session.pages,key))
          throw Error('会话分页或历史版本异常，备份已中止')
        for (const entry of entries) await attachments(entry,context,files,session)
        const data=JSON.stringify({orcaSessionId:id,epoch,entries,cursor})
        write(path.join(dir,key+'.json'),data)
        session.pages[key]=digest(data)
        session.count+=entries.length
        if (!cursor) break
        key=String(cursor.before)
        page=await journalPage(id,cursor,db,folder)
      }
    }
    if (report) report.incomplete=Object.keys(index.sessions).length!==ids.length
    if (report && !Object.keys(index.sessions).length) console.log(JSON.stringify({...report,sessions:0}))
    if (!Object.keys(index.sessions).length) throw Error('当前档案中没有符合条件的可见会话')
    const data=JSON.stringify(index,null,2)
    write(path.join(out,'manifest.json'),data)
    write(path.join(out,'SHA256'),digest(data))
    const result=validate()
    if (online) {
      const final=path.join(temp,'final.db')
      onlineCopy(tabsFile,final,owned)
      const latest=await activeTabs(final,true)
      const single=fs.readdirSync(profiles).every(name=>name===profile)
      const changed=ids.some(id=>{
        const record=recordsById.get(id)
        return scope.owners.get(id)!==latest.owners.get(id) || scope.tabs.get(id)!==latest.tabs.get(id) ||
          scope.denied.has(id)!==latest.denied.has(id) || (record &&
            eligible(record,id,profile,scope,singleProfile)!==eligible(record,id,profile,latest,single))
      })
      if (changed || selectedDigest(dbFile,ids,owned,claims)!==initial)
        throw Error('所选会话、消息或标签归属已变化，备份已中止，请重新核对清单')
    } else { checkDb(); checkTabs() }
    if ((fs.existsSync(indexFile)?fs.readFileSync(indexFile,'utf8'):undefined)!==initialIndex)
      throw Error('活动档案已切换，备份已中止')
    return {...result,report}
  } finally {fs.rmSync(temp,{recursive:true,force:true})}
}

const conflict='目标已存在且内容或权限不同，请改用新路径，原件已保留'
function verify(root,out,visit) {
  const copy=out && ((id,file,data)=>{
    const dir=path.join(out,id)
    if (!fs.existsSync(dir)) {mkdir(dir);mkdir(path.join(dir,'attachments'))}
    write(path.join(dir,file),data)
  })
  const {index,sessions}=inspectArchive(root,{copy:copy || visit})
  if (out) {
    // Preserve original manifest bytes while checking that the snapshot did not rotate.
    const data=fs.readFileSync(path.join(root,'manifest.json'))
    if (!isDeepStrictEqual(JSON.parse(data),index)) throw Error('来源归档有变化，请重试')
    write(path.join(out,'manifest.json'),data)
    write(path.join(out,'SHA256'),digest(data))
  }
  const sum=key=>sessions.reduce((total,s)=>total+s[key],0)
  return {index,summary:{sessions:sessions.length,entries:sum('count'),attachments:sum('attachments'),
    missing:sum('missing'),busy:sessions.filter(s=>s.busy).length,host:index.host}}
}

// Pagination shifts after every append. Compare original entries by ordinal
// before inspectArchive rewrites attachment paths for the current machine.
function incrementalCheck(base) {
  const pending=new Map()
  const conflict=()=>{throw Error('增量校验失败，设备、档案、历史或附件有变化，请保留原件并另做完整备份')}
  const visit=compare=>(id,file,data)=>{
    if (!file.endsWith('.json') || file.includes(path.sep)) return
    for (const entry of JSON.parse(data).entries) {
      const key=id+':'+entry.ordinal
      if (!compare) {
        const missing=entry.archiveAttachments?.flatMap((ref,i)=>ref.file?[]:[i])
        pending.set(key,{hash:digest(JSON.stringify(entry)),missing})
      } else if (pending.has(key)) {
        // A missing reference can acquire a verified file. Never ignore a
        // changed original path, an existing digest or a lost attachment.
        const {hash,missing}=pending.get(key)
        for (const i of missing || []) if (entry.archiveAttachments?.[i]) delete entry.archiveAttachments[i].file
        if (hash!==digest(JSON.stringify(entry))) conflict()
        pending.delete(key)
      }
    }
  }
  const {index:old}=verify(base,null,visit(false))
  return {
    visit:visit(true),
    finish(index) {
      if (pending.size || old.host!==index.host || old.profile!==index.profile ||
          Object.entries(old.sessions).some(([id,row])=>index.sessions[id]?.epoch!==row.epoch)) conflict()
    }
  }
}

function outputFile(dest,text) {
  if (fs.lstatSync(dest,{throwIfNoEntry:false})) {
    if (owned(dest).mode & 0o077 || !fs.readFileSync(dest).equals(Buffer.from(text))) throw Error(conflict)
    return console.log('已核验并复用原文件')
  }
  const tmp=fs.mkdtempSync(path.join(path.dirname(dest),'.orca-output-'))
  try {
    const file=path.join(tmp,'result')
    write(file,text)
    fs.linkSync(file,dest)
  } finally {fs.rmSync(tmp,{recursive:true,force:true})}
}

async function publish(action,source,dest,opts) {
  // Stage outside the active archive. Publish the checksum last, and never
  // remove an existing target on failure, including competing restores.
  if (action==='restore' && fs.lstatSync(dest,{throwIfNoEntry:false})) {
    const {index,summary}=verify(source)
    if (!isDeepStrictEqual(index,verify(dest).index)) throw Error(conflict)
    return console.log({...summary,reused:true})
  }
  const temp=fs.mkdtempSync(path.join(path.dirname(dest),'.orca-stage-'))
  try {
    const validate=()=>{
      const check=opts.base && incrementalCheck(opts.base)
      const result=verify(temp,null,check?.visit)
      check?.finish(result.index)
      return result
    }
    if (action==='restore') verify(source,temp)
    const {index,summary,report}=action==='backup'?await backup(source,temp,opts,validate):validate()
    const print=extra=>console.log(report?JSON.stringify({...summary,...report,...extra}):{...summary,...extra})
    try {mkdir(dest)} catch (error) {
      if (error.code!=='EEXIST') throw error
      const existing=verify(dest).index
      // Repeating a backup changes the capture clock, not the source identity.
      if (action==='backup') index.createdAt=existing.createdAt
      if (!isDeepStrictEqual(index,existing)) throw Error(conflict)
      return print({reused:true})
    }
    const moved=[]
    try {
      for (const name of [...Object.keys(index.sessions),'manifest.json','SHA256']) {
        fs.renameSync(path.join(temp,name),path.join(dest,name))
        moved.push(name)
      }
    } catch (error) {
      for (const name of moved.reverse()) fs.renameSync(path.join(dest,name),path.join(temp,name))
      fs.rmdirSync(dest)
      throw error
    }
    print()
  } finally {fs.rmSync(temp,{recursive:true,force:true})}
}

async function main() {
  const {values:opts,positionals:[action,...extra]}=parseArgs({allowPositionals:true,options:{
    source:{type:'string'},out:{type:'string'},host:{type:'string'},session:{type:'string'},all:{type:'boolean'},
    sids:{type:'string'},base:{type:'string'},online:{type:'boolean'},'instruction-file':{type:'string'},help:{type:'boolean'}}})
  if (opts.help) return console.log(help)
  const allowed={
    backup:['session','all','sids','base','online','host','out'],verify:[],list:[],restore:['out'],
    export:['session','out'],handoff:['session','out','instruction-file']
  }
  if (!opts.source || extra.length || !Object.hasOwn(allowed,action) ||
      Object.keys(opts).some(key=>key!=='source' && !allowed[action].includes(key))) throw Error(help)
  const source=path.resolve(opts.source)
  if (action==='verify') return console.log(verify(source).summary)
  if (action==='list') return console.log(JSON.stringify(inspectArchive(source).sessions,null,2))
  if (!opts.out) throw Error(help)
  const dest=path.resolve(opts.out)
  const target=path.join(fs.realpathSync(path.dirname(dest)),path.basename(dest))
  const origin=fs.realpathSync(source)
  if (target===origin || target.startsWith(origin+path.sep)) throw Error('目标必须位于来源目录之外')
  if (opts.base!==undefined) {
    if (!opts.base || !opts.sids) throw Error(help)
    const base=fs.realpathSync(opts.base)
    if (target===base || target.startsWith(base+path.sep)) throw Error('增量备份必须另存到旧归档之外')
  }
  if (action==='backup' || action==='restore') return publish(action,source,dest,opts)
  const sid=opts.session
  if (!validId(sid)) throw Error('请用 list 核对会话 UUID')
  if (action==='export') {
    const {sessions}=inspectArchive(source,{sid,transcript:true})
    return outputFile(dest,JSON.stringify(sessions[0],null,2)+'\n')
  }
  const {host}=archiveIndex(source)
  const file=opts['instruction-file']
  if (file!==undefined) {
    owned(file)
    return outputFile(dest,await archivedLaunchPrompt(sid,fs.readFileSync(file,'utf8'),source,host))
  }
  outputFile(dest,await buildArchivedHandoff({orcaSessionId:sid},source,host))
}
main().catch(error=>{
  // SQLite, JSON parsers and filesystem errors may include SQL, paths or user input.
  console.error(error.message===help || (!error.code && error.constructor===Error && /^[\u4e00-\u9fff]/.test(error.message))
    ? error.message : '无法读取或校验迁移数据，请检查来源、权限与备份目录')
  process.exitCode=1
})
