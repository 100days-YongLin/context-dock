import {createHmac,timingSafeEqual} from 'node:crypto'
import {posix as path} from 'node:path'
import {restricted,staleItem} from './mobile-steer.mjs'

// History is fetched one image at a time. Phone uploads have independent limits.
const limit=5*1024*1024
const valid=s=>typeof s==='string' && !!s.trim() && !/[\p{C}]/u.test(s)
export const imageHandle=id=>typeof id==='string' && /^[a-f0-9]{64}$/.test(id)
export function unavailableImage() {
  throw Object.assign(Error('图片已变化或不可用，请刷新对话'),{statusCode:409,mobileSafe:true})
}

export function queuedImages(n,owner) {
  if (owner.mismatch || owner.executionConflict || restricted(n) || restricted(owner.session) ||
      !Array.isArray(n.messageQueue)) return
  let count=0
  for (const q of n.messageQueue) {
    if (!q || restricted(q) || staleItem(n,q) || q.workflow || q.dispatchedBy || q.subagentLaunch ||
        q.questionRelay || q.answerQuestion || q.questionId || q.supersedesItemId || q.targetWorkDir ||
        /^q_mcp_/i.test(q.id) || q.role && q.role!=='user' || q.kind && q.kind!=='message') continue
    const images=q.imageMeta ?? q.images
    if (Array.isArray(images)) count+=images.length
  }
  if (count) return {queuedImageCount:count}
}

// Never parse a file capability out of message text, Markdown, a tool or a phone request.
function eligible(image,role) {
  const file=image?.path
  return !image?.unavailable && !image?.imageUnavailable && image?.available!==false && !image?.missing && !restricted(image) &&
    (!image?.mimeType || ['image/png','image/jpeg','image/gif','image/webp'].includes(image.mimeType)) &&
    (image?.size===undefined || Number.isSafeInteger(image.size) && image.size>0 && image.size<=limit) &&
    valid(file) && file.length<=4096 && path.isAbsolute(file) && path.normalize(file)===file &&
    !/[\\?#]/.test(file) && !file.endsWith('/') && (!path.extname(file) || /\.(png|jpe?g|gif|webp)$/i.test(file)) &&
    (role==='user' || !file.includes('/.mindflow-mobile-images/'))
}

export function imageBinding(node,owner,chat,target,device) {
  const {expectedSessionId:sid,pageId,nodeId}=target
  const host=owner.host || (!owner.hub && 'local')
  if (!valid(device?.hash) || !valid(device.id) || !valid(sid) || !valid(host) || host==='auto' ||
      node.orcaSessionId!==sid || chat?.orcaSessionId!==sid || owner.uncertain || owner.executionConflict ||
      restricted(node) || restricted(owner.session) || node.planId || node.executionPending ||
      node.executionUnconfirmed || node.liveState==='offline' || owner.session?.state==='offline' ||
      chat.offline || chat.state==='offline' || restricted(chat) ||
      chat.workerId!==undefined && chat.workerId!==host ||
      owner.session?.runtime && node.runtime && owner.session.runtime!==node.runtime) return
  const key=createHmac('sha256',device.hash).update(JSON.stringify([
    'chat-image-v1',device.id,pageId,nodeId,host,sid,node.runtime,chat.epoch
  ])).digest()
  const epoch=node.runtime==='direct' && (!chat.runtime || chat.runtime==='direct') &&
    valid(chat.epoch) && !chat.previous ? chat.epoch : undefined
  return {key,epoch,paths:new Map()}
}

export const historyHandle=t=>typeof t==='string' && /^[a-zA-Z0-9_-]{16,256}$/.test(t)
function historyError() {
  throw Object.assign(Error('历史位置已变化，请刷新对话'),{statusCode:409,mobileSafe:true})
}

// The MAC key already binds the device, page, node, Worker, SID, runtime and epoch.
// Never serialize an upstream cursor (which can point into a prior session).
function sign(binding,before) {
  const position=Buffer.alloc(8)
  position.writeBigUInt64BE(BigInt(before))
  const mac=createHmac('sha256',binding.key).update('mobile-history-v1').update(position).digest()
  return Buffer.concat([position,mac]).toString('base64url')
}

export function olderToken(binding,cursor,end=Infinity) {
  if (binding?.epoch && cursor?.epoch===binding.epoch && Number.isSafeInteger(cursor.before) &&
      cursor.before>1 && cursor.before<end && Object.keys(cursor).length===2) return sign(binding,cursor.before)
}

export function historyPosition(binding,token) {
  if (!binding?.epoch || !historyHandle(token) || token.length!==54) historyError()
  const before=Number(Buffer.from(token,'base64url').readBigUInt64BE())
  if (!Number.isSafeInteger(before) || before<=1 ||
      !timingSafeEqual(Buffer.from(token),Buffer.from(sign(binding,before)))) historyError()
  // A page photo cannot be redeemed as a latest-page handle, or vice versa.
  binding.pageKey=createHmac('sha256',binding.key).update('page-image-v1:').update(token).digest()
  return {epoch:binding.epoch,before}
}

// Older user prompts can retain the PC attachment footer without structured
// references. Only report its count. No text-derived path is ever redeemable.
function footerCount(text) {
  if (typeof text!=='string') return 0
  const marker='\n\n【附图】\n'
  const start=text.lastIndexOf(marker)
  if (start<0) return 0
  const lines=text.slice(start+marker.length).split('\n\n【附件文件】\n',1)[0].trimEnd().split('\n')
  return lines.every((line,i)=>line.startsWith('- [附图 '+(i+1)+': ') &&
    /^- \[附图 \d+: [^\]\r\n]+\] \/.+$/.test(line))?lines.length:0
}

// Only called for rows retained by the same visibility filter and window as readChat.
export function attachImages(row,e,index,binding) {
  if (row.kind!=='message' || e.answerQuestion || e.questionId!=null || e.dispatchedBy ||
      e.toolOutput || e.tool_result || e.tool_input || e.args || e.arguments || e.toolCallId ||
      e.tool_call_id || e.tool_calls || e.toolResult || e.toolInput || e.signedOut || e.signed_out ||
      e.root===false || e.removed || e.deleted || row.text==='[已隐藏挂载上下文]') return
  const images=Array.isArray(e.images)?e.images:[]
  const count=Math.max(images.length,e.imageUnavailable?1:0,
    !images.length && row.role==='user' && !row.text.includes('【附图】')?footerCount(e.text):0,
    Number.isSafeInteger(e.imageCount) && e.imageCount>0?e.imageCount:0)
  if (!count) return
  row.imageCount=count
  const ids=[]
  for (const [i,image] of images.entries()) {
    if (valid(image?.path) && image.path.startsWith('/') && image.path.length>1)
      row.text=row.text.replaceAll(image.path,'[图片]')
    if (!binding || e.imageUnavailable || ids.length>=10 || !eligible(image,row.role)) continue
    const id=createHmac('sha256',binding.pageKey || binding.key).update(JSON.stringify([
      row.ordinal ?? index,row.role,e.kind,e.imageOperation,i,image.path
    ])).digest('hex')
    ids.push(id)
    binding.paths.set(id,image.path)
  }
  if (ids.length) row.imageIds=ids
}

export function imageData(result,target,host,scope) {
  const url=result?.dataUrl
  if (typeof url!=='string' || url.length>4*Math.ceil(limit/3)+23 || result.truncated ||
      result.orcaSessionId!==undefined && result.orcaSessionId!==target.expectedSessionId ||
      result.workerId!==undefined && result.workerId!==host) unavailableImage()
  const prefix=/^data:(image\/(?:png|jpeg|gif|webp));base64,/.exec(url)
  if (!prefix || result.mimeType!==undefined && result.mimeType!==prefix[1]) unavailableImage()
  const encoded=url.slice(prefix[0].length)
  const bytes=Buffer.from(encoded,'base64')
  const head=bytes.toString('latin1',0,12)
  const mime=bytes.toString('hex',0,8)==='89504e470d0a1a0a'?'image/png':
    bytes.toString('hex',0,3)==='ffd8ff'?'image/jpeg':
    /^GIF8[79]a/.test(head)?'image/gif':
    head.startsWith('RIFF') && head.slice(8)==='WEBP'?'image/webp':null
  if (bytes.length>limit || bytes.toString('base64')!==encoded ||
      mime!==prefix[1] ||
      scope.token && bytes.includes(scope.token)) unavailableImage()
  return url
}
