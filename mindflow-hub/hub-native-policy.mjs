import {isDirectSid,runtimeOf} from './direct-worker.mjs'

const explicit=id=>id && !['auto','local'].includes(id)
const refuse=message=>{throw Object.assign(Error(message),{notSent:true})}
const legacy='已停用 Orca，原会话和队列已保留，请在空闲时选择原生执行设备接手'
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
  function requireOnline(worker,id) {
    if (nativeOnly && !worker) refuse((id===defaultWorker?'默认':'目标')+'执行设备「'+id+'」离线，请恢复连接或明确选择其他设备')
  }
  return {host,create,empty,plan,before,wire,guardQueue,requireOnline}
}
