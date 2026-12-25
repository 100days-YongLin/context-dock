import {isDirectSid,runtimeOf} from './direct-worker.mjs'
import {mobileRequest} from './direct-mobile-images.mjs'

// The Worker issues a random UUID per live lease, never a provider turn ID.
const turnId=id=>typeof id==='string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)
const valid=id=>typeof id==='string' && id.length>0 && id.length<=512 && id.trim()===id && !/[\p{C}\p{Zl}\p{Zp}]/u.test(id)
export const refuse=node=>{throw Object.assign(Error('无法确认当前 '+(node.agent==='antigravity'?'Antigravity':'Codex')+' 轮次，请刷新后核对任务、提问和队列'),{notSent:true})}
const pending=(n,allowPause=false)=>n.hasPendingQuestion || n.pendingQuestion || n.pendingQuestionKey || n.hasPendingApproval ||
  n.pendingApproval || n.hasPendingQueue || n.journal?.hasPendingQueue || (!allowPause && n.queuePaused) || n.sessionBlocked ||
  n.sessionOccupied || n.blocked || n.readOnly || n.archived || n.hidden || n.private || n.repoHidden
const ordinary=text=>typeof text==='string' && text.trim() && !text.includes('\0') && !/^\s*(?:\/|【后台浏览器)/.test(text)
export function prompt(text,images,files) {
  if (typeof text!=='string') return ''
  return text.trim() || (files?.length?'请查看并处理所附文件。':images?.length?'请查看附图。':'')
}
// Only a local pre-dispatch refusal can restore an item to normal FIFO delivery.
export class UnsupportedSteerAttachments extends Error {
  notSent=true
}
export function checkAttachments(node,{worker,steerImages},images,files) {
  // Device-level upload support alone cannot authorize an ACP image prompt.
  if (node.agent==='antigravity' && (files?.length || images?.length && steerImages!==true))
    throw new UnsupportedSteerAttachments('当前 Antigravity 轮次不支持这些附件插队，已完整保留待发')
  if ((images?.length || files?.length) && worker.steerAttachments!==true)
    throw new UnsupportedSteerAttachments('执行设备未声明支持附件插队，已保留正常待发。请更新目标设备的 Worker')
  if (files?.length && !worker.pasteFiles)
    throw new UnsupportedSteerAttachments('执行设备未确认支持文件附件，已保留待发，请更新 Worker')
  if (images?.length && !worker.pasteImages)
    throw new UnsupportedSteerAttachments('执行设备未确认支持图片，已保留待发，请更新 Worker')
}
function direct(n) {
  try { return ['codex','antigravity'].includes(n.agent) && runtimeOf(n)==='direct' } catch { return false }
}

// An interrupted turn may start an explicitly requested new message, never a steer.
export function stoppedQueueSession(node,live) {
  if (!isDirectSid(node.orcaSessionId) || !direct(node) || live?.state!=='interrupted' ||
      live.orcaSessionId!==node.orcaSessionId || !direct(live) || live.agent!==node.agent ||
      node.launchedAgent && node.launchedAgent!==node.agent || node.queueFailure ||
      node.planId || node.handoffFrom || node.executionTarget || node.executionAttempt) return false
  return ![node,live].some(row=>pending(row,row===node) || row.recovery || row.active ||
    row.steerTurnId || row.busy || row.working || row.running || row.dispatching || row.launching ||
    row.hasPendingDispatch || row.executionPending || row.executionUnconfirmed)
}

export function liveTurn(node,live,itemId) {
  const sid=node.orcaSessionId
  if (!isDirectSid(sid) || !direct(node) || pending(node) || node.kind==='resource' ||
      node.planId || node.parentPlanId || node.handoffFrom || node.executionTarget || node.executionAttempt ||
      node.recovery || node.queueFailure || node.launchedAgent && node.launchedAgent!==node.agent) return
  if (node.messageQueue?.some(q=>q.id!==itemId && (q.sendError ||
      q.expectedSessionId!==undefined && q.expectedSessionId!==sid))) return
  if (live?.orcaSessionId===sid && live.state==='working' && live.agent===node.agent &&
      direct(live) && !pending(live) && turnId(live.steerTurnId)) return live.steerTurnId
}

export function steerPolicy(proof,queueSession) {
  function queueTurn(node,item,input) {
    const pinned=input.expectedTurnId!==undefined
    if (!pinned && (!direct(node) || !node.orcaSessionId)) return
    const live=proof(node)
    // Do not mark a waiting or paused busy item as failed just by clicking
    // an obsolete desktop button. Recheck idle evidence again at claim.
    const idle=!pinned && !live && queueSession(node,true)
    if (idle) {
      if (idle.live?.state==='interrupted' && (input.expectedSessionId!==node.orcaSessionId ||
          input.expectedQueueRevision!==(node.queueRevision ?? 0) || item.expectedSessionId!==node.orcaSessionId ||
          item.sendError || item.deliveryState || node.messageQueue.some(q=>q.sendError))) refuse(node)
      return
    }
    // Only Codex has legacy clients without pins. Antigravity must bind
    // the displayed queue revision and turn before the queue is marked.
    if (node.agent==='antigravity' && (!pinned || !Number.isSafeInteger(input.expectedQueueRevision) ||
        input.expectedQueueRevision<0 || input.expectedQueueRevision!==(node.queueRevision ?? 0))) refuse(node)
    const instruction=prompt(item.text,item.imageMeta,item.fileMeta)
    if (!live || (pinned ? input.expectedSessionId!==node.orcaSessionId || input.expectedTurnId!==live.turn :
        input.expectedQueueRevision!==undefined) || item.sendError || item.dispatchedBy ||
        item.workflow || item.questionRelay || item.subagentLaunch || item.targetWorkDir || item.answerQuestion ||
        item.questionId!=null || item.role && item.role!=='user' || item.kind && item.kind!=='message' ||
        item.images?.length || item.files?.length || item.expectedSessionId!==node.orcaSessionId) refuse(node)
    if (input.images?.length || input.files?.length ||
        (item.imageMeta?.length || item.fileMeta?.length) && item.expectedHost!==live.worker.id) refuse(node)
    checkAttachments(node,live,item.imageMeta,item.fileMeta)
    if (!ordinary(instruction)) refuse(node)
    return live.turn
  }

  function prepare(node,input,queueId) {
    const pinned=input.expectedTurnId!==undefined
    if (!pinned) {
      if (!input.steer || input.answerQuestion || queueId) return
      // An idle delegated Antigravity follow-up uses the existing delivery
      // path. A delegate may never write to a busy provider turn.
      if (input.dispatchedBy && node.agent==='antigravity' && queueSession(node)) return
      if (mobileRequest(input.requestId)) refuse(node)
      if (!direct(node) || node.agent==='codex' && input.promptOverride?.trim()==='/goal pause') return
      if (node.agent==='antigravity') refuse(node)
    }
    const sid=node.orcaSessionId
    const live=proof(node,queueId)
    const instruction=prompt(input.promptOverride,input.images,input.files)
    if (!live || input.steer!==true || input.answerQuestion || input.questionId!=null ||
        input.forceNewLaunch || input.targetWorkDir || input.workflow || input.questionRelay || input.subagentLaunch ||
        input.dispatchedBy || !queueId && (input.files?.length || input.images?.length) || !ordinary(instruction) ||
        !valid(input.requestId ?? queueId) || pinned && (input.expectedTurnId!==live.turn ||
        input.expectedSessionId!==sid)) refuse(node)
    checkAttachments(node,live,input.images,input.files)
    return {...live,instruction}
  }

  function confirm(payload,result,workerId) {
    if (result?.workerId!==workerId || result.orcaSessionId!==payload.node.orcaSessionId ||
        result.mode!=='steered' || result.delivery!=='confirmed' || result.notSent || result.delivered===false ||
        result.agent!==undefined && result.agent!==payload.node.agent ||
        result.expectedTurnId!==undefined && result.expectedTurnId!==payload.expectedTurnId)
      throw Error('未确认本轮插队，请先核对原会话')
  }
  return {queueTurn,prepare,confirm}
}

export function steerPayload(input,steer,node,itemId) {
  return {steer:true,expectedTurnId:steer.turn,requestId:input.requestId ?? itemId,
    ...(input.images?.length && {images:input.images}),
    ...(input.files?.length && {files:input.files}),
    node:{id:node.id,orcaSessionId:node.orcaSessionId,agent:node.agent,runtime:'direct',prompt:steer.instruction}}
}
