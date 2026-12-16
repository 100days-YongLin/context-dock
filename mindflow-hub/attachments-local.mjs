import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const MB = 1024 * 1024
export const maxChatImages=10, maxChatFiles=8

function detectImageMime(bytes) {
  if (!bytes || bytes.length < 8) return ''
  const head = bytes.toString('latin1', 0, 12)
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png'
  if (head.startsWith('\xff\xd8\xff')) return 'image/jpeg'
  if (/^GIF8[79]a/.test(head)) return 'image/gif'
  if (head.startsWith('RIFF') && head.slice(8) === 'WEBP') return 'image/webp'
  return ''
}

function expandHomeDir(p) {
  const s = String(p || '').trim()
  if (!s) return ''
  if (s === '~') return os.homedir()
  if (s.startsWith('~/')) return path.join(os.homedir(), s.slice(2))
  return s
}

const privateFile = name => /^(?:\.mindflow-)?bot-secrets\.json$/i.test(name.normalize('NFC'))

// Syntax-only check on the Hub. Only the owning Mac may stat a referenced path.
export function validateReference(filePath) {
  if (typeof filePath!=='string' || !/^\/(?!\/).+/.test(filePath) ||
      /[\x00-\x1f\x7f\[\]\u2028\u2029]/.test(filePath) || filePath.split('/').includes('..'))
    throw Error('文件引用必须为有效的绝对路径，不能包含控制字符或方括号')
  if (privateFile(path.basename(filePath))) throw Error('机器人凭据不能作为附件')
  return filePath
}

export function referenceMetadata(filePath) {
  validateReference(filePath)
  const stat=fs.lstatSync(filePath)
  if (!stat.isFile() && !stat.isDirectory()) throw Error('请选择原文件或目录，不能引用符号链接')
  const real=fs.realpathSync(filePath)
  validateReference(real)
  // macOS exposes /tmp, /var and /etc as system aliases.
  const expected=process.platform==='darwin'?path.resolve(filePath).replace(/^\/(tmp|var|etc)(?=\/|$)/,'/private/$1'):path.resolve(filePath)
  if (real.normalize('NFC')!==expected.normalize('NFC')) throw Error('请直接引用真实路径，不能通过符号链接访问')
  return {filePath,name:path.basename(filePath),size:stat.size,isDirectory:stat.isDirectory(),mtimeMs:stat.mtimeMs}
}

async function pasteboardPaths(drag,run) {
  const jxa=`ObjC.import("AppKit");
    function paths(pb) {
      const urls = pb.readObjectsForClassesOptions($.NSArray.arrayWithObject($.NSURL.class), $());
      const paths = [];
      if (urls) for (let i=0; i<urls.count; i++) {
        const u = urls.objectAtIndex(i);
        if (u.isFileURL) paths.push(ObjC.unwrap(u.path));
      }
      return paths;
    }
    JSON.stringify([${drag?'paths($.NSPasteboard.pasteboardWithName($.NSPasteboardNameDrag)),':''}paths($.NSPasteboard.generalPasteboard)])`
  try {
    const {stdout}=await run('/usr/bin/osascript',['-l','JavaScript','-e',jxa],{timeout:3000})
    return JSON.parse(stdout).map(paths=>paths.filter(p=>typeof p==='string' && path.isAbsolute(p)))
  } catch { return [] }
}

export async function resolveDroppedFilesLocal({items=[],workDir=''}={},run=execFileAsync) {
  if (process.platform!=='darwin' || !Array.isArray(items) || !items.length) return {matches:[]}
  const pools=await pasteboardPaths(true,run)
  const roots=[expandHomeDir(workDir),...['Work','Desktop','Downloads'].map(d=>path.join(os.homedir(),d))].filter(Boolean)
  const matches=await Promise.all(items.slice(0,maxChatFiles).map(async(item,index)=>{
    const name=String(item?.name || '').normalize('NFC')
    if (!name || name.length>255 || /[\/\x00-\x1f]/.test(name) || privateFile(name)) return null
    const candidates=(paths,spotlight=false)=>{
      const found=[]
      for (const p of new Set(paths)) {
        if (!p || path.basename(p).normalize('NFC')!==name) continue
        try {
          const {size,isDirectory,mtimeMs}=referenceMetadata(p)
          if ((isDirectory && spotlight) || (!isDirectory && size!==Number(item.size))) continue
          if (spotlight && item.lastModified && Math.abs(mtimeMs-Number(item.lastModified))>2500) continue
          found.push({index,filePath:p,size,isDirectory})
        } catch { /* stale, private or linked path */ }
      }
      return found
    }
    for (const pool of pools) {
      const hits=candidates(pool)
      if (hits.length===1) return hits[0]
      if (hits.length>1) return null
    }
    try {
      const {stdout}=await run('/usr/bin/mdfind',['-0','kMDItemFSName == '+JSON.stringify(name)],{timeout:2000})
      const hits=candidates(stdout.split('\0'),true)
      for (const root of roots) {
        const preferred=hits.filter(h=>h.filePath.startsWith(path.resolve(root)+path.sep))
        if (preferred.length) return preferred.length===1?preferred[0]:null
      }
      return hits.length===1?hits[0]:null
    } catch { return null }
  }))
  return {matches}
}

export function chatPathAttachment(filePath) {
  const {name,size,isDirectory}=referenceMetadata(filePath)
  if (!isDirectory && size<=5*MB && /\.(?:png|jpe?g|webp|gif)$/i.test(name)) {
    const bytes=fs.readFileSync(filePath,{flag:fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW})
    const mimeType=detectImageMime(bytes)
    if (mimeType) return {name,size,mimeType,isImage:true,dataUrl:'data:'+mimeType+';base64,'+bytes.toString('base64')}
  }
  return {name,size,mimeType:'application/octet-stream',isImage:false,localPath:filePath}
}

// Finder supplies one mixed selection. Classify before applying each limit.
export function chatPathAttachments(paths,{ignoreMissing=false}={}) {
  if (paths.length>maxChatImages+maxChatFiles) throw Error('每条消息最多添加 '+maxChatImages+' 张图片和 '+maxChatFiles+' 个文件')
  const files=[]
  let bytes=0,images=0
  for (const p of paths) {
    try {
      const item=chatPathAttachment(p)
      if (item.isImage) {
        if (++images>maxChatImages) throw Error('每条消息最多添加 '+maxChatImages+' 张图片')
        if ((bytes+=item.size)>8*MB) throw Error('图片总大小不能超过 8MB')
      } else if (files.length-images>=maxChatFiles) throw Error('每条消息最多添加 '+maxChatFiles+' 个附件文件')
      files.push(item)
    } catch (e) { if (!ignoreMissing || e.code!=='ENOENT') throw e }
  }
  return files
}

export async function readClipboardFilesLocal({hintText='',pathsOnly=false}={},run=execFileAsync) {
  if (process.platform!=='darwin') return {files:[]}
  const [paths=[]]=await pasteboardPaths(false,run)
  const hints=String(hintText).split(/\r?\n/).map(s=>s.trim()).filter(Boolean)
  if (!hints.every(line=>paths.some(p=>line===path.basename(p) || line===p || line===encodeURI('file://'+p)))) return {files:[]}
  if (!pathsOnly) return {files:chatPathAttachments(paths,{ignoreMissing:true})}
  const files=[]
  for (const p of paths.slice(0,maxChatFiles)) {
    try { files.push(referenceMetadata(p)) }
    catch (e) { if (e.code!=='ENOENT') throw e }
  }
  return {files}
}

const IGNORED_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.cache', '__pycache__', '.venv', 'venv'])

export async function listWorkspaceFilesLocal({ workDir = '', limit = 250 } = {}) {
  const dir = expandHomeDir(workDir)
  if (!dir || !fs.existsSync(dir)) return { files: [] }
  try {
    const { stdout } = await execFileAsync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
      cwd: dir,
      timeout: 3000,
      maxBuffer: 4 * 1024 * 1024
    })
    const list = String(stdout || '')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, limit)
    if (list.length > 0) return { files: list }
  } catch {
    // Fallback to shallow filesystem walk for non-git folders
  }

  const out = []
  function walk(curr, relPrefix, depth) {
    if (depth > 3 || out.length >= limit) return
    let entries = []
    try {
      entries = fs.readdirSync(curr, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      if (out.length >= limit) break
      if (ent.name.startsWith('.') && ent.name !== '.env.example') continue
      if (ent.isDirectory()) {
        if (!IGNORED_DIRS.has(ent.name)) {
          walk(path.join(curr, ent.name), relPrefix ? `${relPrefix}/${ent.name}` : ent.name, depth + 1)
        }
      } else if (ent.isFile()) {
        out.push(relPrefix ? `${relPrefix}/${ent.name}` : ent.name)
      }
    }
  }
  walk(dir, '', 0)
  return { files: out }
}

const previewLimit = 64 * 1024

export function resolveTaskPath(filePath,workDir='') {
  const target=expandHomeDir(filePath)
  if (!target || /[\0\r\n]/.test(target)) throw Error('文件路径无效')
  let abs=path.resolve(expandHomeDir(workDir),target)
  // A colon or #L suffix can also be part of a real POSIX filename.
  if (!fs.existsSync(abs)) abs=abs.replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)$/i,'')
  if (privateFile(path.basename(abs))) throw Error('机器人凭据不可打开或预览')
  if (!fs.existsSync(abs)) throw Error('路径不存在：'+abs)
  const real=fs.realpathSync(abs)
  if (privateFile(path.basename(real))) throw Error('机器人凭据不可打开或预览')
  return real
}

export function readTaskFile({filePath,workDir}) {
  const abs=resolveTaskPath(filePath,workDir)
  const stat=fs.statSync(abs)
  if (stat.isDirectory()) {
    const entries=[]
    let size=0,truncated=false
    const dir=fs.opendirSync(abs)
    try {
      for (let entry; (entry=dir.readSync());) {
        if (privateFile(entry.name)) continue
        const name=entry.name+(entry.isDirectory()?'/':'')
        size+=Buffer.byteLength(name)+1
        if (size>previewLimit) { truncated=true; break }
        entries.push(name)
      }
    } finally { dir.closeSync() }
    return {filePath:abs,directory:true,text:entries.sort().join('\n'),truncated}
  }
  if (!stat.isFile()) throw Error('仅支持普通文件与目录')
  const buf=Buffer.alloc(Math.min(stat.size,previewLimit))
  const fd=fs.openSync(abs,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  let bytes
  try { bytes=buf.subarray(0,fs.readSync(fd,buf,0,buf.length,0)) }
  finally { fs.closeSync(fd) }
  if (bytes.includes(0)) throw Error('暂不支持二进制文件预览')
  const truncated=stat.size>previewLimit
  return {filePath:abs,truncated,text:new TextDecoder().decode(bytes,{stream:truncated})}
}

// A remote request outside the workspace needs a matching link in the owning
// session. Never accept a caller-supplied message as proof of a reference.
export async function readWorkerTaskFile(payload,history) {
  const {filePath,workDir,orcaSessionId}=payload
  let base=expandHomeDir(workDir)
  if (base && !fs.existsSync(base)) {
    const relative=base.match(/^\/(?:Users|home)\/[^/]+\/(.+)$/)?.[1]
    if (relative && fs.existsSync(path.join(os.homedir(),relative))) base=path.join(os.homedir(),relative)
  }
  const raw=expandHomeDir(filePath)
  if (!path.isAbsolute(raw) && !path.isAbsolute(base)) throw Error('任务缺少工作目录')
  const abs=resolveTaskPath(filePath,base)
  const root=base && fs.existsSync(base) && fs.realpathSync(base)
  if (!root || root==='/' || !(abs===root || abs.startsWith(root+path.sep))) {
    if (!orcaSessionId) throw Error('无法核对会话链接')
    const chat=await history(orcaSessionId)
    const texts=[...chat.entries.map(e=>e.text || e.content),...(chat.pendingQuestion?.questions || []).map(q=>q.title)]
    const linked=texts.some(text=>Array.from(String(text || '').matchAll(/\]\(<?([^)>\s]+)/g),m=>m[1]).some(href=>{
      try {
        const decoded=decodeURIComponent(/^file:\/\/\//i.test(href)?href.slice(7).split(/[?#]/)[0]:href)
        return decoded===filePath
      } catch { return false }
    }))
    if (!linked) throw Error('仅可预览工作区或当前会话明确链接的文件')
  }
  return readTaskFile({filePath:abs})
}
