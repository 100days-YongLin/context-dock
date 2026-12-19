import {open,realpath,lstat} from 'node:fs/promises'
import {constants} from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {isDirectSid,transaction} from './direct-store.mjs'

export const limit=16*1024*1024
export const supported=/\.(?:pdf|docx?|xlsx?|pptx?|csv|tsv|md|txt|png|jpe?g|webp|gif|heic|mp[34]|mov|m4a|wav|zip|html?)$/i
export const unsafe=/(?:^|\/)(?:\.|node_modules\/|(?:brief|result)\.md$)|[\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/i
export const fingerprint=s=>[s.dev,s.ino,s.size,s.ctimeMs,s.mtimeMs].join(':')

// Resolve only the trusted root (e.g. /var on macOS). Reject redirects below it.
async function inspect(root,relative) {
  if (!relative || path.isAbsolute(relative) || unsafe.test(relative)) throw Error()
  const canonical=await realpath(root)
  if (canonical!==root && !(process.platform==='darwin' && /^\/(var|tmp)\//.test(root) && canonical==='/private'+root)) throw Error()
  const file=path.join(canonical,relative)
  if (await realpath(file)!==file) throw Error()
  const stat=await lstat(file)
  if (!stat.isFile() || stat.nlink!==1) throw Error()
  return {file,stat}
}

async function bytes({file,stat},max) {
  if (stat.size>max) throw Error()
  const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    const same=async()=>fingerprint(await handle.stat())===fingerprint(stat)
    if (!await same() || await realpath(file)!==file) throw Error()
    const buffer=Buffer.alloc(stat.size)
    let offset=0
    while (offset<buffer.length) {
      const {bytesRead}=await handle.read(buffer,offset,buffer.length-offset,offset)
      if (!bytesRead) throw Error()
      offset+=bytesRead
    }
    if (!await same() || await realpath(file)!==file || fingerprint(await lstat(file))!==fingerprint(stat)) throw Error()
    return buffer
  } finally { await handle.close() }
}

export async function deliveryItem({vault,sid,root,out,inputs=[],runs=new Map()}) {
  const owner='structured-agent-session-'+sid
  const prefix='out::session/'+owner+'::'
  const p=out.filePath
  if (!out.id?.startsWith(prefix) || !out.id.endsWith('::'+p) || !path.isAbsolute(p) ||
      path.resolve(p)!==p || !path.isAbsolute(vault)) throw Error()
  const run=out.id.slice(prefix.length,-p.length-2)
  if (!run || run.startsWith('.') || run.includes('/') || unsafe.test(run)) throw Error()
  const folder=path.join('sessions',owner,'outputs',run)
  if (!runs.has(run)) {
    const meta=await inspect(vault,path.join(folder,'run.json'))
    const data=JSON.parse(await bytes(meta,256*1024))
    if (data.nodeId!=='session/'+owner || data.id!==run || data.status!=='completed') throw Error()
    runs.set(run,new Set(data.files.map(f=>f?.path)))
  }
  if (!runs.get(run).has(p) || inputs.some(i=>[i.filePath,i.path].includes(p))) throw Error()
  const archive=path.join(vault,folder)
  const inArchive=p.startsWith(archive+'/')
  if (!inArchive && (!path.isAbsolute(root) || path.resolve(root)==='/' || path.resolve(root)===os.homedir() ||
      p.startsWith(vault+'/'))) throw Error()
  if (!inArchive && !(await lstat(root)).isDirectory()) throw Error()
  const item=inArchive?await inspect(vault,path.relative(vault,p)):await inspect(root,path.relative(root,p))
  if (!inArchive && item.file.startsWith(await realpath(vault)+'/')) throw Error()
  if (item.stat.size>limit) throw Error()
  return item
}

export async function deliveryBytes(item,token) {
  const buffer=await bytes(item,limit)
  if (token && buffer.includes(token)) throw Error()
  return buffer
}

const unavailable='仅可下载当前会话明确交付的文件（最大 16 MB），请核对目录和设备版本'
const session=sid=>typeof sid==='string' && /^[\w-]{1,128}$/.test(sid)
const deliverable=p=>supported.test(p) ||
  /\.(?:odt|rtf|pages|markdown|epub|tex|bib|ods|numbers|odp|key|svg|bmp|tiff?|avif|psd|ico|flac|aac|ogg|m4v|webm|avi|mkv|tar|gz|tgz|bz2|xz|rar|7z|py|ipynb|[cm]?js|tsx?|jsx|vue|svelte|s?css|java|kt|swift|go|rs|c|h|cpp|hpp|cs|rb|php|sql|sh|r|m|json|ya?ml|xml)$/i.test(p)

// The client selects an output. Its path, id, session, root and host must all
// come from the bound graph. Recheck the binding after the worker responds.
function grant(input,route) {
  const {page,node,host}=route || {}
  const sid=node?.orcaSessionId
  if (!session(sid) || (input.host && input.host!==host) || input.expectedSessionId!==sid || node.planId || !host || host==='auto' ||
      page.id!==input.pageId || node.id!==input.nodeId) throw Error('任务或会话已切换，请重新打开交付中心')
  const root=node.workDir || page.workDir || ''
  if (input.workDir && input.workDir!==root) throw Error(unavailable)
  const raw=input.filePath
  if (typeof raw!=='string' || !raw || raw.length>4096 || /[:%?#~<>]|\/\/|(?:^|\/)\.\.(?:\/|$)/.test(raw) ||
      !path.isAbsolute(raw) && !path.isAbsolute(root)) throw Error(unavailable)
  const p=path.resolve(root,raw)
  if (!deliverable(p) || /^(?:credentials?|secrets?|passwords?|bot-secrets|remote-hub|mindflow|hub-state|package-lock)\./i.test(path.basename(p)) ||
      unsafe.test(path.basename(p)) || node.inputs?.some(i=>[i.filePath,i.path].some(value=>
        typeof value==='string' && value && path.resolve(root,value)===p))) throw Error(unavailable)
  const prefix='out::session/structured-agent-session-'+sid+'::'
  const out=node.outputs?.find(o=>o?.filePath===p && typeof o.id==='string' &&
    o.id.startsWith(prefix) && o.id.endsWith('::'+p))
  if (!out && (node.sessionBlocked || node.hasPendingQuestion || !path.isAbsolute(root) ||
      !p.startsWith(path.resolve(root)+'/') || unsafe.test(path.relative(root,p)))) throw Error(unavailable)
  const cursor=input.cursor
  if (cursor && (typeof cursor.epoch!=='string' || cursor.epoch.length>256 || !Number.isSafeInteger(cursor.before))) throw Error(unavailable)
  return {host,orcaSessionId:sid,workDir:root,out:{id:out?.id || '',filePath:p},
    cursor:cursor && {epoch:cursor.epoch,before:cursor.before}}
}

export async function serveDelivery(input,lookup,dispatch) {
  const payload=grant(input,lookup())
  let response
  try { response=await dispatch(payload) }
  catch (error) {
    if (/Unknown (worker )?job type/i.test(error.message)) throw Error('请更新执行设备的 Worker 后再下载')
    throw error
  }
  if (JSON.stringify(grant(input,lookup()))!==JSON.stringify(payload)) throw Error('交付已变化，请刷新')
  const {name,size,base64}=response || {}
  if (response?.truncated || response?.directory || name!==path.basename(payload.out.filePath) || !Number.isSafeInteger(size) || size<0 || size>limit ||
      typeof base64!=='string' || base64.length!==4*Math.ceil(size/3) ||
      Buffer.byteLength(base64,'base64')!==size || Buffer.from(base64,'base64').toString('base64')!==base64)
    throw Error('文件回执不完整，请更新执行设备后重试')
  return {name,size,base64,workerId:payload.host,orcaSessionId:payload.orcaSessionId}
}

// Only a completed final assistant message, never paths quoted in a prompt,
// a tool log, Markdown examples or an earlier page supplied by the client.
const cue=/交付|成品|最终|下载|已完成|已生成|已导出|已保存|\b(?:deliverables?|download|generated|exported|final)\b/i
const noise=/参考|来源|引用|原稿|输入|上游|示例|历史|旧版|草稿|日志|缓存|调试|失败|尚未|请勿|不是交付|\b(?:source|input|example|draft|reference|failed)\b/i
const links=/\[([^\]\n]{0,160})\]\(<?([^<>\s()]{1,2048})>?\)/g
function confirm(chat,sid,root,p,cursor) {
  if (chat.orcaSessionId!==sid || chat.state!=='done' || chat.pendingQuestion || chat.sessionOccupied) throw Error()
  const user=chat.entries.findLast(e=>e.role==='user')
  const reply=chat.entries.findLast(e=>e.kind!=='tool' || e.state==='running')
  if (!user || chat.entries.indexOf(user)>=chat.entries.indexOf(reply) || reply?.role!=='assistant' || (reply.kind && reply.kind!=='message') || reply.imageOperation ||
      !Number.isSafeInteger(reply.ordinal) || !chat.epoch ||
      (cursor && (chat.epoch!==cursor.epoch || reply.ordinal+1!==cursor.before)) || String(user.text || '').includes(p)) throw Error()
  const same=raw=>typeof raw==='string' && !/[:%?#~<>]|\/\//.test(raw) &&
    !unsafe.test(raw.replace(/^\.\//,'')) && path.resolve(root,raw)===p
  const attached=entry=>[...(entry.files || []),...(entry.images || [])].some(f=>same(f?.filePath || f?.path))
  if (attached(user) || String(user.text || '').includes(path.relative(root,p))) throw Error()
  let found=attached(reply),fence=false
  for (const line of String(reply.text || '').slice(0,32000).split('\n')) {
    if (/^\s*(?:```|~~~)/.test(line)) { fence=!fence; continue }
    if (fence || /^(?:\s*>| {4}|\t)/.test(line) || line.includes('`') || noise.test(line)) continue
    for (const [full,label,raw] of line.matchAll(links)) {
      if ((!cue.test(line.replace(links,'')+' '+label) && (line.trim()!==full || !supported.test(p))) || /%(?:2f|5c)/i.test(raw)) continue
      if (same(decodeURIComponent(raw.replace(/^file:\/\/\/(?!\/)/i,'/')))) found=true
    }
  }
  if (!found) throw Error()
  return JSON.stringify([chat.epoch,reply.ordinal,reply.text])
}

// The worker independently checks its session directory and always reads the
// newest transcript. A cursor is a freshness assertion, never a choice of page.
export async function downloadDelivery(payload,vaultDir,workerId,token,history) {
  const {host,orcaSessionId:sid,workDir:root,out}=payload
  try {
    if (!session(sid) || !vaultDir || !path.isAbsolute(vaultDir) || host!==(workerId || 'local') ||
        !deliverable(out.filePath) || unsafe.test(path.basename(out.filePath))) throw Error()
    const vault=path.resolve(vaultDir)
    const owner='structured-agent-session-'+sid
    const p=out.filePath
    if (!p.startsWith(vault+'/')) {
      if (isDirectSid(sid)) {
        if (transaction(sid,d=>d.cwd)!==root) throw Error()
      } else if (workerId) {
        const meta=await inspect(vault,path.join('sessions',owner,'node.json'))
        const local=JSON.parse(await bytes(meta,256*1024))
        if (local.workDir!==root || (local.id && local.id!=='session/'+owner)) throw Error()
      }
    }
    let item,turn
    if (out.id) item=await deliveryItem({vault,sid,root,out})
    else {
      if (!path.isAbsolute(root) || path.resolve(root)==='/' || path.resolve(root)===os.homedir() ||
          p.startsWith(vault+'/') || !p.startsWith(root+'/') || !(await lstat(root)).isDirectory()) throw Error()
      turn=confirm(await history(sid),sid,root,p,payload.cursor)
      item=await inspect(root,path.relative(root,p))
      if (item.file.startsWith(await realpath(vault)+'/')) throw Error()
    }
    const buffer=await deliveryBytes(item,token)
    if (out.id && fingerprint((await deliveryItem({vault,sid,root,out})).stat)!==fingerprint(item.stat)) throw Error()
    if (turn && turn!==confirm(await history(sid),sid,root,p,payload.cursor)) throw Error()
    return {name:path.basename(p),size:buffer.length,base64:buffer.toString('base64')}
  } catch { throw Error(unavailable) }
}
