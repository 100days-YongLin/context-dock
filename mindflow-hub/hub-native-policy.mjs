import {canReviewHistoricalCheck} from './direct-delivery-proof.mjs'
import {requireManaged} from './codex-native.mjs'
import {reviewSession} from './delivery.mjs'
import {idle,owner} from './hub-projects.mjs'
import {isDirectSid,runtimeOf} from './direct-worker.mjs'

const explicit=id=>id && !['auto','local'].includes(id)
const refuse=message=>{throw Object.assign(Error(message),{notSent:true})}
const legacy='已停用 Orca，原会话和队列已保留，请在空闲时选择原生执行设备接手'
const reviewFields=new Set(['pageId','nodeId','op','expectedSessionId','expectedQueueRevision','reviewed'])
const sessionJobs=new Set(['readChat','readImage','readTaskFile','verifyDelivery','stopNode'])

export function hubNativePolicy(nativeOnly,defaultWorker) {
  if (nativeOnly && (!explicit(defaultWorker) || typeof defaultWorker!=='string' ||
      !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(defaultWorker))) throw Error('请指定有效的默认执行设备')
  const host=id=>explicit(id)?id:defaultWorker
  function create(input) {
    if (!nativeOnly) return input
    if (input.runtime!==undefined && input.runtime!=='direct') refuse(legacy)
    return {...input,runtime:'direct',host:host(input.host)}
  }

  // Never retarget a bound thread or reinterpret a persisted queue as a
  // first launch. Empty legacy cards acquire native settings on explicit use.
  function empty(n) {
    if (!nativeOnly || n.orcaSessionId || n.planId || n.readOnly || n.executionTarget ||
        n.sessionBlocked || n.executionAttempt || n.recovery || n.launchedHost ||
        n.queuePaused || n.messageQueue?.length || n.hasPendingQuestion || n.pendingQuestion ||
        n.pendingApproval || n.kind==='resource') return n
    if (runtimeOf(n)==='direct') return explicit(n.host)?n:{...n,host:defaultWorker}
    return {...n,runtime:'direct',host:host(n.host),agent:'codex',model:'default',effort:''}
  }
  function plan(input) {
    if (!nativeOnly || !['save','generate'].includes(input.op) || !Array.isArray(input.plan?.steps)) return input
    if (input.implementRuntime!==undefined && input.implementRuntime!=='direct') refuse(legacy)
    const steps=input.plan.steps.map(step=>{
      if (step.kind==='human') return step
      const next=create(step)
      return {...next,model:next.model || 'codex::default'}
    })
    return {...input,plan:{...input.plan,steps}}
  }
  function before(type,payload) {
    if (!nativeOnly) return
    if (type==='runNode') {
      if (!payload.node || runtimeOf(payload.node)!=='direct' || payload.chatHandoff) refuse(legacy)
    } else if (type==='focusNative' || type==='renameOrca' ||
        (sessionJobs.has(type) && !isDirectSid(payload.orcaSessionId) &&
          !(type==='stopNode' && !payload.orcaSessionId && payload.nodeId))) refuse(legacy)
  }
  function wire(job) {
    if (nativeOnly && (job.type==='runNode' || sessionJobs.has(job.type) ||
        job.type==='focusNative' || job.type==='renameOrca')) refuse(legacy)
  }
  function guardQueue(node) {
    if (nativeOnly && node && (runtimeOf(node)!=='direct' || node.executionTarget)) refuse(legacy)
  }
  // This is an acknowledgement only. Never put an archived SID through the
  // dispatch queue, or carry a failed-turn retry permission into a new thread.
  function reviewHistory(state,input,busy) {
    requireManaged(input)
    const pages=state.pages.filter(p=>p.id===input.pageId)
    const matches=pages[0]?.nodes.filter(n=>n.id===input.nodeId)
    const node=matches?.[0],sid=node?.orcaSessionId
    if (!nativeOnly || input.op!=='resume' || input.reviewed!==true ||
        Object.keys(input).some(key=>!reviewFields.has(key)) ||
        ![input.pageId,input.nodeId].every(id=>typeof id==='string' && id.trim()) ||
        pages.length!==1 || matches?.length!==1 || typeof sid!=='string' || !sid.trim() ||
        input.expectedSessionId!==sid || runtimeOf(node)!=='orca' ||
        state.pages.flatMap(p=>p.nodes).filter(n=>n.orcaSessionId===sid).length!==1)
      refuse('请刷新并重新核对历史会话')
    requireManaged(node)
    const revision=input.expectedQueueRevision
    if (!Number.isSafeInteger(revision) || revision<0 || revision===Number.MAX_SAFE_INTEGER ||
        revision!==(node.queueRevision ?? 0))
      refuse('待发队列已变化，请刷新')
    if (node.kind==='resource' || node.readOnly || node.planId || node.parentPlanId || node.executionTarget ||
        node.executionAttempt || node.executionUnconfirmed || node.handoffFrom || node.sessionBlocked!==true || node.queuePaused!==true ||
        node.queueFailure || node.queueResumeKey || !canReviewHistoricalCheck(state,node,owner(node)) ||
        (node.messageQueue!==undefined && (!Array.isArray(node.messageQueue) || node.messageQueue.length)) ||
        (node.recovery && !(node.recovery.reason==='receipt' && node.recovery.state==='failed')) ||
        !idle({...node,state:node.liveState || node.state || 'idle'}) || busy(sid))
      refuse('请先核对历史会话、待发队列和送达状态')
    reviewSession(state,node,input)
    delete node.queueResumeKey
    return state
  }
  function requireOnline(worker,id) {
    if (nativeOnly && !worker) refuse((id===defaultWorker?'默认':'目标')+'执行设备「'+id+'」离线，请恢复连接或明确选择其他设备')
  }
  return {host,create,empty,plan,before,wire,guardQueue,reviewHistory,requireOnline}
}
