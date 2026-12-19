import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {createHash} from 'node:crypto'
import {unpackPrompt} from './prompt-decoder.mjs'
import {workerPrompt} from './context.mjs'
import {buildHandoff} from './handoff.mjs'

export const archiveRoot=()=>process.env.MINDFLOW_ORCA_ARCHIVE || path.join(os.homedir(),'.mindflow-orca-archive-v1')
export const validId=value=>typeof value==='string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value)
export const digest=data=>createHash('sha256').update(data).digest('hex')
const damaged='Orca 历史归档不完整或已损坏，请核验备份'

export function privateDirectory(dir) {
  const stat=fs.lstatSync(dir)
  if (!stat.isDirectory() || (process.getuid && (stat.uid!==process.getuid() || stat.mode & 0o077)))
    throw Error('历史归档须使用当前用户的私有目录')
}

export function checkedFile(file,hash) {
  const stat=fs.lstatSync(file)
  if (!stat.isFile() || stat.nlink!==1 || (process.getuid && stat.uid!==process.getuid())) throw Error(damaged)
  const data=fs.readFileSync(file)
  if (hash!==digest(data)) throw Error(damaged)
  return data
}

export function archiveIndex(root) {
  privateDirectory(root)
  const marker=path.join(root,'SHA256')
  if (!fs.lstatSync(marker).isFile()) throw Error(damaged)
  const index=JSON.parse(checkedFile(path.join(root,'manifest.json'),fs.readFileSync(marker,'utf8').trim()))
  if (index.version!==1 || index.source!=='orca' || typeof index.profile!=='string' || !index.profile ||
      typeof index.host!=='string' || !/^[\w.-]{1,128}$/.test(index.host) || index.host==='auto' ||
      !Number.isFinite(Date.parse(index.createdAt)) || !index.sessions || !Object.keys(index.sessions).length ||
      !Object.keys(index.sessions).every(validId)) throw Error(damaged)
  return index
}

function lookup(sid,root,host,orcaRoot,index) {
  if (!validId(sid) || !fs.existsSync(root)) return null
  index ??= archiveIndex(root)
  if (host!==index.host) return null
  if (orcaRoot) {
    const profile=path.join(orcaRoot,'orca-profile-index.json')
    if (fs.existsSync(profile) && (!fs.lstatSync(profile).isFile() ||
        JSON.parse(fs.readFileSync(profile,'utf8')).activeProfileId!==index.profile)) return null
  }
  const session=index.sessions[sid]
  if (!session) return null
  const dir=path.join(root,sid)
  privateDirectory(dir)
  if (!validId(session.epoch) || !session.pages?.latest || typeof session.busy!=='boolean' ||
      !Number.isSafeInteger(session.count) || session.count<1 || !Number.isSafeInteger(session.missing) ||
      session.missing<0 || !Array.isArray(session.files) || new Set(session.files).size!==session.files.length ||
      !session.files.every(file=>typeof file==='string' && /^[a-f0-9]{64}(?:\.[a-zA-Z0-9]{1,12})?$/.test(file)))
    throw Error(damaged)
  return {session,dir,source:{provider:'orca',host,orcaSessionId:sid,epoch:session.epoch,archivedAt:index.createdAt}}
}

export function archivedImageOptions(sid,root=archiveRoot(),host='local') {
  const archive=lookup(sid,root,host)
  const allowedDirs=[]
  if (archive) {
    const images=path.join(archive.dir,'attachments')
    privateDirectory(images)
    allowedDirs.push(images)
  }
  return {allowedDirs,dbPath:''}
}

export function archivedImageBytes(file,sid,host,orcaRoot) {
  const root=archiveRoot()
  if (!fs.existsSync(root) || path.relative(fs.realpathSync(root),file).startsWith('..')) return null
  const archive=lookup(sid,root,host,orcaRoot)
  const name=path.basename(file)
  if (!archive?.session.files.includes(name)) throw Error(damaged)
  const folder=path.join(archive.dir,'attachments')
  privateDirectory(folder)
  if (fs.realpathSync(folder)!==path.dirname(file) || fs.statSync(file).size>8*1024*1024) throw Error(damaged)
  return checkedFile(file,name.slice(0,64))
}

export function readArchivedHistory(sid,cursor,root=archiveRoot(),host='local',orcaRoot) {
  const archive=lookup(sid,root,host,orcaRoot)
  if (!archive) return null
  return readPage(archive,cursor)
}

function readPage({session,dir,source},cursor,copy) {
  const sid=source.orcaSessionId
  if (cursor && (cursor.epoch!==session.epoch || !Number.isSafeInteger(cursor.before) || cursor.before<1))
    throw Error('历史归档位置无效')
  const key=cursor ? String(cursor.before) : 'latest'
  const hash=session.pages[key]
  if (!hash) throw Error(damaged)
  const raw=checkedFile(path.join(dir,key+'.json'),hash)
  const page=JSON.parse(raw)
  if (page.epoch!==session.epoch || page.orcaSessionId!==sid || !Array.isArray(page.entries)) throw Error(damaged)
  const {entries,cursor:next}=page
  if (!entries.length || entries.length>100 ||
      entries.some((entry,i)=>!Number.isSafeInteger(entry?.ordinal) || entry.ordinal<0 ||
        (i && entry.ordinal<=entries[i-1].ordinal)) ||
      (cursor && entries.at(-1).ordinal>=cursor.before) ||
      (next!==null && (next?.epoch!==session.epoch || next.before!==entries[0].ordinal ||
        next.before<1 || !Object.hasOwn(session.pages,next.before)))) throw Error(damaged)
  copy?.(key+'.json',raw)
  const folder=path.join(dir,'attachments')
  privateDirectory(folder)
  for (const entry of page.entries) {
    const paths=new Map()
    for (const ref of entry.archiveAttachments || []) {
      if (!ref.file) continue
      if (!session.files.includes(ref.file) || !/^[a-f0-9]{64}(?:\.[a-zA-Z0-9]{1,12})?$/.test(ref.file)) throw Error(damaged)
      const target=path.join(folder,ref.file)
      if (!fs.lstatSync(target).isFile()) throw Error(damaged)
      paths.set(ref.original,target)
      ref.path=target
    }
    if (entry.images?.length) {
      entry.images=entry.images.filter(image=>paths.has(image.path)).map(image=>({...image,path:paths.get(image.path)}))
      if (!entry.images.length) entry.imageUnavailable=true
    }
    if (paths.size && entry.role==='user' && entry.text)
      entry.text=entry.text.replace(/^(- \[(?:附图|附件) \d+: [^\]\r\n]+\] )(\/[^\r\n]+)$/gm,
        (_,label,file)=>label+(paths.get(file) || file))
  }
  return {...page,source,archiveBusy:session.busy,archived:true,readOnly:true,state:session.busy?'blocked':'done',pendingQuestion:null}
}

// Pin the manifest once. Verify the entire chain before publishing a transcript,
// including missing references, extra pages and attachments outside the text budget.
function walkSession(archive,{copy,visit}={}) {
  const {session,dir}=archive
  const files=new Set()
  let cursor,count=0,missing=0,pages=0
  do {
    const page=readPage(archive,cursor,copy)
    pages++
    count+=page.entries.length
    for (const entry of page.entries) for (const ref of entry.archiveAttachments || []) {
      if (typeof ref.original!=='string' || !ref.original) throw Error(damaged)
      if (ref.file) files.add(ref.file)
      else missing++
    }
    visit?.(page)
    cursor=page.cursor
  } while (cursor)
  if (count!==session.count || pages!==Object.keys(session.pages).length ||
      missing!==session.missing || files.size!==session.files.length) throw Error(damaged)
  for (const file of files) {
    const bytes=checkedFile(path.join(dir,'attachments',file),file.slice(0,64))
    copy?.(path.join('attachments',file),bytes)
  }
}

// Explicit offline operations have no live journal, CLI or network fallback.
export function inspectArchive(root,{sid,copy,transcript=false}={}) {
  const index=archiveIndex(root)
  if (sid!==undefined && (!validId(sid) || !index.sessions[sid])) throw Error('未找到指定归档会话')
  const sessions=[]
  for (const id of sid===undefined ? Object.keys(index.sessions) : [sid]) {
    const archive=lookup(id,root,index.host,undefined,index)
    const {title,model,count,busy,missing,files}=archive.session
    const pages=[]
    walkSession(archive,{copy:copy && ((file,data)=>copy(id,file,data)),
      visit:transcript ? page=>pages.push(page.entries) : undefined})
    sessions.push({...archive.source,title,model,count,busy,missing,attachments:files.length,
      ...(transcript && {entries:pages.reverse().flat()})})
  }
  return {index,sessions}
}

// Verify provenance across every page, including the final consistency read.
// No archive page can serve as a delivery receipt.
export async function buildLegacyHistory(node,host,read) {
  let source
  const history=await buildHandoff(node,null,'',async (_,id,cursor)=>{
    const page=await read(id,cursor)
    if (!page?.archived) {
      if (source) throw Error(damaged)
      source=false
      return page
    }
    if (page.archiveBusy || page.source?.provider!=='orca' || page.source.host!==host ||
        page.source.orcaSessionId!==id || page.source.epoch!==page.epoch ||
        (source!==undefined && JSON.stringify(page.source)!==JSON.stringify(source))) throw Error(damaged)
    source=page.source
    const entries=[]
    for (const entry of page.entries) {
      entries.push(entry)
      if (!entry.archiveAttachments?.length || entry.kind!=='message' || entry.imageOperation==='view') continue
      const refs=entry.archiveAttachments.map(ref=>ref.path || '未备份的附件 '+path.basename(ref.original))
      // Leave launch envelopes intact for the normal handoff decoder.
      const text='归档附件（仅供参考） '+JSON.stringify(refs)
      if (entry.role==='user' && !unpackPrompt(entry.text || '').trim()) entries.pop()
      entries.push({ordinal:entry.ordinal,kind:'message',role:entry.role,text})
    }
    return {...page,entries}
  })
  return source ? 'Orca 历史来源 '+JSON.stringify(source)+'\n'+history : history
}

export async function buildArchivedHandoff(node,root=archiveRoot(),host='local') {
  const archive=lookup(node.orcaSessionId,root,host)
  if (!archive) throw Error('未找到本设备的原会话归档')
  if (archive.session.busy) throw Error('归档时会话仍在运行或等待答复，请待原会话结束后重新备份')
  walkSession(archive)
  const launchedModel=node.launchedModel || archive.session.model
  return buildLegacyHistory({...node,launchedModel},host,(_,cursor)=>readPage(archive,cursor))
}

// Compose a fresh launch only. Never reuse an Orca identity, receipt or pending turn.
export async function archivedLaunchPrompt(sid,instruction,root=archiveRoot(),host='local') {
  if (typeof instruction!=='string' || !instruction.trim() || instruction.includes('\0'))
    throw Error('请提供新的接力指令')
  const history=await buildArchivedHandoff({orcaSessionId:sid},root,host)
  return workerPrompt({title:'归档接力',prompt:instruction.trim(),inputs:[]},true,history)
}
