import {isDirectSid,runtimeOf} from './direct-worker.mjs'
import {mobileRequest} from './direct-mobile-images.mjs'
import {taskScope} from './hub-access.mjs'

// The Worker issues a random UUID per live lease, never a provider turn ID.
const turnId=id=>typeof id==='string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)
const valid=id=>typeof id==='string' && id.length>0 && id.length<=512 && id.trim()===id && !/[\p{C}\p{Zl}\p{Zp}]/u.test(id)
const refuse=()=>{throw Object.assign(Error('无法确认当前 Codex 轮次，请刷新后核对任务、提问和队列'),{notSent:true})}
const pending=n=>n.hasPendingQuestion || n.pendingQuestion || n.pendingQuestionKey || n.hasPendingApproval ||
  n.pendingApproval || n.hasPendingQueue || n.journal?.hasPendingQueue || n.queuePaused || n.sessionBlocked ||
  n.sessionOccupied || n.blocked || n.readOnly || n.archived || n.hidden || n.private || n.repoHidden
const ordinary=text=>typeof text==='string' && text.trim() && !text.includes('\0') && !/^\s*(?:\/|【后台浏览器)/.test(text)
function codex(n) {
  try { return n.agent==='codex' && runtimeOf(n)==='direct' } catch { return false }
}

// A turn handle exists only in a fresh, unique Worker heartbeat. Never use
// saved progress, an optimistic launch or a PC-supplied node field as proof.
export function hubSteer({workers,fresh,owner,queueSession,read}) {
  function proof(node,itemId) {
    const sid=node.orcaSessionId
    if (!isDirectSid(sid) || !codex(node) || pending(node) || node.kind==='resource' ||
        node.planId || node.parentPlanId || node.handoffFrom || node.executionTarget || node.executionAttempt ||
        node.recovery || node.queueFailure || node.launchedAgent && node.launchedAgent!=='codex') return
    if (node.messageQueue?.some(q=>q.id!==itemId && (q.sendError ||
        q.expectedSessionId!==undefined && q.expectedSessionId!==sid))) return
    const hosts=new Set([node.sessionHost,node.launchedHost,node.host].filter(h=>h && !['auto','local'].includes(h)))
    if (hosts.size!==1) return
    const worker=workers.get([...hosts][0])
    if (!worker || !fresh(worker) || !worker.directEngines?.codex) return
    const row=worker.queueRows?.get(sid),live=row?.live
    if (!live || !worker.agents.includes(live) || row.state!=='working' || live.state!=='working' ||
        !codex(live) || pending(live) || !turnId(live.steerTurnId)) return
    try { owner(sid,worker.id) } catch { return }
    return {worker,turn:live.steerTurnId}
  }

  function queueTurn(node,item,input) {
    const pinned=input.expectedTurnId!==undefined
    if (!pinned && (!codex(node) || !node.orcaSessionId)) return
    const live=proof(node)
    // Do not mark a waiting or paused busy item as failed just by clicking
    // an obsolete desktop button. Recheck idle evidence again at claim.
    if (!pinned && !live && queueSession(node)) return
    // Old desktop clients do not have a turn field. Bind their busy sendNow
    // here; a revision-bearing phone request must present the displayed turn.
    if (!live || (pinned ? input.expectedSessionId!==node.orcaSessionId || input.expectedTurnId!==live.turn :
        input.expectedQueueRevision!==undefined) || !ordinary(item.text) || item.sendError || item.dispatchedBy ||
        item.workflow || item.questionRelay || item.subagentLaunch || item.targetWorkDir || item.answerQuestion ||
        item.questionId!=null || item.role && item.role!=='user' || item.kind && item.kind!=='message' ||
        item.images?.length || item.files?.length || item.expectedSessionId!==node.orcaSessionId ||
        item.imageMeta?.length || item.fileMeta?.length) refuse()
    return live.turn
  }

  function prepare(node,input,queueId) {
    const pinned=input.expectedTurnId!==undefined
    if (!pinned) {
      if (!input.steer || input.answerQuestion || queueId) return
      if (mobileRequest(input.requestId)) refuse()
      if (!codex(node) || input.promptOverride?.trim()==='/goal pause') return
    }
    const sid=node.orcaSessionId
    const live=proof(node,queueId)
    if (!live || input.steer!==true || input.answerQuestion || input.questionId!=null ||
        input.forceNewLaunch || input.targetWorkDir || input.workflow || input.questionRelay || input.subagentLaunch ||
        input.dispatchedBy || input.files?.length || input.images?.length || !ordinary(input.promptOverride) ||
        !valid(input.requestId ?? queueId) || pinned && (input.expectedTurnId!==live.turn ||
        input.expectedSessionId!==sid)) refuse()
    return live
  }

  function bind(payload,pageId,node,itemId) {
    const sid=node.orcaSessionId,turn=payload.expectedTurnId
    const check=worker=>{
      const current=read(false).pages.find(p=>p.id===pageId)?.nodes.find(n=>n.id===node.id)
      const live=current && proof(current,itemId)
      if (!live || live.worker!==worker || live.turn!==turn || current.orcaSessionId!==sid ||
          itemId && (current.queueRevision!==node.queueRevision ||
            !current.messageQueue?.some(q=>q.id===itemId && q.expectedSessionId===sid &&
              (!q.expectedHost || q.expectedHost===worker.id) && q.text.trim()===payload.node.prompt))) refuse()
    }
    payload[turnGuard]=check
    payload[taskScope]={pageId,nodeId:node.id,expectedSessionId:sid,queueId:itemId}
  }
  return {proof,queueTurn,prepare,bind}
}

export const turnGuard=Symbol('live Codex turn')
