import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {isDeepStrictEqual,parseArgs} from 'node:util'
import {journalPage,querySqliteJson} from '../mindflow-hub/history.mjs'
import {archiveIndex,archivedLaunchPrompt,buildArchivedHandoff,digest,inspectArchive,validId} from '../mindflow-hub/direct-orca-archive.mjs'

const help=`仅备份当前用户的 Orca 本地可见会话。备份前停止写入并退出 Orca，保留原目录和资料库的加密备份。
已有归档可直接离线使用 list、export、verify、restore 和 handoff，无需安装 Orca。
  backup --source ORCA数据目录 (--session UUID | --all) --out 新备份目录 [--host WorkerID]
  verify --source 备份目录
  restore --source 备份目录 --out 新归档目录
  list --source 归档目录
  export --source 归档目录 --session UUID --out 完整历史.json
  handoff --source 归档目录 --session UUID --out 接力.txt [--instruction-file 新指令.txt]
默认归档目录为 ~/.mindflow-orca-archive-v1，可用 MINDFLOW_ORCA_ARCHIVE 指定。
重复执行时核验后复用相同输出，不覆盖不同内容。先 verify 再 restore 到新目录，核对数量、附件缺失和分页，再切换目录；
回退时改回旧目录并重启读取服务。只迁移当前档案可见标签的可见历史，未复制外部引用。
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

const conflict='目标已存在且内容或权限不同，请改用新路径，原件已保留'
function verify(root,out) {
  const copy=out && ((id,file,data)=>{
    const dir=path.join(out,id)
    if (!fs.existsSync(dir)) {mkdir(dir);mkdir(path.join(dir,'attachments'))}
    write(path.join(dir,file),data)
  })
  const {index,sessions}=inspectArchive(root,{copy})
  if (out) {
    // Preserve original manifest bytes while checking that the snapshot did not rotate.
    const data=fs.readFileSync(path.join(root,'manifest.json'))
    if (!isDeepStrictEqual(JSON.parse(data),index)) throw Error('来源归档有变化，请重试')
    write(path.join(out,'manifest.json'),data)
    write(path.join(out,'SHA256'),digest(data))
  }
  const sum=key=>sessions.reduce((total,s)=>total+s[key],0)
  return {index,summary:{sessions:sessions.length,entries:sum('count'),attachments:sum('attachments'),
    missing:sum('missing'),host:index.host}}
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
    if (action==='backup') await backup(source,temp,opts)
    else verify(source,temp)
    const {index,summary}=verify(temp)
    try {mkdir(dest)} catch (error) {
      if (error.code!=='EEXIST') throw error
      const existing=verify(dest).index
      // Repeating a backup changes the capture clock, not the source identity.
      if (action==='backup') index.createdAt=existing.createdAt
      if (!isDeepStrictEqual(index,existing)) throw Error(conflict)
      return console.log({...summary,reused:true})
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
    console.log(summary)
  } finally {fs.rmSync(temp,{recursive:true,force:true})}
}

async function main() {
  const {values:opts,positionals:[action,...extra]}=parseArgs({allowPositionals:true,options:{
    source:{type:'string'},out:{type:'string'},host:{type:'string'},session:{type:'string'},all:{type:'boolean'},
    'instruction-file':{type:'string'},help:{type:'boolean'}}})
  if (opts.help) return console.log(help)
  const allowed={
    backup:['session','all','host','out'],verify:[],list:[],restore:['out'],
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
main().catch(error=>{console.error(error.message);process.exitCode=1})
