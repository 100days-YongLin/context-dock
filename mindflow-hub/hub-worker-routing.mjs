import {stoppedQueueSession} from './direct-steer-policy.mjs'
import {turnGuard} from './hub-steer.mjs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {refreshWorkers} from './direct-models.mjs'
import {buildTaskHandoff,resolveSessionOwnerHost} from './handoff.mjs'
import {wouldCreateCycle,dispatchSource} from './parents.mjs'
import {isCodexThread,requireManaged} from './codex-native.mjs'
import {isDirectSid,runtimeOf} from './direct-worker.mjs'
import {taskScope} from './hub-access.mjs'

const refuse=message=>Object.assign(Error(message),{notSent:true})

// Transport can stay busy for a 30s attachment download. A poll or job
// receipt proves reachability, never that a previously idle session is idle.
const WORKER_ONLINE_TTL_MS = 35000
export const freshHeartbeat=w=>w && Date.now()-w.heartbeatAt<15000
export const openPoll=res=>res && !res.writableEnded && !res.destroyed && res.socket?.writable && !res.socket.destroyed

export function isWorkerOnline(w) {
  return Boolean(w && (openPoll(w.pollRes) || Date.now()-w.lastSeenAt<WORKER_ONLINE_TTL_MS))
}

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
    if (['runNode','stopNode','feishuRunnerOnly'].includes(job.type)) pendingMutations++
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

const queueCheck=Symbol('bound queue guard')
export function hubRouting({nativeOnly=false,guardWire,restrict,workers,online,read,dispatch,pendingJobs,submit,freshHeartbeat,catalogChanged}) {
  const loading=new Set()
  // receiveHeartbeat may keep agents from an older report or replace a
  // stale row with an optimistic launch. Neither is fresh idle evidence.
  function observeQueue(worker,agents) {
    const previous=worker.queueRows
    const rows=worker.queueRows=new Map()
    for (const row of Array.isArray(agents)?agents:[]) {
      const sid=row?.orcaSessionId
      if (!sid) continue
      const stamp=Number(row.lastActivityAt || row.updatedAt) || 0
      const prior=previous?.get(sid)?.stamp || 0
      const stale=stamp>0 && stamp<prior
      rows.set(sid,{stamp:Math.max(stamp,prior),state:row.state,live:rows.has(sid) || stale?null:row})
    }
  }
  function queueSession(node,allowStopped=false,{resumeOnly=false}={}) {
    const sid=node.orcaSessionId
    const hosts=new Set([node.sessionHost,node.launchedHost,node.host].filter(h=>h && !['auto','local'].includes(h)))
    if (!sid || hosts.size!==1) return
    const target=workers.get([...hosts][0])
    if (!target || !online(target) || !freshHeartbeat(target)) return
    const row=target.queueRows?.get(sid),live=row?.live
    if (!live || !target.agents.includes(live) || row.state!==live.state || (!['done','idle','failed'].includes(live.state) &&
        !(allowStopped && stoppedQueueSession(node,live)) && !(resumeOnly && live.state==='working')) ||
        live.sessionOccupied || live.hasPendingQuestion || live.pendingQuestion || live.pendingQuestionKey ||
        live.hasPendingQueue || live.journal?.hasPendingQueue || live.hasPendingApproval || live.pendingApproval ||
        live.busy || live.working || live.running || live.dispatching || live.launching || live.archived ||
        (live.agent && (node.launchedAgent || node.agent) && live.agent!==(node.launchedAgent || node.agent))) return
    try {
      owner(sid,target.id)
      if (runtimeOf(node)!==runtimeOf(live)) return
      if (runtimeOf(node)==='direct' ? !target.directEngines?.[node.agent] : target.orcaAvailable===false) return
    } catch { return }
    return {target,live}
  }
  // Retain the pin through catalog refresh, retries and poll/heartbeat claim.
  // Symbol keys survive object spread but never cross the worker wire.
  function guardQueue(payload,pageId,node,itemId,steer=false) {
    const bound=(current,worker)=>{
      const item=current?.messageQueue?.find(q=>q.id===itemId)
      return item && (item.expectedHost===undefined || item.expectedHost===worker.id) &&
        item.expectedSessionId===(current.orcaSessionId ?? '')
    }
    const initial=node.orcaSessionId && queueSession(node,true)
    const stopStamp=live=>live?.state==='interrupted' && (live.lastActivityAt || live.updatedAt || 'interrupted')
    const sameStop=proof=>stopStamp(initial?.live)===stopStamp(proof?.live)
    if (!node.orcaSessionId || steer) {
      const idleDirect=steer && isDirectSid(node.orcaSessionId)
      // Explicit sendNow may override pause, never a changed binding.
      payload[queueCheck]=worker=>{
        const current=read(false).pages.find(p=>p.id===pageId)?.nodes.find(n=>n.id===node.id)
        const proof=idleDirect && current && queueSession(current,true)
        if (!bound(current,worker) || current.sessionBlocked || current.orcaSessionId!==node.orcaSessionId ||
            current.host!==node.host || current.launchedHost!==node.launchedHost ||
            (idleDirect && (proof?.target!==worker || !sameStop(proof))) ||
            (!steer && (current.queuePaused || current.messageQueue?.[0]?.id!==itemId || !freshHeartbeat(worker))))
          throw Object.assign(refuse('待发会话已变化，请刷新'),{sessionBusy:true})
      }
      return
    }
    const failure=live=>live?.state==='failed' && (live.failureKey || live.lastError || 'failed')
    const expectedFailure=failure(initial?.live)
    payload[queueCheck]=worker=>{
      const current=read(false).pages.find(p=>p.id===pageId)?.nodes.find(n=>n.id===node.id)
      const proof=current && queueSession(current,true)
      if (!sameStop(proof) || !initial || initial.target!==worker || proof?.target!==worker || !bound(current,worker) ||
          current.orcaSessionId!==node.orcaSessionId || current.queuePaused || current.sessionBlocked ||
          current.messageQueue?.[0]?.id!==itemId || failure(proof.live)!==expectedFailure)
        throw Object.assign(refuse('待发会话状态已变化，等待最新心跳'),{sessionBusy:true})
    }
  }
  function guardDelegation(payload,pageId,node,source) {
    const prior=payload[queueCheck]
    payload[queueCheck]=worker=>{
      prior?.(worker)
      const page=read(false).pages.find(p=>p.id===pageId)
      const current=page?.nodes.find(n=>n.id===node.id)
      if (!current || current.orcaSessionId!==node.orcaSessionId ||
          current.host!==node.host || current.launchedHost!==node.launchedHost ||
          current.sessionHost!==node.sessionHost) throw refuse('委派目标已变化，请刷新')
      try { dispatchSource(page,current,source) }
      catch { throw refuse('派发上级或会话已变更，请刷新') }
    }
  }
  function checkQueue(payload,worker) {
    payload?.[queueCheck]?.(worker)
    payload?.[turnGuard]?.(worker)
  }
  function guardRetry(host,payload,signal) {
    const {node}=payload
    const prior=payload[queueCheck]
    payload[queueCheck]=worker=>{
      prior?.(worker)
      const group=read(false).pages.flatMap(p=>p.nodes).filter(n=>n.orcaSessionId===node.orcaSessionId)
      const current=group[0]
      const proof=current && queueSession(current)
      if (signal.aborted || worker.id!==host || group.length!==1 || proof?.target!==worker ||
          proof.live.state==='failed' || current.sessionBlocked || current.queuePaused ||
          current.messageQueue?.length || current.queueFailure || current.readOnly ||
          ['id','agent','model','host','effort','queueRevision','sessionReviewed'].some(k=>current[k]!==node[k]))
        throw Object.assign(refuse('原会话状态已变化，取消补试'),{sessionBusy:true})
    }
  }

  function queueDrain({disabled,messageQueue,taskWorker,locked}) {
    let draining=false
    return async function drainMessageQueues() {
      if (disabled || draining) return
      draining=true
      try {
        let state=read(false)
        const sent=new Set()
        for (const page of state.pages) for (const row of page.nodes) {
          if (!Array.isArray(row.messageQueue) || !row.messageQueue.length) continue
          const node=state.pages.find(p=>p.id===page.id)?.nodes.find(n=>n.id===row.id)
          if (!node || node.planId || node.queuePaused || node.sessionBlocked || node.readOnly || isCodexThread(node)) continue
          // Never reinterpret an old queue as a new native launch on upgrade.
          if (nativeOnly && (node.executionTarget || node.executionAttempt ||
              (node.orcaSessionId ? !isDirectSid(node.orcaSessionId) || node.runtime==='orca' : node.runtime!=='direct'))) continue
          const sid=node.orcaSessionId,head=node.messageQueue?.[0]
          if (!head || sent.has(sid) || locked(page.id+'::'+node.id,sid)) continue
          const input={pageId:page.id,nodeId:node.id,itemId:head.id}
          if (sid) {
            const proof=queueSession(node,true)
            if (!proof) continue
            if (node.messageQueue.some(item=>item.dispatchedBy) && messageQueue.reconcile(input,proof.live)) {
              state=read(false)
              continue
            }
            if (head.sendError || messageQueue.guardFailure(input,node,proof.live)) continue
            sent.add(sid)
          } else {
            if (head.sendError) continue
            const target=taskWorker(node.host)
            if (!freshHeartbeat(target)) continue
            if (runtimeOf(node)==='direct' ? !target.directEngines?.[node.agent] : target.orcaAvailable===false) continue
          }
          try { await messageQueue.deliver(input) }
          catch { console.warn('MindFlow queue auto-send failed; inspect the original queue') }
          // Another worker, user action or receipt may have changed the next
          // binding, pause or queue head while awaiting the previous result.
          state=read(false)
        }
      } finally { draining=false }
    }
  }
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
  async function mobileSeen(host,sid,id) {
    const worker=workers.get(host)
    owner(sid,host)
    if (!freshHeartbeat(worker)) return
    // Pre-probe Workers deduplicate the original mobile ID atomically in
    // directSend. Do not translate it to the queue ID on those installations.
    if (!worker.mobileReceiptProbe) return false
    const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
    const directKey=digest(['direct',id])
    const proof={directKey,id:digest([sid,directKey])}
    const result=await dispatch(host,'verifyDelivery',{orcaSessionId:sid,proof,mobileProbe:true},5000,true)
    owner(sid,host)
    if (result?.orcaSessionId===sid && result.proofId===proof.id) return result.mobileSeen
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
      if (!nativeOnly && !job.type.startsWith('direct:') && !job.payload?.[queueCheck] && !job.payload?.[taskScope]) return true
      const pending=pendingJobs.get(job.jobId)
      if (!pending) return false
      try {
        guardWire?.(job)
        checkQueue(job.payload,worker)
        restrict?.(job,worker)
        if (job.payload?.taskHandoff) verifyTarget(job.payload.pageId,job.payload.node,worker)
        return true
      } catch (error) {
        clearTimeout(pending.timer)
        pendingJobs.delete(job.jobId)
        pending.reject(error)
        return false
      }
    })
  }
  const refreshCatalog=input=>refreshWorkers(input,workers,online,submit,catalogChanged)
  const refreshing=new Map(),waiting=new Map()
  const keyOf=(host,id,plan)=>JSON.stringify([host,id,plan])
  function catalog(worker,{agent,model,effort}) {
    if (!online(worker) || !worker.refreshDirect || !worker.directEngines?.[agent] ||
        (!effort && (!model || model==='default')) || worker.directStatus?.[agent]!=='unknown' ||
        worker.directModels?.[agent]?.length) return
    if (!refreshing.has(worker)) {
      refreshing.set(worker,refreshCatalog({host:worker.id})
        .finally(()=>refreshing.delete(worker)))
    }
    return refreshing.get(worker)
  }
  function warm(worker,payload) {
    const {node,planId,answerQuestion}=payload
    if (answerQuestion || payload.expectedTurnId!==undefined || runtimeOf(node)!=='direct') return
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
  function cancelQueuedRun(host,nodeId,planId,pageId) {
    if (waiting.delete(keyOf(host,nodeId,planId))) return true
    const queue=workers.get(host)?.queue
    const index=queue?.findIndex(job=>['runNode','direct:steer','direct:runNode','direct:handoff','direct:command','direct:restricted','direct:snapshot'].includes(job.type) &&
      job.payload.node.id===nodeId && job.payload.planId===planId &&
      (pageId ? !job.payload[taskScope] || job.payload[taskScope].pageId===pageId : job.type!=='direct:steer'))
    if (!(index>=0)) return false
    const [job]=queue.splice(index,1)
    const pending=pendingJobs.get(job.jobId)
    clearTimeout(pending.timer)
    pendingJobs.delete(job.jobId)
    pending.reject(Object.assign(Error('已取消派发'),{notSent:true}))
    return true
  }
  return {pin,check,load,owner,claim,result,mobileSeen,refreshCatalog,warm,warmPlan,observeQueue,queueSession,queueDrain,guardQueue,guardDelegation,checkQueue,guardRetry,
    cancelQueuedRun,cancel:key=>loading.delete(key)}
}

export function directMessageBinding(type,payload) {
  if (type!=='runNode' || !payload[taskScope] || runtimeOf(payload.node)!=='direct' ||
      payload.answerQuestion || payload.command || payload.expectedTurnId) return
  const {orcaSessionId:sid,agent}=payload.node
  return {sid,agent,fresh:!sid || payload.forceNewLaunch || payload.modelChanged,
    handoff:!sid && !!payload.taskHandoff}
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
  // Ordinary direct messages resume exactly one SID. Older Workers may omit
  // mode and agent, but a syntactically valid SID alone is not a receipt.
  if (pending.directMessage && !pending.launch) {
    const {sid,agent,fresh,handoff}=pending.directMessage,r=body.result
    // Legacy direct:handoff acknowledges the first launch with the pinned
    // Worker and newly allocated session only. Never accept this for a resume.
    const legacy=handoff && r?.workerId===id && r.delivery===undefined && r.mode===undefined
    // Earlier connectors omit the envelope flag on a successful confirmed result.
    const success=body.ok===true || (body.ok===undefined && r?.workerId===id && r.delivery==='confirmed')
    const inconsistent=body.ok===false
      ? r?.notSent && (r.delivery || r.mode || r.delivered || r.accepted || r.queued || r.deliveryProof || r.receipt || r.requestSent || r.orcaSessionId)
      : !success || body.error || !isDirectSid(r?.orcaSessionId) || r.ok===false || r.error || r.returned ||
        (fresh ? r.orcaSessionId===sid : r.orcaSessionId!==sid) ||
        (!legacy && r.delivery!=='confirmed') || r.notSent || r.delivered===false || r.accepted===false || r.queued ||
        (r.agent!==undefined && r.agent!==agent) || (r.mode!==undefined && r.mode!==(fresh?'launched':'sent'))
    if (inconsistent) return pending.reject(Error('直连回执矛盾或缺失，结果未知，请核对原会话'))
  }
  // A fresh local launch must never be retried on a contradictory receipt.
  // Older direct Workers omit the engine; check it when supplied.
  if (pending.launch) {
    const r=body.result,launch=pending.launch
    const inconsistent=body.ok===true
      ? !r || body.error || r.notSent || r.delivered===false || r.remappedWorkDir ||
        r.delivery!=='confirmed' || r.execWorkDir!==launch.workDir ||
        (r.mode!==undefined && r.mode!=='launched') ||
        (r.agent!==undefined && r.agent!==launch.agent) ||
        (r.launchedEffort!==undefined && r.launchedEffort!==(launch.effort || ''))
      : body.ok!==false || r?.notSent && (r.orcaSessionId || r.delivery || r.mode || r.delivered)
    if (inconsistent) return pending.reject(Error('新线程回执矛盾，请核对原会话和执行设备'))
  }
  if (pending.steer && (body.ok!==true && body.ok!==false ||
      body.ok && (body.result?.notSent || body.result?.delivered===false || body.error) ||
      !body.ok && body.result?.notSent && (body.result.delivery || body.result.mode || body.result.delivered)))
    return pending.reject(Error('插队回执矛盾，结果未知，请核对原会话'))
  if (pending.type==='feishuRunnerOnly' && (body.ok!==true || body.error))
    return pending.reject(Error('Runner 专用任务未确认'))
  if (body.ok===false) {
    const err=String(body.error || '算力节点执行失败')
    // Older workers return Node's execFile error, including the complete prompt.
    const unsafe=/command failed|--prompt|orca agent|orca_session_id:|【当前节点任务/i.test(err)
    const message=unsafe?'Orca 命令失败，请核对目标设备的模型和项目目录，检查会话后再重试':err.slice(0,220)
    pending.reject(Object.assign(Error('「'+pending.label+'」'+message),{notSent:body.result?.notSent===true,
      ...(pending.type==='runNode' && !pending.directRun && body.workerId===id && body.result?.notSent===true &&
        Object.keys(body.result).every(k=>['notSent','retryStamp','sessionBusy'].includes(k)) &&
        typeof body.result.retryStamp==='string' && /^[a-f0-9]{64}$/.test(body.result.retryStamp) &&
        {code:'runtime_unavailable',retryStamp:body.result.retryStamp}),
      failureKey:body.result?.failureKey,proofFailure:body.result?.proofFailure,
      deliveryProof:body.workerId===id?body.result?.deliveryProof:undefined,sessionBusy:body.result?.sessionBusy===true}))
  } else if (pending.directRun && !isDirectSid(body.result?.orcaSessionId))
    pending.reject(Error('直连回执无效，请核对原会话'))
  else pending.resolve(body.result)
}
