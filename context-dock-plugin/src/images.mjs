import fs from 'node:fs'
import { maxChatImages, maxChatFiles, referenceMetadata, validateReference } from './attachments-local.mjs'
import os from 'node:os'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {querySqliteJson} from './history.mjs'

const MB = 1024 * 1024
const extensions = {'image/jpeg':'jpg','image/png':'png','image/webp':'webp','image/gif':'gif'}
const root = () => process.env.ORCA_USER_DATA_PATH || path.join(os.homedir(),'Library/Application Support/orca')
const nativeDir = () => path.join(root(),'agent-session-attachments')
const fallbackDir = vault => path.join(vault || os.tmpdir(),'attachments')

function detect(bytes) {
  const head=bytes.toString('latin1',0,12)
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png'
  if (head.startsWith('\xff\xd8\xff')) return 'image/jpeg'
  if (/^GIF8[79]a/.test(head)) return 'image/gif'
  if (head.startsWith('RIFF') && head.slice(8)==='WEBP') return 'image/webp'
  throw Error('无法识别图片格式')
}

export function validateIncomingImages(images=[]) {
  if (!Array.isArray(images) || images.length>maxChatImages) throw Error('每条消息最多添加 '+maxChatImages+' 张图片')
  let total=0
  return images.map(item=>{
    const url=typeof item==='string'?item:item?.dataUrl
    const header=typeof url==='string' && /^data:(image\/(?:png|jpeg|webp|gif));base64,/.exec(url)
    if (!header || [item.mimeType,item.type].some(t=>t && t!==header[1])) throw Error('仅支持 PNG、JPEG、WebP 和 GIF 图片，请核对类型')
    const mimeType=header[1], encoded=url.slice(header[0].length)
    if (encoded.length>4*Math.ceil(5*MB/3)) throw Error('单张图片不能超过 5MB')
    const bytes=Buffer.from(encoded,'base64')
    if (bytes.length>5*MB) throw Error('单张图片不能超过 5MB')
    if ((total+=bytes.length)>8*MB) throw Error('图片总大小不能超过 8MB')
    if (bytes.toString('base64')!==encoded || detect(bytes)!==mimeType) throw Error('图片数据与类型不符')
    const ext=extensions[mimeType]
    const name=path.basename(String(item.name || '').replaceAll('\\','/')).replace(/[\x00-\x1f\[\]\x7f]/g,'').slice(0,120)
    return {bytes,mimeType,ext,name:name || 'image.'+ext}
  })
}

export function saveIncomingImages(images,{attachmentDir,vaultDir}={}) {
  const checked=validateIncomingImages(images)
  if (!checked.length) return []
  const isolated=process.env.MINDFLOW_NATIVE_ONLY==='1' || process.env.ORCA_PLUGIN_CHECK || process.env.CONTEXT_DOCK_DISABLE_ORCA_DB==='1'
  const dir=path.resolve(attachmentDir || (!isolated && fs.existsSync(root()) ? nativeDir() : fallbackDir(vaultDir)))
  fs.mkdirSync(dir,{recursive:true,mode:0o700})
  if (fs.lstatSync(dir).isSymbolicLink()) throw Error('附件目录不可用')
  return checked.map(({bytes,ext,name,mimeType})=>{
    const file=path.join(dir,'mindflow-paste-'+Date.now()+'-'+randomUUID().slice(0,8)+'.'+ext)
    const tmp=file+'.'+randomUUID()
    try {
      fs.writeFileSync(tmp,bytes,{flag:'wx',mode:0o600})
      fs.renameSync(tmp,file)
    } finally { fs.rmSync(tmp,{force:true}) }
    return {name,mimeType,path:file}
  })
}

export function formatPromptWithImages(text,saved=[]) {
  if (!saved.length) return text
  return [text.trim() || '请查看附图。','\n【附图】',...saved.map((x,i)=>'- [附图 '+(i+1)+': '+x.name+'] '+x.path)].join('\n')
}

export function validateIncomingFiles(files=[]) {
  if (files === undefined || files === null) return []
  if (!Array.isArray(files) || files.length > maxChatFiles) throw Error('每条消息最多添加 '+maxChatFiles+' 个附件文件')
  let total = 0
  const uploadLimit='未定位到本机路径，跨设备上传单文件上限 15 MB；本机大文件请直接粘贴路径或从 Finder 拖入'
  return files.map(item => {
    if (item?.localPath!==undefined) {
      const localPath=validateReference(item.localPath)
      if (item.dataUrl) throw Error('路径引用不能同时上传内容')
      return {localPath,name:path.basename(localPath),mimeType:'application/octet-stream',size:Number(item.size)||0}
    }
    const url = typeof item === 'string' ? item : item?.dataUrl
    const header = typeof url === 'string' && /^data:([^;,]*);base64,/.exec(url)
    if (!header) throw Error('文件数据格式无效，请重新粘贴或选择文件')
    const mimeType = header[1] || item?.mimeType || 'application/octet-stream'
    const encoded = url.slice(header[0].length)
    if (encoded.length > 4 * Math.ceil(15 * MB / 3)) throw Error(uploadLimit)
    const bytes = Buffer.from(encoded, 'base64')
    if (!bytes.length && encoded.length > 0) throw Error('文件编码无效')
    if (bytes.length > 15 * MB) throw Error(uploadLimit)
    if ((total += bytes.length) > 24 * MB) throw Error('附件总大小不能超过 24MB')
    const rawName = path.basename(String(item?.name || 'attachment.bin').replaceAll('\\', '/'))
      .replace(/[\x00-\x1f\[\]\x7f]/g, '')
      .trim()
      .slice(0, 120)
    const safeDiskName = rawName.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_').slice(0, 80) || 'file.bin'
    return { bytes, mimeType, name: rawName || 'file.bin', safeDiskName, size: bytes.length }
  })
}

export function saveIncomingFiles(files, { attachmentDir, vaultDir } = {}) {
  const checked = validateIncomingFiles(files)
  if (!checked.length) return []
  const references=checked.map(item=>{
    if (!item.localPath) return null
    const {filePath,name,size}=referenceMetadata(item.localPath)
    return {name,size,mimeType:item.mimeType,path:filePath}
  })
  if (references.every(Boolean)) return references
  const isolated = process.env.MINDFLOW_NATIVE_ONLY==='1' || process.env.ORCA_PLUGIN_CHECK || process.env.CONTEXT_DOCK_DISABLE_ORCA_DB === '1'
  const dir = path.resolve(attachmentDir || (!isolated && fs.existsSync(root()) ? nativeDir() : fallbackDir(vaultDir)))
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (fs.lstatSync(dir).isSymbolicLink()) throw Error('附件目录不可用')
  return checked.map(({ bytes, name, safeDiskName, mimeType, size },index) => {
    if (references[index]) return references[index]
    const file = path.join(dir, 'mindflow-file-' + Date.now() + '-' + randomUUID().slice(0, 8) + '-' + safeDiskName)
    const tmp = file + '.' + randomUUID()
    try {
      fs.writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600 })
      fs.renameSync(tmp, file)
    } finally { fs.rmSync(tmp, { force: true }) }
    return { name, mimeType, size, path: file }
  })
}

export function formatPromptWithAttachments(text, savedImages = [], savedFiles = []) {
  const defaultText = savedImages.length && !savedFiles.length ? '请查看附图。' : '请查看并处理所附文件。'
  let out = savedImages.length
    ? formatPromptWithImages(text, savedImages)
    : (text.trim() || (savedFiles.length ? defaultText : ''))
  if (savedFiles.length) {
    out = [out, '\n【附件文件】', ...savedFiles.map((x, i) => `- [附件 ${i + 1}: ${x.name}] ${x.path}`)].filter(Boolean).join('\n')
  }
  return out
}

async function referenced(db,sid,file) {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(sid) || !db || !fs.existsSync(db)) return false
  const query=`SELECT 1 FROM journal_items j JOIN journal_chat_state s USING(session_id,epoch),
    json_each(j.payload_json,'$.body.blocks') b
    WHERE j.session_id='${sid}' AND j.kind='message' AND j.message_role IN ('user','assistant') AND j.root=1 AND j.hidden=0 AND j.subagent_row=0 AND j.signed_out=0
    AND NOT EXISTS (SELECT 1 FROM journal_removed_turns r WHERE r.session_id=j.session_id AND r.epoch=j.epoch AND r.turn_id=j.turn_id)
    AND NOT EXISTS (SELECT 1 FROM journal_item_tombstones t WHERE t.session_id=j.session_id AND t.epoch=j.epoch AND t.item_id=j.item_id)
    AND json_extract(b.value,'$.type')='image-ref'
    AND json_extract(b.value,'$.path')=CAST(X'${Buffer.from(file).toString('hex')}' AS TEXT) LIMIT 1`
  return (await querySqliteJson(db,query)).length === 1
}

function imageResult(file,bytes) {
  const mimeType=detect(bytes)
  return {mimeType,name:path.basename(file),dataUrl:'data:'+mimeType+';base64,'+bytes.toString('base64')}
}

export async function readChatImageDataUrl(filePath,{vaultDir,allowedDirs,dbPath,orcaSessionId,archiveHost}={}) {
  try {
    if (typeof filePath!=='string' || !path.isAbsolute(filePath) || filePath.length>4096) throw Error()
    const file=fs.realpathSync(filePath)
    // Never fall through to an allowed PC directory through a store alias.
    if ([filePath,file].some(p=>p.toLowerCase().split(path.sep).includes('.mindflow-mobile-images'))) {
      const {uploadedImageBytes}=await import('./direct-migration-images.mjs')
      const bytes=uploadedImageBytes(filePath,orcaSessionId)
      return {dataUrl:imageResult(file,bytes).dataUrl}
    }
    // Reserve both the requested and resolved store paths. A link must not
    // turn a rejected migration lookup into an ordinary vault/Orca preview.
    if ([filePath,file].some(p=>p.split(path.sep).includes('.mindflow-direct-v1'))) {
      const {migratedImageBytes}=await import('./direct-migration-images.mjs')
      const bytes=migratedImageBytes(filePath,orcaSessionId,archiveHost)
      return imageResult(file,bytes)
    }
    // Reserve both spellings so a vault alias cannot bypass the session
    // check. Legacy non-paste previews retain their existing directory rules.
    if (orcaSessionId && [filePath,file].some(p=>/^mindflow-paste-/i.test(path.basename(p)))) {
      const {isDirectSid}=await import('./direct-store.mjs')
      if (isDirectSid(orcaSessionId)) {
        const {desktopImageBytes}=await import('./direct-migration-images.mjs')
        const bytes=desktopImageBytes(filePath,orcaSessionId,vaultDir || os.tmpdir())
        const result=imageResult(filePath,bytes)
        if (path.extname(filePath)!=='.'+extensions[result.mimeType]) throw Error()
        return result
      }
    }
    const isolated=process.env.MINDFLOW_NATIVE_ONLY==='1' || process.env.ORCA_PLUGIN_CHECK || process.env.CONTEXT_DOCK_DISABLE_ORCA_DB==='1'
    // Direct workers explicitly disable Orca lookups. Apply that boundary
    // to native attachment directories as well as journal references.
    const dirs=allowedDirs || [fallbackDir(vaultDir),...(isolated || dbPath===''?[]:[nativeDir()])]
    const archiveOnly=process.env.MINDFLOW_NATIVE_ONLY==='1'
    if (archiveHost && !allowedDirs && dbPath===undefined && !process.env.ORCA_PLUGIN_CHECK &&
        (archiveOnly || !fs.existsSync(path.join(root(),'agent-session-domain.db')))) {
      const {archivedImageBytes}=await import('./direct-orca-archive.mjs')
      const bytes=archivedImageBytes(file,orcaSessionId,archiveHost,archiveOnly?undefined:root())
      if (bytes) {
        if (fs.lstatSync(filePath).isSymbolicLink()) throw Error()
        return imageResult(file,bytes)
      }
    }
    const allowed=dirs.some(dir=>{
      if (!fs.existsSync(dir) || fs.lstatSync(dir).isSymbolicLink()) return false
      const rel=path.relative(fs.realpathSync(dir),file)
      return rel && !rel.startsWith('..') && !path.isAbsolute(rel)
    })
    if (!allowed) {
      const db=dbPath ?? (isolated ? '' : path.join(root(),'agent-session-domain.db'))
      if (fs.lstatSync(filePath).isSymbolicLink() || !await referenced(db,orcaSessionId,filePath)) throw Error()
      if (fs.realpathSync(filePath)!==file) throw Error()
    }
    const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
    try {
      const stat=fs.fstatSync(fd)
      if (!stat.isFile() || stat.size>8*MB || (dbPath==='' && stat.nlink!==1)) throw Error()
      const bytes=Buffer.alloc(stat.size)
      if (fs.readSync(fd,bytes)!==stat.size) throw Error()
      return imageResult(file,bytes)
    } finally {fs.closeSync(fd)}
  } catch {throw Error('图片不可用或无权读取')}
}

export function saveCanvasFile(file,options) {
  if (file?.localPath!==undefined) throw Error('请通过文件路径建立引用')
  const [saved] = saveIncomingFiles([file],options)
  const text = saved.size<=65536 && (/^text\//i.test(saved.mimeType) || /\.(md|txt|json|csv|html|js|ts|py)$/i.test(saved.name))
  return {filePath:saved.path,title:saved.name,size:saved.size,content:text?fs.readFileSync(saved.path,'utf8').slice(0,12000):''}
}

export async function inspectCanvasDoc(url,api) {
  const {title,docToken} = await api.inspectFeishuUrl(url)
  const {markdown} = await api.fetchFeishuDocContent(docToken,title)
  return {title,docToken,content:markdown.slice(0,16000)}
}

export async function canvasAction(name,input,{snapshot,mutate,job}) {
  const page = snapshot.pages.find(p=>p.id===input.pageId)
  if (!page) throw Error('工作区不存在')
  const {pageId,nodeId,connectToTaskId,offset} = input
  if (name==='mindflow.inspectFeishuResource') {
    const doc = page.nodes.find(n=>n.id===nodeId && n.kind==='resource' && n.resourceType==='feishu')
    if (!doc || (input.url && input.url.split(/[?#]/)[0].replace(/\/$/,'')!==doc.url)) return {nodeId}
    try {
      const info = await job('inspectFeishuResource',{url:doc.url},doc.host)
      return {nodeId,snapshot:await mutate('updateResourceNode',{pageId,nodeId,expectedUrl:doc.url,...info})}
    } catch { return {nodeId} }
  }
  const task = page.nodes.find(n=>n.id===connectToTaskId && n.kind!=='resource')
  if (connectToTaskId && !task) throw Error('未找到目标任务')
  const host = input.host || task?.sessionHost || task?.host || page.projectHost || 'local'
  let saved = {host,filePath:String(input.filePath || '').trim().replace(/^(['"])(.*)\1$/, '$2').trim()}
  if (saved.filePath) {
    validateReference(saved.filePath.replace(/^~\//,'/'))
    saved.size=Number(input.size)||0
    if (input.title) saved.title=input.title
    if (snapshot.hubMode==='local' && ['auto','local'].includes(host)) {
      const target=saved.filePath.replace(/^~\//,os.homedir()+'/')
      if (fs.existsSync(target)) saved.size=referenceMetadata(target).size
    }
  } else {
    validateIncomingFiles([input.file])
    saved = {...await job('saveCanvasFile',{file:input.file},host)}
  }
  const next = await mutate('addResourceNode',{pageId,resourceType:'file',connectToTaskId,offset,...saved})
  const node = next.pages.find(p=>p.id===pageId).nodes.find(n=>n.kind==='resource' && n.filePath===saved.filePath && n.host===saved.host)
  return {nodeId:node?.id,snapshot:next}
}
