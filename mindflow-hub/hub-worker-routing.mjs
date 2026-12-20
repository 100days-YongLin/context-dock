import path from 'node:path'
import {refreshWorkers} from './direct-models.mjs'
import {buildTaskHandoff,resolveSessionOwnerHost} from './handoff.mjs'
import {wouldCreateCycle} from './parents.mjs'
import {requireManaged} from './codex-native.mjs'
import {isDirectSid,runtimeOf} from './direct-worker.mjs'

const refuse=message=>Object.assign(Error(message),{notSent:true})

export function reportedActivity(value) {
  const {executing,unacknowledged}=value || {}
  return [executing,unacknowledged].every(n=>Number.isSafeInteger(n) && n>=0)
    ? {executing,unacknowledged} : null
}

// Authenticated, read-only observation. A handed-out job may still be in
// transit. Missing or stale Worker counters must never be interpreted as zero.
export function workerActivity(res,worker,pendingJobs,dispatchHosts,read,online,fresh) {
  res.writeHead(worker?200:404,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'})
  if (!worker) return res.end(JSON.stringify({ok:false}))
  const queued=new Set(worker.queue.map(job=>job.jobId))
  let awaitingResult=0,pendingMutations=0
  for (const [id,job] of pendingJobs) if (job.target===worker) {
    if (!queued.has(id)) awaitingResult++
    if (job.type==='runNode' || job.type==='stopNode') pendingMutations++
  }
  const agents=worker.agents || []
  const live=new Map(agents.map(a=>[a.orcaSessionId,{_workerId:worker.id}]))
  const nodes=read(false).pages.flatMap(p=>p.nodes).filter(n=>n.kind!=='resource' &&
    resolveSessionOwnerHost(n,live)===worker.id)
  res.end(JSON.stringify({ok:true,online:online(worker),heartbeatAt:worker.heartbeatAt,
    unclaimed:queued.size,awaitingResult,pendingMutations,
    dispatching:[...dispatchHosts.values()].filter(id=>id===worker.id).length,
    activeAgents:agents.filter(a=>['working','running','waiting','blocked'].includes(a.state)).length,
    questions:agents.filter(a=>a.hasPendingQuestion).length,
    agentQueues:agents.filter(a=>a.hasPendingQueue || a.journal?.hasPendingQueue).length,
    messages:nodes.reduce((total,n)=>total+(n.messageQueue?.length || 0),0),
    paused:nodes.filter(n=>n.queuePaused).length,blocked:nodes.filter(n=>n.sessionBlocked).length,
    worker:fresh(worker)?worker.activity:null}))
}

export function sessionDir(agent) {
  const tree=String(agent?.worktreeId || '')
  const dir=tree.includes('::')?tree.slice(tree.indexOf('::')+2):''
  if (!isDirectSid(agent?.orcaSessionId)) return tree.split('::')[1] || agent?.folderPath || ''
  return [agent.folderPath,agent.cwd,dir].find(value=>typeof value==='string' && path.isAbsolute(value)) || ''
}

export function directBinding(node,live,owner) {
  if (!isDirectSid(node.orcaSessionId)) return {}
  const host=live?._workerId
  const workDir=sessionDir(live)
  if (!host || !workDir || (node.host && !['auto','local',host].includes(node.host)) ||
      (node.agent && node.agent!==live.agent)) throw refuse('无法确认直连会话的原设备、引擎或工作目录，请刷新设备')
  owner(node.orcaSessionId,host)
  return {workDir,workDirHost:host,effort:live.effort || '',launchedEffort:live.effort || ''}
}

export function hubRouting({workers,online,read,dispatch,pendingJobs,submit}) {
  const loading=new Set()
  // A lost HTTP response may cause the same receipt to arrive again. Keep
  // only the job ID and owner, never the result, prompt or attachments.
  const acknowledged=new Map()
  function result(body) {
    const pending=pendingJobs.get(body.jobId)
    const now=Date.now()
    if (!pending) {
      const prior=acknowledged.get(body.jobId)
      return Boolean(prior && prior.until>now && prior.workerId===body.workerId &&
        (body.result?.workerId==null || body.result.workerId===prior.workerId))
    }
    const matched=pending.target.id===body.workerId &&
      (body.result?.workerId==null || body.result.workerId===body.workerId)
    settleWorkerResult(pendingJobs,body)
    if (matched && (pending.type==='runNode' || pending.type==='stopNode')) {
      acknowledged.set(body.jobId,{workerId:body.workerId,until:now+300000})
      while (acknowledged.size>512) acknowledged.delete(acknowledged.keys().next().value)
    }
    return matched
  }
  function owner(sid,host) {
    if (!sid || !host || ['auto','local'].includes(host) || !online(workers.get(host)))
      throw refuse('无法确认来源设备，请检查原会话设备是否在线')
    for (const worker of workers.values()) {
      if (worker.id!==host && online(worker) && worker.agents?.some(a=>a.orcaSessionId===sid))
        throw refuse('会话所属设备不一致，请核对原会话')
    }
  }
  function source(page,node,pin) {
    const parents=page?.nodes.filter(n=>n.id===pin?.nodeId)
    const parent=parents?.[0]
    if (!parent || !node || parents.length!==1 || node.planId || wouldCreateCycle(page.nodes,node.id,parent.id) ||
        typeof pin?.orcaSessionId!=='string' || !pin.orcaSessionId.trim() || parent.kind==='resource' || parent.planId ||
        parent.orcaSessionId!==pin.orcaSessionId || node.parentId!==parent.id ||
        node.id===parent.id || node.orcaSessionId || runtimeOf(node)!=='direct')
      throw refuse('接力来源已变化，请选择同一画布的直属父任务和原会话')
    requireManaged(parent)
    runtimeOf(parent)
    const host=resolveSessionOwnerHost(parent,new Map())
    if ((parent.launchedHost && !['auto','local',host].includes(parent.launchedHost)) ||
        (pin.host!==undefined && pin.host!==host)) throw refuse('接力来源设备已变化，请重新选择')
    owner(pin.orcaSessionId,host)
    return {...parent,sessionHost:host}
  }
  function pin(page,node,ref) {
    const parent=source(page,node,ref)
    return {nodeId:parent.id,orcaSessionId:parent.orcaSessionId,host:parent.sessionHost}
  }
  function check(node,input,instruction) {
    if (!node.handoffFrom) return
    if (input.answerQuestion || input.questionRelay || input.questionId!=null || input.workflow ||
        input.subagentLaunch || input.dispatchedBy || instruction.startsWith('/'))
      throw refuse('接力首发请发送普通指令，不能使用斜杠指令、答复或编排任务')
  }
  function verifyTarget(pageId,node,target,page) {
    const ref=node.handoffFrom
    const latest=read().pages.find(p=>p.id===pageId)
    const current=latest?.nodes.find(n=>n.id===node.id)
    if (!target?.taskHandoff || !online(target)) throw refuse('请确认目标设备在线并更新 Worker 以支持完整对话接力')
    if (!current || !ref?.host || (page && latest.workDir!==page.workDir) ||
        ['workDir','host','agent','model','effort'].some(k=>current[k]!==node[k]) ||
        ['nodeId','orcaSessionId','host'].some(k=>current.handoffFrom?.[k]!==ref[k]))
      throw refuse('接力目标已变化，请重新确认')
    return source(latest,current,ref)
  }
  async function load(key,page,node,target) {
    const ref=node.handoffFrom
    function verify() {
      if (!loading.has(key)) throw refuse('已取消接力')
      return verifyTarget(page.id,node,target,page)
    }
    loading.add(key)
    try {
      const history=await buildTaskHandoff(verify(),(orcaSessionId,cursor)=>{
        verify()
        return dispatch(ref.host,'readChat',{orcaSessionId,cursor},12000,true)
      })
      verify()
      return history
    } finally { loading.delete(key) }
  }
  // A replacement connector can register under the same id after enqueue.
  // Recheck before handing the transcript to a newly registered worker.
  function claim(worker) {
    return worker.queue.splice(0).filter(job=>{
      if (job.type!=='direct:handoff') return true
      const pending=pendingJobs.get(job.jobId)
      if (!pending) return false
      try {
        verifyTarget(job.payload.pageId,job.payload.node,worker)
        return true
      } catch (error) {
        clearTimeout(pending.timer)
        pendingJobs.delete(job.jobId)
        pending.reject(error)
        return false
      }
    })
  }
  const refreshing=new Map(),waiting=new Map()
  const keyOf=(host,id,plan)=>JSON.stringify([host,id,plan])
  function catalog(worker,{agent,model,effort}) {
    if (!online(worker) || !worker.refreshDirect || !worker.directEngines?.[agent] ||
        (!effort && (!model || model==='default')) || worker.directStatus?.[agent]!=='unknown' ||
        worker.directModels?.[agent]?.length) return
    if (!refreshing.has(worker)) {
      refreshing.set(worker,refreshWorkers({host:worker.id},workers,online,submit)
        .finally(()=>refreshing.delete(worker)))
    }
    return refreshing.get(worker)
  }
  function warm(worker,payload) {
    const {node,planId,answerQuestion}=payload
    if (answerQuestion || runtimeOf(node)!=='direct') return
    const refresh=catalog(worker,node)
    if (!refresh) return
    const key=keyOf(worker.id,node.id,planId)
    const token={}
    waiting.set(key,token)
    return refresh.then(()=>{
      if (waiting.get(key)!==token) throw refuse('已取消派发')
      if (payload.taskHandoff) verifyTarget(payload.pageId,node,worker)
    }).finally(()=>{if (waiting.get(key)===token) waiting.delete(key)})
  }
  async function warmPlan(plans,input) {
    const {op,id,stepId}=input
    if (!['start','generate','resume','retry'].includes(op)) return
    let steps
    if (op==='generate') {
      const planner=input.plan?.steps?.[0]
      if (!planner || input.plan.steps.length!==1 || planner.kind!=='plan') return
      steps=[planner,{...planner,runtime:input.implementRuntime ?? planner.runtime,
        model:input.implementModel || planner.model,effort:input.implementEffort}]
    } else {
      const plan=await plans.action({op:'get',id})
      if (plan.rev!==input.rev || plan.state!==({start:'draft',resume:'paused',retry:'running'})[op]) return
      steps=plan.steps.filter(s=>op==='start' || (op==='resume' ? s.state==='pending' : s.id===stepId && s.state==='failed'))
    }
    await Promise.all(steps.map(s=>{
      if (s.kind==='human' || s.runtime!=='direct' || typeof s.model!=='string') return
      const [agent,model]=s.model.split('::')
      return catalog(workers.get(s.host),{agent,model,effort:s.effort})
    }))
  }
  function cancelQueuedRun(host,nodeId,planId) {
    if (waiting.delete(keyOf(host,nodeId,planId))) return true
    const queue=workers.get(host)?.queue
    const index=queue?.findIndex(job=>['runNode','direct:runNode','direct:handoff','direct:command'].includes(job.type) &&
      job.payload.node.id===nodeId && job.payload.planId===planId)
    if (!(index>=0)) return false
    const [job]=queue.splice(index,1)
    const pending=pendingJobs.get(job.jobId)
    clearTimeout(pending.timer)
    pendingJobs.delete(job.jobId)
    pending.reject(Object.assign(Error('已取消派发'),{notSent:true}))
    return true
  }
  return {pin,check,load,owner,claim,result,warm,warmPlan,cancelQueuedRun,cancel:key=>loading.delete(key)}
}

export function settleWorkerResult(pendingJobs,body) {
  const pending=pendingJobs.get(body.jobId)
  if (!pending) return
  clearTimeout(pending.timer)
  pendingJobs.delete(body.jobId)
  const id=pending.target.id
  if ((pending.expectedWorker && body.workerId!==id) || (body.workerId!=null && body.workerId!==id) ||
      (body.result?.workerId!=null && body.result.workerId!==id))
    return pending.reject(Error('接力回执设备不匹配，结果未知，请核对原会话'))
  if (body.workerId===id) pending.target.lastSeenAt=Date.now()
  if (body.ok===false) {
    const err=String(body.error || '算力节点执行失败')
    // Older workers return Node's execFile error, including the complete prompt.
    const unsafe=/command failed|--prompt|orca agent|orca_session_id:|【当前节点任务/i.test(err)
    const message=unsafe?'Orca 命令失败，请核对目标设备的模型和项目目录，检查会话后再重试':err.slice(0,220)
    pending.reject(Object.assign(Error('「'+pending.label+'」'+message),{notSent:body.result?.notSent===true,
      failureKey:body.result?.failureKey,proofFailure:body.result?.proofFailure,
      deliveryProof:body.workerId===id?body.result?.deliveryProof:undefined,sessionBusy:body.result?.sessionBusy===true}))
  } else if (pending.directRun && !isDirectSid(body.result?.orcaSessionId))
    pending.reject(Error('直连回执无效，请核对原会话'))
  else pending.resolve(body.result)
}
