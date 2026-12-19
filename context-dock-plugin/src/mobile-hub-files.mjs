import {createHmac} from 'node:crypto'
import {posix as path} from 'node:path'
import {mobileFileLimit,supportedMobileFile,unsafeMobilePath} from './mobile-files.mjs'

const cue=/交付|成品|最终|下载|已完成|已生成|已导出|已保存|\b(?:deliverables?|download|generated|exported|final)\b/i
const noise=/参考|来源|引用|原稿|输入|上游|示例|历史|旧版|草稿|日志|缓存|调试|失败|尚未|请勿|不是交付|\b(?:source|input|example|draft|reference|failed)\b/i
const links=/\[([^\]\n]{0,160})\]\(<?([^<>\s()]{1,2048})>?\)/g

// A phone never supplies a path. Use a conservative subset of project deliveries:
// files attached to the final answer, or explicit Markdown deliveries inside the workspace.
function finalFiles(reply) {
  const paths=[]
  for (const f of [...(reply.files || []),...(reply.images || [])]) paths.push(f?.filePath || f?.path)
  let fence=false
  for (const line of String(reply.text || '').slice(0,32000).split('\n')) {
    if (/^\s*(?:```|~~~)/.test(line)) { fence=!fence; continue }
    if (fence || /^(?:\s*>| {4}|\t)/.test(line) || line.includes('`') || noise.test(line)) continue
    const context=line.replace(links,'')
    for (const [full,label,raw] of line.matchAll(links)) {
      if (!cue.test(context+' '+label) && line.trim()!==full) continue
      if (/%(?:2f|5c)/i.test(raw)) continue
      try { paths.push(decodeURIComponent(raw.replace(/^file:\/\/\/(?!\/)/i,'/'))) } catch {}
    }
  }
  return paths
}

export function hubDeliveries(page,node,chat,device) {
  const host=node.sessionHost,workDir=node.workDir || page.workDir,sid=node.orcaSessionId
  if (!sid || node.planId || node.sessionBlocked || node.hasPendingQuestion || node.liveState!=='done' ||
      chat?.state!=='done' || chat.pendingQuestion || chat.orcaSessionId!==sid ||
      typeof host!=='string' || !/^[\w.-]+$/.test(host) || ['auto','local','.','..'].includes(host) ||
      typeof workDir!=='string' || !/^\/(?!\/).+/.test(workDir) || unsafeMobilePath.test(workDir) ||
      /[:%?#~<>]|\/\//.test(workDir) || path.resolve(workDir)==='/' || !Array.isArray(chat.entries)) return []
  const user=chat.entries.findLast(e=>e?.role==='user')
  const reply=chat.entries.findLast(e=>e?.kind!=='tool' || e.state==='running')
  if (!user || reply?.role!=='assistant' || (reply.kind && reply.kind!=='message') ||
      !Number.isSafeInteger(reply.ordinal) || reply.ordinal<0 || !Number.isSafeInteger(reply.ordinal+1)) return []
  const inputs=new Set()
  for (const f of [...(node.inputs || []),...(user.files || []),...(user.images || [])]) {
    const raw=f?.filePath || f?.path
    if (typeof raw==='string') inputs.add(path.resolve(workDir,raw))
  }
  const result=new Map()
  const target={pageId:page.id,nodeId:node.id,expectedSessionId:sid,host,workDir}
  if (chat.epoch) target.cursor={epoch:chat.epoch,before:reply.ordinal+1}
  const key=createHmac('sha256',device.hash).update(JSON.stringify([target,reply.ordinal,reply.text,user.ordinal])).digest()
  for (const filePath of finalFiles(reply)) {
    if (typeof filePath!=='string' || filePath.length>2048 || !supportedMobileFile.test(filePath) ||
        /[:%?#~<>]|\/\//.test(filePath) || unsafeMobilePath.test(filePath.replace(/^\.\//,''))) continue
    const full=path.resolve(workDir,filePath),name=path.basename(full)
    if (!full.startsWith(path.resolve(workDir)+'/') || inputs.has(full) || result.has(full) ||
        String(user.text || '').includes(full) || String(user.text || '').includes(filePath) || /^(?:credentials?|secrets?|passwords?)\./i.test(name)) continue
    const id='hub.'+createHmac('sha256',key).update(filePath).digest('base64url')
    result.set(full,{id,name,input:{...target,filePath}})
    if (result.size===40) break
  }
  return [...result.values()]
}

export function hubBytes(result,scope,input) {
  if ((result?.workerId && result.workerId!==input.host) ||
      (result?.orcaSessionId && result.orcaSessionId!==input.expectedSessionId)) return
  const encoded=result?.base64
  if (typeof encoded!=='string' || encoded.length>4*Math.ceil(mobileFileLimit/3) ||
      result.truncated || result.directory || !encoded || /[^a-zA-Z0-9+/=]/.test(encoded)) return
  const buffer=Buffer.from(encoded,'base64')
  if (buffer.length>mobileFileLimit || buffer.toString('base64')!==encoded ||
      (scope.token && buffer.includes(scope.token))) return
  return buffer
}
