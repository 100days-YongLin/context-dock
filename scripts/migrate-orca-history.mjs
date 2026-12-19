import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {parseArgs} from 'node:util'
import {journalPage,querySqliteJson} from '../mindflow-hub/history.mjs'
import {archiveIndex,buildArchivedHandoff,checkedFile,digest,readArchivedHistory,validId} from '../mindflow-hub/direct-orca-archive.mjs'

const help=`仅处理当前用户的 Orca 本地可见会话。先停止写入并退出 Orca，保留完整原目录和资料库的加密备份。
  backup --source ORCA数据目录 (--session UUID | --all) --out 新备份目录 [--host WorkerID]
  verify --source 备份目录
  restore --source 备份目录 --out 新归档目录
  handoff --source 归档目录 --session UUID --out 新文本文件
默认归档目录为 ~/.mindflow-orca-archive-v1，可用 MINDFLOW_ORCA_ARCHIVE 指定。
备份和恢复均拒绝覆盖。先 verify 再 restore 到新目录，核对数量、附件缺失和分页，再切换目录；
回退时改回旧目录并重启读取服务。只迁移当前档案可见标签的可见历史，未复制外部引用。
默认限 local。只有明确需要共享时才指定所属 Worker ID。归档、接力文本含隐私，请勿上传。
接力仅生成供新节点使用的背景，须核对后另发新指令。不会启动推理、重发消息或改写原绑定。`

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
    if (JSON.stringify(before)!==JSON.stringify(stamp())) throw Error('源库有变化，请停止写入后重新备份')
  }
  check()
  const result=execFileSync('/usr/bin/sqlite3',['-init','/dev/null',dest,'PRAGMA wal_checkpoint(TRUNCATE); PRAGMA quick_check;'],{encoding:'utf8'})
  if (!/^0\|.*\nok\s*$/.test(result)) throw Error('源库一致性验证失败')
  return check
}

const visible=row=>row && !row.hidden && !row.isHidden && !row.hiddenAt && !row.deleted && !row.isDeleted && !row.deletedAt &&
  !row.signedOut && !row.isArchived && !row.archivedAt && !row.connectionId
async function activeTabs(profile) {
  const repos=new Map()
  for (const row of await querySqliteJson(profile,"SELECT payload FROM profile_state_documents WHERE domain='repos'"))
    for (const repo of JSON.parse(row.payload)) repos.set(repo.id,repo)
  for (const row of await querySqliteJson(profile,"SELECT payload FROM profile_state_documents WHERE domain='folderWorkspaces'"))
    for (const folder of JSON.parse(row.payload)) {
      if (folder.id && path.isAbsolute(folder.folderPath || '') && !folder.folderPath.includes('/.mindflow-custom-'))
        repos.set('folder:'+folder.id,folder)
    }
  const tabs=new Map()
  for (const row of await querySqliteJson(profile,"SELECT part_key,payload FROM profile_state_document_parts WHERE domain='workspaceSession' AND part_key LIKE '[\"unifiedTabs\",%'")) {
    const worktree=JSON.parse(row.part_key)[1].replace(/^local\|/,'')
    if (worktree.includes('|') || worktree.includes('/.mindflow-custom-')) continue
    const repo=repos.get(worktree.split('::')[0])
    if (!visible(repo)) continue
    for (const tab of JSON.parse(row.payload)) {
      if (!visible(tab) || tab.contentType!=='agent-session' || !tab.id?.startsWith('structured-agent-session-')) continue
      const sid=tab.id.slice('structured-agent-session-'.length)
      if (validId(sid)) tabs.set(sid,tab.customLabel || tab.label || '')
    }
  }
  return tabs
}

function attachments(entry,folder,out,session) {
  const refs=new Set(entry.images?.map(image=>image.path))
  if (entry.role==='user') for (const match of entry.text.matchAll(/^- \[(?:附图|附件) \d+: [^\]\r\n]+\] (\/[^\r\n]+)$/gm)) refs.add(match[1])
  if (!refs.size) return
  entry.archiveAttachments=[]
  for (const original of refs) {
    const ref={original}
    entry.archiveAttachments.push(ref)
    // Never follow pasted paths, symlinks or links to files outside the store.
    if (path.dirname(original)!==folder || path.normalize(original)!==original || !fs.existsSync(original)) {
      session.missing++
      continue
    }
    try { owned(folder,true); owned(original) } catch { session.missing++; continue }
    const data=fs.readFileSync(original)
    const ext=path.extname(original)
    const file=digest(data)+(/^\.[a-zA-Z0-9]{1,12}$/.test(ext)?ext:'')
    if (!session.files.includes(file)) {
      write(path.join(out,file),data)
      session.files.push(file)
    }
    ref.file=file
  }
}

async function backup(source,out,{session:sid,all,host='local'}) {
  if ((sid!==undefined)===Boolean(all) || (sid!==undefined && !validId(sid)) || !/^[\w.-]{1,128}$/.test(host) || host==='auto') throw Error(help)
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
    const checkTabs=snapshot(path.join(current,'profile-state.db'),tabsDb)
    const checkDb=snapshot(path.join(source,'agent-session-domain.db'),db)
    const tabs=await activeTabs(tabsDb)
    const index={version:1,createdAt:new Date().toISOString(),source:'orca',profile,host,sessions:{}}
    const folder=path.join(source,'agent-session-attachments')
    for (const [id,title] of tabs) {
      if (sid && sid!==id) continue
      const records=await querySqliteJson(db,"SELECT record_json FROM agent_session_records WHERE session_id='"+id+"'")
      if (records.length!==1) continue
      const record=JSON.parse(records[0].record_json)
      if (!visible(record) || (record.profileId && record.profileId!==profile)) continue
      let page=await journalPage(id,null,db,folder)
      if (!page?.entries.length) continue
      const dir=path.join(out,id),files=path.join(dir,'attachments')
      mkdir(dir); mkdir(files)
      const session=index.sessions[id]={epoch:page.epoch,title,model:record.options?.model || '',
        busy:Boolean(page.pendingQuestion || page.journal?.hasPendingQueue || page.sessionOccupied ||
          ['working','waiting','blocked'].includes(page.state)),pages:{},files:[],missing:0,count:0}
      let key='latest'
      for (;;) {
        const {epoch,entries,cursor}=page
        for (const entry of entries) attachments(entry,folder,files,session)
        const data=JSON.stringify({orcaSessionId:id,epoch,entries,cursor})
        write(path.join(dir,key+'.json'),data)
        session.pages[key]=digest(data)
        session.count+=entries.length
        if (!cursor) break
        key=String(cursor.before)
        page=await journalPage(id,cursor,db,folder)
      }
    }
    checkDb(); checkTabs()
    if ((fs.existsSync(indexFile)?fs.readFileSync(indexFile,'utf8'):undefined)!==initialIndex)
      throw Error('活动档案已切换，备份已中止')
    if (!Object.keys(index.sessions).length) throw Error('当前档案中没有符合条件的可见会话')
    const data=JSON.stringify(index,null,2)
    write(path.join(out,'manifest.json'),data)
    write(path.join(out,'SHA256'),digest(data))
  } finally {fs.rmSync(temp,{recursive:true,force:true})}
}

function verify(root,out) {
  const index=archiveIndex(root)
  let entries=0,missing=0,attachments=0
  for (const [id,session] of Object.entries(index.sessions)) {
    if (!validId(id)) throw Error('归档会话标识无效')
    const dir=path.join(root,id),dest=out && path.join(out,id)
    if (out) {mkdir(dest);mkdir(path.join(dest,'attachments'))}
    const seen=new Set()
    let cursor,count=0
    do {
      const page=readArchivedHistory(id,cursor,root,index.host)
      const key=cursor ? String(cursor.before) : 'latest'
      if (seen.has(key) || !page.entries.length) throw Error('归档分页无效')
      seen.add(key)
      count+=page.entries.length
      if (out) write(path.join(dest,key+'.json'),checkedFile(path.join(dir,key+'.json'),session.pages[key]))
      cursor=page.cursor
    } while (cursor)
    if (count!==session.count || seen.size!==Object.keys(session.pages).length) throw Error('归档数量不符')
    for (const file of session.files) {
      if (!/^[a-f0-9]{64}(?:\.[a-zA-Z0-9]{1,12})?$/.test(file)) throw Error('归档附件标识无效')
      const data=checkedFile(path.join(dir,'attachments',file),file.slice(0,64))
      if (out) write(path.join(dest,'attachments',file),data)
      attachments++
    }
    entries+=count
    missing+=session.missing
  }
  if (out) for (const file of ['manifest.json','SHA256']) write(path.join(out,file),fs.readFileSync(path.join(root,file)))
  return {sessions:Object.keys(index.sessions).length,entries,attachments,missing,host:index.host}
}

async function main() {
  const {values:opts,positionals:[action,...extra]}=parseArgs({allowPositionals:true,options:{
    source:{type:'string'},out:{type:'string'},host:{type:'string'},session:{type:'string'},all:{type:'boolean'},help:{type:'boolean'}}})
  if (opts.help) return console.log(help)
  if (!opts.source || extra.length || !['backup','verify','restore','handoff'].includes(action)) throw Error(help)
  const source=path.resolve(opts.source)
  if (action!=='backup' && (opts.host!==undefined || opts.all || (action!=='handoff' && opts.session!==undefined))) throw Error(help)
  if (action==='verify') return console.log(verify(source))
  if (!opts.out) throw Error(help)
  const dest=path.resolve(opts.out)
  const target=path.join(fs.realpathSync(path.dirname(dest)),path.basename(dest))
  if (target.startsWith(fs.realpathSync(source)+path.sep)) throw Error('目标必须位于来源目录之外')
  if (action==='handoff') {
    verify(source)
    const {sessions,host}=archiveIndex(source)
    const model=sessions[opts.session]?.model
    return write(dest,await buildArchivedHandoff({orcaSessionId:opts.session,launchedModel:model},source,host))
  }
  mkdir(dest)
  try {
    if (action==='backup') await backup(source,dest,opts)
    else verify(source,dest)
    console.log(verify(dest))
  } catch (error) {
    fs.rmSync(dest,{recursive:true,force:true})
    throw error
  }
}
main().catch(error=>{console.error(error.message);process.exitCode=1})
