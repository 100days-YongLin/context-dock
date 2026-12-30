import {mobileRequest,phoneImages} from './direct-mobile-images.mjs'
import {stoppedQueueSession,UnsupportedSteerAttachments} from './direct-steer-policy.mjs'
import {isDirectSid} from './direct-store.mjs'
import {cancelCheck} from './direct-delivery-proof.mjs'
import {assertAvailable,reviewSession,busy} from './delivery.mjs'
import {claimDispatch} from './mindflow-lock.mjs'
import {dispatchSource,dispatchQueueInput,hasParent} from './parents.mjs'
import { requireManaged, requireCurrentPrompt } from './codex-native.mjs'
import { handoffBusy,resolveSessionOwnerHost } from './handoff.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { createHash,randomUUID } from 'node:crypto'
import { validateIncomingImages, validateIncomingFiles } from './images.mjs'
import { reorderMessageQueue } from './layout.mjs'
import { referenceMetadata } from './attachments-local.mjs'

const clientKey=id=>typeof id==='string' && /^q_[a-z0-9_]{6,48}$/i.test(id)
const generatedKey=id=>typeof id==='string' && /^q_[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('base64url')
const receiptKey=id=>digest(id.toLowerCase())
const receiptOwner=({pageId,nodeId,itemId})=>digest([pageId,nodeId,itemId])

// Check payload consistency only after an ID match. The generated role heading
// can change on rename, and is never used to authenticate the sender.
function delegationBody({text,dispatchedBy,targetWorkDir,supersedesItemId}) {
  const prompt=String(text || '').trim().replace(/^【来自上级主控「.*?」委派】\n/,'')
  return digest([dispatchedBy?.nodeId,dispatchedBy?.sessionId,prompt,targetWorkDir || '',...(supersedesItemId ? [supersedesItemId] : [])])
}

const delegationKey=id=>typeof id==='string' && /^q_mcp_[a-f0-9]{44}$/.test(id)
const mobileKey=id=>typeof id==='string' && /^q_mobile_[a-f0-9]{40}$/.test(id)
const mobileItem=id=>'q_mobile_'+createHash('sha256').update(id).digest('hex').slice(0,40)
const mergeFields=new Set(['id','text','createdAt','role','kind','expectedHost','expectedSessionId','imageMeta','fileMeta','accessLimit'])
const mergeInputs=new Set(['op','pageId','nodeId','expectedQueueRevision','expectedSessionId'])
const mergeInvalid=()=>{throw Error('仅可合并普通待发，请核对来源、附件和投递状态')}
function mobileBody(item) {
  const fields=[item.expectedSessionId || '',item.text?.trim()]
  // Preserve pre-image text receipts. Include order, type, name and exact
  // canonical bytes for photos, never a data URL in the graph.
  if (item.images?.length) fields.push(item.images.map(i=>[i.mimeType,i.name,i.dataUrl]))
  return digest(fields)
}

function receipt(input,item,status) {
  const owner=receiptOwner(input)
  if (mobileKey(input.itemId)) return {owner,...(item.expectedSessionId!==undefined && {mobileBody:mobileBody(item)}),status}
  return item.dispatchedBy && input.itemId.startsWith('q_mcp_')
    ? {owner,body:delegationBody(item),status,...(item.expectedSessionId && {session:digest(item.expectedSessionId)})} : owner
}

function duplicate(state,node,input) {
  const {itemId}=input
  const record=state.queueReceipts?.[receiptKey(itemId)]
  const owner=record?.owner || record
  const pending=node.messageQueue?.find(q=>q.id===itemId)
  if (owner===receiptOwner(input) || pending) {
    // An ordinary send, a queued item and a steer share a request namespace.
    // Only the same turn can reuse a steer acknowledgement.
    if (mobileKey(itemId) && record?.steerHash!==(input.expectedTurnId ? digest(input.expectedTurnId) : undefined))
      throw Error('请求标识属于其他轮次，请核对原会话')
    const fingerprint=record?.mobileBody || (pending && mobileKey(itemId) && pending.expectedSessionId && mobileBody(pending))
    if (fingerprint && fingerprint!==mobileBody(input)) throw Error('请求标识已用于另一条消息，请核对会话')
    const body=record?.body || (pending?.dispatchedBy && itemId.startsWith('q_mcp_') && delegationBody(pending))
    if (body && record?.session && record.session!==digest(node.orcaSessionId || ''))
      throw Error('委派请求属于其他会话，请核对原会话')
    if (body && body!==delegationBody(input)) throw Error('委派请求标识已用于另一条指令')
    return pending?'queued':record.status==='queued'?'unconfirmed':record.status || 'settled'
  }
  if (owner || state.pages.some(p=>p.nodes.some(n=>n.messageQueue?.some(q=>q.id.toLowerCase()===itemId.toLowerCase()))))
    throw Error('排队消息标识已被占用')
  return false
}

// Store binary payloads outside the graph, scoped to one Hub or vault.
export function createMessageQueue({hub=false,queueTurn,queueLimited,resumeLive,dir,read,save,send,changed=()=>{}}) {
  const cache = new Map(), sending = new Set()
  const payloadPath = id => {
    if (!/^q_[a-z0-9_-]+$/i.test(id)) throw Error('无效的排队消息标识')
    return path.join(dir,id+'.json')
  }

  function persist(id,data) {
    fs.mkdirSync(dir,{recursive:true,mode:0o700})
    const file=payloadPath(id), tmp=file+'.'+randomUUID()+'.tmp'
    try {
      fs.writeFileSync(tmp,JSON.stringify(data),{flag:'wx',mode:0o600})
      // Publish exclusively: never overwrite an existing file for a client-supplied ID.
      fs.linkSync(tmp,file)
      cache.set(id,data)
    } finally { fs.rmSync(tmp,{force:true}) }
  }

  function cleanup(item) {
    if (!item.imageMeta?.length && !item.fileMeta?.length) return
    // Only our ID-derived JSON sidecar is disposable. Never unlink any attachment path.
    cache.delete(item.id)
    try { fs.rmSync(payloadPath(item.id),{force:true}) }
    catch (err) { console.warn('待发附件清理失败',err.message) }
  }

  function target(state,{pageId,nodeId}) {
    const node=state.pages.find(p=>p.id===pageId)?.nodes.find(n=>n.id===nodeId)
    if (!node || node.kind==='resource') throw Error('未找到目标任务节点')
    requireManaged(node)
    return node
  }

  // Only an exact, idle binding can retire an obsolete system delegation.
  // Never classify by prompt, age, error text or a later ordinary turn.
  function obsolete(state,input,node,live) {
    const sid=node.orcaSessionId
    if (!sid || !['done','idle'].includes(live?.state) || live.orcaSessionId!==sid ||
        node.queuePaused || node.queueFailure || node.queueResumeKey || node.sessionBlocked ||
        node.recovery || node.planId || node.readOnly || node.executionTarget || node.handoffFrom ||
        state.deliveryChecks?.[createHash('sha256').update(JSON.stringify(['orca',sid])).digest('hex')] ||
        state.pages.flatMap(p=>p.nodes).filter(n=>n.orcaSessionId===sid).length!==1)
      return []
    for (const row of [node,live]) {
      if (row.hasPendingQuestion || row.pendingQuestion || row.pendingQuestionKey || row.pendingApproval ||
          row.hasPendingApproval || row.hasPendingQueue || row.journal?.hasPendingQueue || row.sessionOccupied ||
          row.busy || row.working || row.running || row.dispatching || row.launching || row.archived) return []
    }
    const page=state.pages.find(p=>p.id===input.pageId)
    const items=node.messageQueue || []
    const eligible=item=>{
      if (!delegationKey(item.id) || typeof item.dispatchedBy?.sessionId!=='string' || !item.dispatchedBy.sessionId ||
          typeof item.dispatchedBy.nodeId!=='string' || !item.dispatchedBy.nodeId ||
          item.expectedSessionId!==sid || sending.has(item.id) || item.answerQuestion || item.questionId!=null ||
          item.workflow || item.questionRelay || item.subagentLaunch || item.steer ||
          item.imageMeta?.length || item.fileMeta?.length || item.files?.length || item.images?.length) return false
      if (hub && (!item.expectedHost || item.expectedHost!==binding(node).expectedHost)) return false
      const record=state.queueReceipts?.[receiptKey(item.id)]
      if (record && (record.status!=='queued' || (record.session && record.session!==digest(sid)) || record.owner!==receiptOwner({...input,itemId:item.id}) ||
          record.body!==delegationBody(item))) return false
      if (item.deliveryState && item.deliveryState!=='notSent') return false
      return !item.sendError || (record && item.deliveryState==='notSent')
    }
    const retiring=[]
    for (const item of items) {
      if (!eligible(item)) continue
      const source=item.dispatchedBy
      const parent=page.nodes.find(n=>n.id===source.nodeId)
      const invalid=!parent || !hasParent(node,source.nodeId) ||
        (parent.orcaSessionId && parent.orcaSessionId!==source.sessionId)
      const replacement=items.find(next=>next!==item && next.supersedesItemId===item.id &&
        state.queueReceipts?.[receiptKey(next.id)] && eligible(next) &&
        !next.sendError && next.dispatchedBy.nodeId===source.nodeId && next.dispatchedBy.sessionId===source.sessionId)
      if (invalid || replacement) retiring.push({item,reason:invalid?'sourceChanged':'superseded',by:replacement?.id})
    }
    return retiring
  }

  function reconcile(input,live) {
    const before=read()
    if (!obsolete(before,input,target(before,input),live).length) return false
    let archived=false
    save(state=>{
      const node=target(state,input)
      const entries=obsolete(state,input,node,live)
      if (!entries.length) return state
      const items=queue(state,input,true)
      state.queueReceipts ??= {}
      for (const {item,reason,by} of entries) {
        const record=receipt({...input,itemId:item.id},item,'archived')
        record.archive={pageId:input.pageId,nodeId:input.nodeId,item,reason,by,at:Date.now()}
        state.queueReceipts[receiptKey(item.id)]=record
        items.splice(items.indexOf(item),1)
      }
      archived=true
      return state
    })
    if (archived) changed()
    return archived
  }

  // Bind a stop acknowledgement to one head and one observed interruption.
  const stopKey=(node,live)=>'stop:'+digest([node.orcaSessionId,live.lastActivityAt || live.updatedAt,node.messageQueue[0].id])
  // A resume acknowledges exactly one failed turn. Consume the acknowledgement
  // before dispatch so a stale heartbeat cannot drain a second queued command.
  function guardFailure(input,node,live) {
    // During reconnect a missing journal is not evidence of successful completion.
    if (node.sessionBlocked || live?.hasPendingQueue || live?.hasPendingQuestion || (node.orcaSessionId && !live?.state)) return true
    if (isDirectSid(node.orcaSessionId) && live?.state==='interrupted') {
      if (stoppedQueueSession(node,live) && node.messageQueue?.length &&
          node.queueResumeKey===stopKey(node,live)) return false
      setPaused(input,true)
      return true
    }
    if (live?.state!=='failed') return false
    const key=node.orcaSessionId+':'+(live.failureKey || live.lastError || 'failed')
    if (node.queueResumeKey===key) return false
    if (!node.queuePaused && node.messageQueue?.length) {
      const head=node.messageQueue[0].id,revision=node.queueRevision
      save(state=>{
        // A concurrent withdraw, resume or rebind invalidates this observation.
        const current=target(state,input)
        if (current.orcaSessionId!==node.orcaSessionId || current.queueRevision!==revision ||
            current.messageQueue?.[0]?.id!==head || current.queuePaused || current.sessionBlocked) return state
        queue(state,input,true)
        Object.assign(target(state,input),{queuePaused:true,queueFailure:key})
        return state
      })
      changed()
    }
    return true
  }

  function setPaused(input,paused) {
    const node=target(read(),input)
    if (node.sessionBlocked) {
      // Stop can arrive while an asynchronous receipt check is in flight.
      if (paused && node.recovery?.reason==='receipt') save(state=>{
        const current=target(state,input)
        if (current.orcaSessionId===node.orcaSessionId && current.sessionBlocked) {
          cancelCheck(state,current.orcaSessionId)
          current.queueRevision=(current.queueRevision || 0)+1
        }
        return state
      })
      return
    }
    if (Boolean(node.queuePaused)===paused || (paused && !node.messageQueue?.length)) return
    save(state=>{
      queue(state,input,true)
      if (paused) {
        const current=target(state,input)
        current.queuePaused=true
        if (current.queueResumeKey?.startsWith('stop:')) delete current.queueResumeKey
      } else {
        delete target(state,input).queuePaused
        delete target(state,input).queueFailure
      }
      return state
    })
  }

  // Reserve in the same graph transaction as enqueue/withdraw. A queue consumer
  // already owns its item and must be allowed through exactly once.
  function claimDelegation(input,source,queueId) {
    if (queueId || input.requestId===undefined || input.subagentLaunch || input.answerQuestion) return
    // The same phone request may arrive via runNode when idle and enqueue
    // when busy. Desktop steers also use this durable request reservation.
    const shared=hub && !source && typeof input.requestId==='string' &&
      (mobileRequest(input.requestId) || input.expectedTurnId!==undefined)
    if (!source && !shared) return
    const entry=shared ? {...input,text:input.promptOverride,
      itemId:mobileItem(input.requestId)}
      : dispatchQueueInput(input,source)
    const key=receiptKey(entry.itemId)
    const current=read()
    let replay=duplicate(current,mutationTarget(current,{...entry,op:'enqueue'}),entry)
    if (replay) return {replay}
    let attempted=false
    save(state=>{
      const node=mutationTarget(state,{...entry,op:'enqueue'})
      if (source) dispatchSource(state.pages.find(p=>p.id===entry.pageId),node,source)
      replay=duplicate(state,node,entry)
      if (!replay) {
        state.queueReceipts ??= {}
        const record=receipt(entry,entry,'unconfirmed')
        if (shared && input.expectedTurnId) record.steerHash=digest(input.expectedTurnId)
        state.queueReceipts[key]=record
      }
      return state
    })
    if (replay) return {replay}
    return {
      itemId:shared ? input.requestId : entry.itemId,
      attempt(){ attempted=true },
      finish(error) {
        if (error && attempted && !error.notSent) return
        save(state=>{
          const record=state.queueReceipts?.[key]
          if (record?.status==='unconfirmed' && record.owner===receiptOwner(entry)) {
            if (error) delete state.queueReceipts[key]
            else record.status='sent'
          }
          return state
        })
      }
    }
  }

  function queue(state,input,writing=false) {
    const node=target(state,input)
    if (writing) {
      if (node.sessionBlocked) cancelCheck(state,node.orcaSessionId)
      node.queueRevision=(node.queueRevision || 0)+1
    }
    return node.messageQueue ??= []
  }

  function remove(input) {
    let removed
    save(state=>{
      const items=queue(state,input,true)
      const idx=items.findIndex(q=>q.id===input.itemId)
      if (idx<0) throw Error('该排队消息已发送或不存在')
      removed=items.splice(idx,1)[0]
      const node=target(state,input)
      // Removing the last held draft retires that backlog, never acknowledges
      // a failure. A still-failed session will pause again on the next drain.
      if (!items.length && !node.sessionBlocked && isDirectSid(node.orcaSessionId) &&
          ['remove','withdraw'].includes(input.op) && node.queueFailure?.startsWith?.(node.orcaSessionId+':')) {
        delete node.queueFailure
        delete node.queueResumeKey
      }
      if (!items.length && !node.queueFailure && !node.sessionBlocked) delete node.queuePaused
      if (clientKey(removed.id) || generatedKey(removed.id)) {
        state.queueReceipts ??= {}
        const key=receiptKey(removed.id)
        const terminal=receipt(input,removed,input.op==='withdraw' || input.op==='remove'?'withdrawn':'sent')
        const prior=state.queueReceipts[key]
        if (mobileKey(removed.id) && prior?.mobileBody && prior.owner===terminal.owner)
          terminal.mobileBody=prior.mobileBody
        state.queueReceipts[key]=terminal
      }
      return state
    })
    cleanup(removed)
    changed()
  }

  // Keep the claim through graph removal and sidecar cleanup, including across MCP processes.
  async function exclusive(input,fn) {
    if (!dir) return fn()
    fs.mkdirSync(dir,{recursive:true,mode:0o700})
    const release=claimDispatch(dir,null,input.itemId)
    if (!release) throw Error('该消息正在发送')
    try { return await fn() } finally { release() }
  }
  const deliver=(input,steer=false)=>exclusive(input,()=>sendItem(input,steer))
  function binding(node) {
    if (!hub) return queueTurn && isDirectSid(node.orcaSessionId)
      ? {expectedSessionId:node.orcaSessionId,expectedHost:'local'} : {}
    if (!node.orcaSessionId) return {expectedSessionId:''}
    const host=resolveSessionOwnerHost(node,new Map())
    return {expectedSessionId:node.orcaSessionId,...(!['auto','local'].includes(host) && {expectedHost:host})}
  }
  function checkBinding(node,item) {
    // Pre-upgrade items have no original binding. A restored graph may
    // already point elsewhere. Never infer ownership from its current SID.
    if (hub && item.expectedSessionId===undefined)
      throw Error('待发消息所属会话无法核实，请撤回核对')
    if (item.expectedHost!==undefined && item.expectedHost!==binding(node).expectedHost)
      throw Error('待发消息所属设备已切换，请撤回核对')
    if (item?.expectedSessionId!==undefined && item.expectedSessionId!==(node.orcaSessionId ?? ''))
      throw Error('待发消息所属会话已切换，请撤回核对')
  }

  // Verify the durable copy even with a warm cache. Legacy items may lack a digest.
  function verifiedPayload(item,prior,action='合并') {
    const {imageMeta=[],fileMeta=[]}=item
    const invalid=()=>{throw Error('待发附件缺失或损坏，未'+action)}
    if (!Array.isArray(imageMeta) || !Array.isArray(fileMeta)) invalid()
    if (!imageMeta.length && !fileMeta.length) {
      if (prior?.payloadHash || cache.has(item.id) || dir && fs.existsSync(payloadPath(item.id))) invalid()
      return {images:[],files:[]}
    }
    try {
      const fd=fs.openSync(payloadPath(item.id),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
      let data
      try {
        const stat=fs.fstatSync(fd)
        if (!stat.isFile() || stat.nlink!==1 || stat.size>64*1024*1024) invalid()
        data=JSON.parse(fs.readFileSync(fd,'utf8'))
      } finally { fs.closeSync(fd) }
      const {images,files}=data
      const hash=digest(data)
      if (!Array.isArray(images) || !Array.isArray(files) || images.length!==imageMeta.length ||
          files.length!==fileMeta.length || prior?.payloadHash && prior.payloadHash!==hash ||
          cache.has(item.id) && digest(cache.get(item.id))!==hash) invalid()
      const imgs=validateIncomingImages(images),fls=validateIncomingFiles(files)
      if (imgs.some((img,i)=>img.name!==imageMeta[i].name) ||
          fls.some((f,i)=>f.name!==fileMeta[i].name || f.size!==fileMeta[i].size)) invalid()
      for (const [i,f] of fls.entries()) {
        if (f.localPath) {
          if (path.resolve(f.localPath).startsWith(path.resolve(dir)+path.sep)) invalid()
          if (!hub) referenceMetadata(f.localPath)
        } else {
          const url=typeof files[i]==='string'?files[i]:files[i].dataUrl
          if (url.slice(url.indexOf(',')+1)!==f.bytes.toString('base64')) invalid()
        }
      }
      return {images,files}
    } catch { invalid() }
  }

  // Hold every existing send/withdraw lease until the graph commit and
  // cleanup have finished. A contended lease fails immediately, never waits.
  function merge(input) {
    const rev=input.expectedQueueRevision
    if (Object.keys(input).some(k=>!mergeInputs.has(k)) || !Number.isSafeInteger(rev) ||
        rev<0 || rev>=Number.MAX_SAFE_INTEGER) throw Error('合并需要有效的待发队列版本')
    const releases=[]
    let added,original
    try {
      save(state=>{
        const node=target(state,input)
        if ((node.queueRevision ?? 0)!==rev) throw Error('待发队列已变化，请刷新')
        if (input.expectedSessionId!==undefined && input.expectedSessionId!==(node.orcaSessionId ?? ''))
          throw Error('会话已切换，请刷新核对')
        assertAvailable(state,node.orcaSessionId)
        const items=node.messageQueue
        if (!Array.isArray(items) || items.length<2 || items.length>20 || node.planId || node.readOnly ||
            node.archived || node.executionTarget || node.executionAttempt || node.recovery) mergeInvalid()
        const page=state.pages.find(p=>p.id===input.pageId)
        const bind=binding(node),keys=new Set(),receipts={...state.queueReceipts}
        const images=[],files=[],texts=[]
        let textSize=2*(items.length-1)
        let restricted=queueLimited?.(page,node,bind.expectedHost),mobilePhotos=false
        for (const q of items) {
          if (!q || typeof q.id!=='string' || !/^q_[a-z0-9_-]{1,96}$/i.test(q.id) || /^q_mcp_/i.test(q.id) ||
              keys.has(q.id.toLowerCase()) || Object.keys(q).some(k=>!mergeFields.has(k) && q[k]!==undefined) ||
              q.role!==undefined && q.role!=='user' || q.kind!==undefined && q.kind!=='message' ||
              q.accessLimit!==undefined && q.accessLimit!=='default' || typeof q.text!=='string' ||
              q.text.includes('\0') || /^\s*(?:\/|【后台浏览器)/.test(q.text)) mergeInvalid()
          keys.add(q.id.toLowerCase())
          if ((textSize+=q.text.length)>12000) throw Error('合并后超过 12000 字，请精简待发消息')
          requireCurrentPrompt(q.text)
          checkBinding(node,q)
          if (hub && q.expectedHost!==bind.expectedHost) mergeInvalid()
          if (sending.has(q.id)) throw Error('该消息正在发送')
          if (dir) {
            fs.mkdirSync(dir,{recursive:true,mode:0o700})
            const release=claimDispatch(dir,null,q.id)
            if (!release) throw Error('该消息正在发送')
            releases.push(release)
          }
          const source={...input,itemId:q.id},key=receiptKey(q.id),prior=receipts[key]
          if (prior && (prior.owner!==receiptOwner(source) || prior.status!=='queued' || prior.body || prior.steerHash)) mergeInvalid()
          const data=verifiedPayload(q,prior)
          if (!q.text.trim() && !data.images.length && !data.files.length) mergeInvalid()
          texts.push(q.text)
          if (q.accessLimit==='default') restricted=true
          const terminal=receipt(source,{...q,images:data.images},'withdrawn')
          if (mobileKey(q.id)) {
            if (prior?.mobileBody && prior.mobileBody!==terminal.mobileBody ||
                prior?.workerRequestId && mobileItem(prior.workerRequestId)!==q.id) mergeInvalid()
            if (data.images.length) {
              if (!prior?.workerRequestId || !prior.mobileBody || !hub) mergeInvalid()
              mobilePhotos=true
            }
          }
          receipts[key]=terminal
          images.push(...data.images)
          files.push(...data.files)
          if (data.images.length) validateIncomingImages(images)
          if (data.files.length) validateIncomingFiles(files)
        }
        if (state.pages.some(p=>p.nodes.some(n=>n!==node &&
            n.messageQueue?.some(other=>keys.has(other.id.toLowerCase()))))) mergeInvalid()
        const text=texts.join('\n\n')
        const requestId=mobilePhotos?'mobile:merge:'+randomUUID():null
        if (mobilePhotos) {
          if (files.length || !isDirectSid(node.orcaSessionId)) mergeInvalid()
          phoneImages(images)
        }
        const id=requestId?mobileItem(requestId):'q_'+randomUUID().replaceAll('-','')
        const key=receiptKey(id)
        if (receipts[key]) mergeInvalid()
        added={...bind,expectedSessionId:node.orcaSessionId || '',id,text,createdAt:Date.now(),
          imageMeta:items.flatMap(q=>q.imageMeta || []),fileMeta:items.flatMap(q=>q.fileMeta || []),
          ...(restricted && {accessLimit:'default'})}
        if (images.length || files.length) {
          const data={images,files}
          persist(id,data)
          receipts[key]={owner:receiptOwner({...input,itemId:id}),status:'queued',payloadHash:digest(data),
            ...(requestId && {workerRequestId:requestId,mobileBody:mobileBody({...added,images})})}
        }
        original=items
        const next={...node,messageQueue:[added],queueRevision:rev+1}
        const updated={...page,nodes:page.nodes.map(n=>n===node?next:n)}
        return {...state,queueReceipts:receipts,pages:state.pages.map(p=>p===page?updated:p)}
      })
      for (const q of original) cleanup(q)
    } catch (error) {
      if (added && cache.has(added.id)) cleanup(added)
      throw error
    } finally {
      for (const release of releases) release()
    }
    changed()
    return null
  }

  async function sendItem(input,steer) {
    const {pageId,nodeId,itemId}=input
    const state=read()
    if (!steer && target(state,input).queuePaused) return
    assertAvailable(state,target(state,input).orcaSessionId)
    const items=queue(state,input)
    const item=items.find(q=>q.id===itemId)
    if (!steer && (!item || item!==items[0] || item.sendError || sending.has(itemId))) return
    if (!item || sending.has(itemId)) throw Error('消息正在发送或已移除')
    const owner=target(state,input)
    const direct=isDirectSid(owner.orcaSessionId) || owner.runtime==='direct'
    if (direct && (item.sendError || item.deliveryState) && item.deliveryState!=='notSent')
      throw Error('投递结果未确认，请核对原会话，勿重复发送')
    const turn=steer && queueTurn?.(target(state,input),item,input)
    const attached=item.imageMeta?.length || item.fileMeta?.length
    if (turn && attached && (mobileKey(itemId) || delegationKey(itemId)))
      throw Error('附件插队仅限桌面用户普通待发消息')
    const previous=item.sendError,priorState=item.deliveryState
    let marked=false
    sending.add(itemId)
    try {
      checkBinding(target(state,input),item)
      if (item.dispatchedBy && items.some(other=>other.supersedesItemId===item.id || item.supersedesItemId===other.id))
        throw Object.assign(Error('替代委派尚待核对'),{sessionBusy:true,notSent:true})
      requireCurrentPrompt(item.text)
      // Commit removal only after acknowledgement. A failed send remains available for manual retry.
      const prior=state.queueReceipts?.[receiptKey(itemId)]
      if (turn && (prior && (prior.owner!==receiptOwner(input) || prior.status!=='queued' || prior.body || prior.steerHash) ||
          attached && !prior?.payloadHash))
        throw Error('待发回执不匹配，未插队')
      const payload=verifiedPayload(item,prior,turn?'插队':'发送')
      // An active turn may receive uploaded bytes, never a path chosen by a client.
      if (turn && [...payload.images,...payload.files].some(a=>a.localPath!==undefined ||
          a.path!==undefined || a.filePath!==undefined || a.host!==undefined))
        throw Object.assign(Error('路径引用不能插队，请撤回并重新上传附件'),{notSent:true})
      const record=mobileKey(itemId) && prior
      if (hub && mobileKey(itemId) && payload.images.length && !record?.workerRequestId)
        throw Error('手机图片请求缺少原回执，请撤回核对')
      if (record?.workerRequestId) {
        if (record.owner!==receiptOwner(input) || record.mobileBody!==mobileBody({...item,images:payload.images}) ||
            mobileItem(record.workerRequestId)!==item.id) throw Error('手机待发请求不匹配，请撤回核对')
        payload.requestId=record.workerRequestId
      }
      // A crash after dispatch but before acknowledgement must not replay the head.
      // The per-item process lock protects this marker from concurrent removal.
      save(s=>{
        const node=target(s,input)
        assertAvailable(s,node.orcaSessionId)
        const items=queue(s,input,true)
        const current=items.find(q=>q.id===itemId)
        if (!current || (!steer && (current!==items[0] || current.sendError || node.queuePaused))) throw busy()
        checkBinding(node,current)
        if (current.dispatchedBy) {
          dispatchSource(s.pages.find(p=>p.id===pageId),node,current.dispatchedBy)
          current.deliveryState='sending'
        }
        // A prior definite refusal cannot authorize replay of a new attempt after a crash.
        if (direct && !current.dispatchedBy) delete current.deliveryState
        delete node.queueResumeKey
        current.sendError='投递结果待核对，请检查原会话'
        return s
      })
      marked=true
      await send({pageId,nodeId,promptOverride:item.text,...payload,steer,...(turn && {expectedTurnId:turn}),
        ...(item.expectedSessionId!==undefined && {expectedSessionId:item.expectedSessionId}),
        ...(item.dispatchedBy && {dispatchedBy:item.dispatchedBy}),
        ...(item.targetWorkDir && {targetWorkDir:item.targetWorkDir})},item.id)
      remove(input)
    } catch (err) {
      if (turn && !marked && err.notSent) throw err
      // A different Worker may take over between reservation and pickup. Never
      // infer non-delivery from a remote error string or an ambiguous receipt.
      const unsupported=turn && marked && err instanceof UnsupportedSteerAttachments
      // A fresh journal can still be busy after a stale idle heartbeat. Nothing was launched.
      if (unsupported || !steer && (err.sessionBusy || err.message?.endsWith(handoffBusy))) {
        if (marked) save(s=>{
          const pending=queue(s,input,true).find(q=>q.id===itemId)
          if (pending && !target(s,input).sessionBlocked && pending.sendError==='投递结果待核对，请检查原会话') {
            pending.sendError=previous
            if (priorState) pending.deliveryState=priorState
            else delete pending.deliveryState
          }
          return s
        })
        if (unsupported) throw err
        return
      }
      save(state=>{
        const pending=state.pages.find(p=>p.id===pageId)?.nodes.find(n=>n.id===nodeId)?.messageQueue?.find(q=>q.id===itemId)
        if (pending && (direct || !target(state,input).queuePaused || target(state,input).sessionBlocked)) {
          queue(state,input,true)
          if (pending.dispatchedBy || direct) {
            const definite=!marked || (err.notSent===true && !err.receipt && !err.deliveryProof && !err.accepted &&
              !err.requestSent && !err.delivered && !err.queued && !err.orchestrationRequestId)
            pending.deliveryState=definite && (!previous || priorState==='notSent')?'notSent':'unknown'
          }
          pending.sendError=target(state,input).sessionBlocked ? target(state,input).sessionBlockReason :
            direct && pending.deliveryState==='unknown' ? (turn?'插队':'投递')+'结果未确认，请核对原会话，勿重复发送' :
            /^待发附件缺失|^待发消息所属|无法读取原会话|不支持对话接力|未确认接力会话/.test(err.message)
            ? err.message.slice(0,220) : direct ? '消息未送达，请核对后撤回修改' : '发送失败，请检查附件或重试'
        }
        return state
      })
      changed()
      throw err
    } finally { sending.delete(itemId) }
  }

  function mutationTarget(state,input) {
    const node=target(state,input)
    // Omitted by legacy clients. An explicit empty ID pins an unbound node.
    if (input.op==='resume' && input.expectedQueueRevision!==undefined &&
        input.expectedQueueRevision!==(node.queueRevision ?? 0)) throw Error('待发队列已变化，请刷新')
    if (['enqueue','resume'].includes(input.op) && input.expectedSessionId!==undefined &&
        input.expectedSessionId!==(node.orcaSessionId ?? '')) throw Error('会话已切换，请刷新')
    return node
  }

  async function mutate(input) {
    requireManaged(input)
    if (input.op==='enqueue') {
      if (input.workflow || input.questionRelay || input.subagentLaunch) throw Error('系统派发不能加入用户待发队列')
      if (input.text!=null && typeof input.text!=='string') throw Error('待发消息必须是文本')
      requireCurrentPrompt(input.text)
    }
    const {op,itemId}=input
    if (op==='merge') return merge(input)
    if (op==='enqueue' && (input.answerQuestion || input.questionId!=null)) throw Error('问题答复不能排队，请直接回复原会话')
    const clientId=op==='enqueue' && (clientKey(itemId) || generatedKey(itemId))
    if (clientId) {
      const state=read()
      if (duplicate(state,mutationTarget(state,input),input)) return null
    }
    if (sending.has(itemId)) throw Error('该消息正在发送')
    if (op==='recoverArchived') {
      const state=read(),node=target(state,input)
      const record=delegationKey(itemId) && state.queueReceipts?.[receiptKey(itemId)]
      const item=record?.archive?.item
      if (!item || record.status!=='archived' || record.owner!==receiptOwner(input) ||
          record.body!==delegationBody(item) || !input.expectedSessionId || input.expectedSessionId!==item.expectedSessionId)
        throw Error('无法核对归档委派及原会话')
      checkBinding(node,item)
      // Return a draft only. Keep the terminal receipt and never re-enqueue.
      return {id:item.id,text:item.text,createdAt:item.createdAt}
    }
    if (op==='sendNow') { await deliver(input,true); return null }
    if (op==='remove' || op==='withdraw') return exclusive(input,()=>{
      const state=read(),item=queue(state,input).find(q=>q.id===itemId)
      if (!item) throw Error('该排队消息已发送或不存在')
      const withdrawn=op==='withdraw' ? {...item,...verifiedPayload(item,state.queueReceipts?.[receiptKey(itemId)],'撤回')} : null
      if (hub && withdrawn) delete withdrawn.accessLimit
      remove(input)
      return withdrawn
    })
    let added
    try {
      save(state=>{
        const node=mutationTarget(state,input)
        // Dashboard and MCP can both pass the optimistic read before either
        // obtains the graph lock. Recheck before revision, pause or sidecar edits.
        if (clientId && duplicate(state,node,input)) return state
        if (op==='enqueue' && node.handoffFrom && (input.dispatchedBy || /^\s*\//.test(input.text || '')))
          throw Error('接力首发请先发送普通任务消息')
        if (op==='resume' && node.queuePaused && !node.sessionBlocked && !node.queueFailure &&
            node.messageQueue?.length && isDirectSid(node.orcaSessionId) && resumeLive) {
          const live=resumeLive(node,input.pageId)
          if (!live && input.expectedQueueRevision!==undefined) throw Error('无法确认会话已停止，请刷新后核对提问和队列')
          if (live?.state==='interrupted') {
            const head=node.messageQueue[0]
            if (!stoppedQueueSession(node,live) || head.expectedSessionId!==node.orcaSessionId ||
                node.messageQueue.some(q=>q.sendError || q.deliveryState || sending.has(q.id)))
              throw Error('待发状态未确认，请先核对原会话')
            checkBinding(node,head)
            node.queueResumeKey=stopKey(node,live)
          }
        }
        const items=queue(state,input,true)
        if (op==='resume' && reviewSession(state,node,input)) return state
        if (op==='enqueue' && input.dispatchedBy) assertAvailable(state,node.orcaSessionId)
        if (op==='resume' && node.queueFailure) {
          node.queueResumeKey=node.queueFailure
          delete node.queueFailure
        }
        // Enqueue and sendNow affect one message, never permission to drain the rest.
        if (op==='resume') {
          delete node.queuePaused
          return state
        }
        if (op==='reorder') reorderMessageQueue(items,input)
        else if (op==='enqueue') {
          if (items.length>=20) throw Error('单节点待发队列最多 20 条消息')
          const {images=[],files=[]}=input
          const imgs=validateIncomingImages(images), fls=validateIncomingFiles(files)
          const text=String(input.text || '').trim()
          if (input.supersedesItemId!==undefined && (!input.dispatchedBy || imgs.length || fls.length))
            throw Error('仅普通文本委派可明确替代旧委派')
          if (!text && !imgs.length && !fls.length) throw Error('不能加入空消息')
          added={...binding(node),
            ...(!hub && input.dispatchedBy && {expectedSessionId:node.orcaSessionId || ''}),
            id:clientId ? itemId : 'q_'+randomUUID(),text,createdAt:Date.now(),
            imageMeta:imgs.map(({name})=>({name})),fileMeta:fls.map(({name,size})=>({name,size}))}
          if (queueLimited?.(state.pages.find(p=>p.id===input.pageId),node,added.expectedHost))
            added.accessLimit='default'
          if (input.dispatchedBy!==undefined) {
            added.dispatchedBy=dispatchSource(state.pages.find(p=>p.id===input.pageId),node,input.dispatchedBy)
            if (input.targetWorkDir) added.targetWorkDir=input.targetWorkDir
            if (input.supersedesItemId!==undefined) {
              const prior=items.find(q=>q.id===input.supersedesItemId)
              if (!delegationKey(added.id) || !delegationKey(prior?.id) || !input.expectedSessionId ||
                  prior.expectedSessionId!==input.expectedSessionId || !added.dispatchedBy.sessionId ||
                  sending.has(prior.id) || prior.imageMeta?.length || prior.fileMeta?.length ||
                  (prior.sendError && prior.deliveryState!=='notSent') ||
                  (hub && (!prior.expectedHost || prior.expectedHost!==added.expectedHost)) ||
                  items.some(item=>item.supersedesItemId===prior.id) ||
                  prior.dispatchedBy?.nodeId!==added.dispatchedBy.nodeId ||
                  prior.dispatchedBy.sessionId!==added.dispatchedBy.sessionId)
                throw Error('无法确认被替代的原委派，请核对会话')
              added.supersedesItemId=prior.id
            }
            if (delegationKey(added.id)) {
              state.queueReceipts ??= {}
              state.queueReceipts[receiptKey(added.id)]=receipt(input,added,'queued')
            }
          }
          if (imgs.length || fls.length) {
            if (files.some(f=>f.localPath && path.resolve(f.localPath)===payloadPath(added.id))) throw Error('不能引用队列内部文件')
            persist(added.id,{images,files})
          }
          // Keep the pre-upgrade direct request identity out of the public
          // graph. remove() replaces this reservation with a terminal receipt.
          if (hub && mobileKey(itemId) && isDirectSid(node.orcaSessionId) && input.requestId) {
            state.queueReceipts ??= {}
            state.queueReceipts[receiptKey(itemId)]={...receipt(input,{...added,images},'queued'),workerRequestId:input.requestId}
          }
          if ((imgs.length || fls.length) && !added.dispatchedBy && !mobileKey(added.id)) {
            state.queueReceipts ??= {}
            state.queueReceipts[receiptKey(added.id)]={owner:receiptOwner({...input,itemId:added.id}),status:'queued',payloadHash:digest({images,files})}
          }
          items.push(added)
        } else throw Error('未知队列操作: '+op)
        return state
      })
    } catch (err) {
      if (added && cache.has(added.id)) cleanup(added)
      throw err
    }
    if (op!=='enqueue' || added) changed()
    return null
  }
  // Keep the Hub's optimistic checks and reservation synchronous, before
  // the first await. Legacy callers need not supply either precondition.
  async function mutateHub(input,probe) {
    if (input.expectedTurnId!==undefined && (input.op!=='sendNow' || !queueTurn)) throw Error('轮次仅适用于立即插队')
    const mobile=input.op==='enqueue' && mobileKey(input.itemId)
    if (input.op==='enqueue' && (mobile || mobileRequest(input.requestId)) && input.images!==undefined &&
        phoneImages(input.images).length) {
      if (!mobile || !mobileRequest(input.requestId) || input.requestId.length>512 ||
          mobileItem(input.requestId)!==input.itemId || !isDirectSid(input.expectedSessionId) ||
          input.files?.length || input.dispatchedBy || /^\s*\//.test(input.text || ''))
        throw Error('手机图片排队需要核对直连会话和原请求')
      if (!input.text?.trim()) input={...input,text:'请查看图片'}
    }
    const delegation=input.op==='enqueue' && input.dispatchedBy && delegationKey(input.itemId)
    if (input.expectedSessionId!==undefined || input.expectedQueueRevision!==undefined || mobile || delegation) {
      const state=read(),node=target(state,input)
      if (input.expectedSessionId!==undefined && input.expectedSessionId!==(node.orcaSessionId ?? ''))
        throw Error('会话已切换，请刷新核对')
      if (input.expectedQueueRevision!==undefined && input.expectedQueueRevision!==(node.queueRevision ?? 0))
        throw Error('待发队列已变化，请刷新')
      const replay=(mobile || delegation) && duplicate(state,node,input)
      if (mobile && replay==='queued' && !node.messageQueue.find(item=>item.id===input.itemId)?.expectedSessionId)
        return {withdrawn:null,dispatchReplay:'unconfirmed',dispatchQueued:false}
      if (replay) return {withdrawn:null,dispatchReplay:replay,dispatchQueued:replay==='queued'}
      if (mobile && probe && (node.runtime==='direct' || isDirectSid(node.orcaSessionId))) {
        const id=input.requestId
        if (typeof id!=='string' || !id.startsWith('mobile:') || id.length>512 ||
            mobileItem(id)!==input.itemId || !input.expectedSessionId) throw Error('请更新手机中继并核对原请求')
        const {expectedHost}=binding(node)
        const seen=await probe(expectedHost,input.expectedSessionId,id)
        if (seen!==false) return {withdrawn:null,dispatchReplay:'unconfirmed',dispatchQueued:false}
        if (binding(target(read(),input)).expectedHost!==expectedHost) throw Error('设备已变化，请刷新核对')
        // Re-enter synchronously, rechecking the binding and any racing reservation.
        return mutateHub(input)
      }
    }
    return {withdrawn:await mutate(input),...(mobile && {dispatchQueued:true})}
  }
  function firstLaunch(node,workerId) {
    if (!node.orcaSessionId || !workerId) return
    for (const item of node.messageQueue || []) {
      if (item.expectedSessionId==='') Object.assign(item,{expectedSessionId:node.orcaSessionId,...(hub && {expectedHost:workerId})})
    }
  }
  return {mutate,deliver,reconcile,setPaused,guardFailure,claimDelegation,mutateHub,firstLaunch}
}
