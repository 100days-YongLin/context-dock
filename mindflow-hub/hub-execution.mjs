import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {parentIds} from './parents.mjs'
import {requireManaged} from './codex-native.mjs'
import {isDirectSid} from './direct-store.mjs'
import {validateDirectModel} from './direct-models.mjs'
import {progressFor} from './hub-progress.mjs'
import {idle,owner,sourceOf} from './hub-projects.mjs'

const transferGuard=Symbol('project execution guard')
const fields=new Set(['pageId','nodeId','expectedSessionId','workerId','model','effort','backgroundBrowser','includeChildren'])
const fail=message=>{throw Object.assign(Error(message),{notSent:true})}
const text=(value,max=256)=>typeof value==='string' && value.length>0 && value.length<=max &&
  value.trim()===value && !/[\x00-\x1f\x7f]/.test(value)
function binding(state,input) {
  const pages=state.pages.filter(p=>p.id===input.pageId)
  const page=pages[0],matches=page?.nodes.filter(n=>n.id===input.nodeId)
  if (pages.length!==1 || matches?.length!==1 || matches[0].kind==='resource' ||
      (matches[0].orcaSessionId || '')!==input.expectedSessionId) fail('画布或会话已变化，请刷新')
  return {page,node:matches[0]}
}

function subtree(page,node,include) {
  if (!include) return [node]
  const ids=new Set([node.id]),all=[node]
  for (const id of ids) for (const child of page.nodes) {
    if (child.kind==='resource' || ids.has(child.id) || !parentIds(child).includes(id)) continue
    ids.add(child.id)
    all.push(child)
  }
  if (parentIds(node).some(id=>ids.has(id)) || all.slice(1).some(n=>parentIds(n).some(id=>!ids.has(id))))
    fail('子树包含外部共享任务或循环，请单独配置')
  return all
}

const switches=(n,id)=>!!n.orcaSessionId && (owner(n)!==id || !isDirectSid(n.orcaSessionId) || n.agent!=='codex')
const setting=n=>n.executionTarget || {workerId:owner(n),model:n.model || 'default',effort:n.effort || '',
  backgroundBrowser:n.backgroundBrowser===true}
const publicSetting=n=>{
  const {workerId,model,effort,backgroundBrowser}=setting(n)
  return {workerId,model,effort,backgroundBrowser}
}

export function hubExecution({workers,online,fresh,access,read,save,projects,changed,locked,dispatch,cancelQueuedRun}) {
  function checkIdle(state,page,n,ownLock=false) {
    requireManaged(n)
    const sid=n.orcaSessionId
    if (n.planId || n.parentPlanId || n.readOnly || n.handoffFrom || n.sessionBlocked || n.queuePaused ||
        n.queueFailure || n.messageQueue?.length || n.recovery || n.executionAttempt || n.hasPendingQuestion ||
        n.pendingQuestion || n.pendingApproval || ['running','sending'].includes(n.planStepState) ||
        (!ownLock && locked(page.id,n)) || projects.uploading(sourceOf(page,n)))
      fail('请先完成任务、处理提问或清空待发队列')
    if (!sid) return
    if ([n.sessionHost,n.launchedHost,n.host].some(h=>h && !['local','auto',owner(n)].includes(h)))
      fail('会话所属设备冲突')
    if (state.pages.flatMap(p=>p.nodes).filter(x=>x.orcaSessionId===sid).length!==1)
      fail('会话绑定不唯一，请先核对')
    const host=owner(n),worker=workers.get(host)
    const others=[...workers.values()].some(w=>w.id!==host && online(w) && w.agents.some(a=>a.orcaSessionId===sid))
    if (others) fail('会话所属设备冲突')
    if (online(worker)) {
      const row=worker.queueRows?.get(sid)?.live
      if (!fresh(worker) || !row || !worker.agents.includes(row) || !idle(row)) fail('原会话未确认空闲')
    } else {
      const progress=progressFor(state,n)
      if (!idle(progress) || !projects.saved(state,sourceOf(page,n))?.idle || !projects.archive(page,n)) fail('缺少原会话空闲记录或已同步历史')
    }
  }
  function reason(w) {
    if (!online(w) || !fresh(w)) return '设备离线或心跳过期'
    if (!w.directEngines?.codex) return '未检测到直连 Codex'
    if (w.directStatus?.codex==='signed-out') return 'Codex 尚未登录'
    if (w.directStatus?.codex!=='ready' || !w.directModels?.codex?.length) return 'Codex 模型目录未就绪'
    return ''
  }
  function authorized(state,page,n,w) {
    if (!w) return false
    if (!switches(n,w.id)) return w.id===owner(n) || !n.orcaSessionId && w.id===page.projectHost
    const project=projects.saved(state,sourceOf(page,n))
    const source=workers.get(owner(n))
    return !!project?.id && w.snapshotProjects?.includes(project.projectId) &&
      (!online(source) || source.snapshotProjects?.includes(project.projectId))
  }
  function choices(state,page,nodes) {
    const rows=[]
    for (const w of workers.values()) {
      if (!nodes.every(n=>authorized(state,page,n,w))) continue
      const why=reason(w)
      rows.push({workerId:w.id,label:w.label || w.id,online:online(w),ready:!why,reason:why,
        models:fresh(w)?w.directModels?.codex || []:[],backgroundBrowser:fresh(w) && !!w.backgroundBrowser,...access.view(w)})
    }
    return rows
  }
  function action(input,configure) {
    if (!input || Object.keys(input).some(k=>!fields.has(k)) || !text(input.pageId) || !text(input.nodeId) ||
        typeof input.expectedSessionId!=='string' || input.includeChildren!==undefined && typeof input.includeChildren!=='boolean')
      fail('请核对任务、会话和配置字段')
    let result
    function apply(state) {
      const {page,node}=binding(state,input)
      requireManaged(node)
      const nodes=subtree(page,node,input.includeChildren)
      const available=choices(state,page,nodes)
      if (configure) {
        const {workerId,model,effort='',backgroundBrowser=false}=input
        if (!text(workerId) || !text(model) || typeof effort!=='string' || typeof backgroundBrowser!=='boolean')
          fail('请核对设备、型号、强度和浏览器设置')
        const target=available.find(w=>w.workerId===workerId)
        if (!target?.ready) fail(target?.reason || '目标设备未获当前项目授权')
        if (backgroundBrowser && !target.backgroundBrowser) fail('目标设备未就绪后台浏览器')
        validateDirectModel(workers.get(workerId),{agent:'codex',model,effort})
        for (const n of nodes) {
          checkIdle(state,page,n)
          const config={workerId,model,effort,backgroundBrowser}
          if (switches(n,workerId)) {
            const src=sourceOf(page,n)
            if (!projects.handoff(src)) fail('请先同步原会话历史')
            const meta=projects.saved(state,src)
            n.executionTarget={...config,...src,projectId:meta.projectId,id:meta.id}
          } else {
            if (!n.orcaSessionId && ((n.workDir && (n.workDirHost || owner(n))!==workerId) ||
                (!n.workDir && page.workDir && page.projectHost!==workerId))) fail('目标设备缺少授权工作目录')
            Object.assign(n,{host:workerId,runtime:'direct',agent:'codex',model,effort,backgroundBrowser})
            delete n.executionTarget
          }
        }
      }
      result={workers:available,effective:publicSetting(node),affectedCount:nodes.length}
      return state
    }
    if (configure) { save(apply); changed() } else apply(read(false))
    return result
  }

  function validate(state,input,pin,ownLock) {
    const {page,node}=binding(state,input)
    const w=workers.get(pin.workerId),meta=projects.saved(state,sourceOf(page,node))
    if (JSON.stringify(node.executionTarget)!==JSON.stringify(pin) || owner(node)!==pin.host ||
        node.orcaSessionId!==pin.orcaSessionId || page.id!==pin.pageId || node.id!==pin.nodeId ||
        !authorized(state,page,node,w) || meta?.projectId!==pin.projectId || meta.id!==pin.id)
      fail('接力来源或项目快照已变化，请重新选择')
    checkIdle(state,page,node,ownLock)
    const why=reason(w)
    if (why || pin.backgroundBrowser && !w.backgroundBrowser) fail(why || '后台浏览器不可用')
    validateDirectModel(w,{agent:'codex',model:pin.model,effort:pin.effort})
    return node
  }

  const starting=new Map()
  const index=input=>JSON.stringify([input.pageId,input.nodeId])
  async function launch(input,pin,prompt,claim) {
    const key=index(input)
    const ticket={cancelled:false}
    starting.set(key,ticket)
    try { return await start(input,pin,prompt,claim,ticket) }
    finally {starting.delete(key)}
  }
  async function start(input,pin,prompt,claim,ticket) {
    validate(read(false),input,pin,true)
    const projectSnapshot=await projects.transfer(pin,pin)
    if (ticket.cancelled) fail('接力已取消')
    const attempt=randomUUID()
    save(st=>{
      validate(st,input,pin,true).executionAttempt=attempt
      return st
    })
    const {workerId,model,effort,backgroundBrowser}=pin
    try {
      claim?.attempt()
      const guard=()=>{
        if (ticket.cancelled) fail('接力已取消')
        const state=read(false)
        const {node}=binding(state,input)
        if (node.executionAttempt!==attempt) fail('接力已变化')
        // Validate a private copy. Never clear the persistent uncertain-delivery marker here.
        delete node.executionAttempt
        validate(state,input,pin,true)
      }
      ticket.receipt=dispatch(workerId,'runNode',{projectSnapshot,backgroundBrowser,[transferGuard]:guard,
        ...(input.images?.length && {images:input.images}),
        requestId:attempt,node:{id:input.nodeId,agent:'codex',runtime:'direct',model,effort,prompt}},65000,true)
      const result=await ticket.receipt
      if (result?.workerId!==workerId || !isDirectSid(result.orcaSessionId) || result.orcaSessionId===pin.orcaSessionId ||
          !path.isAbsolute(result.execWorkDir || '') || result.delivery!=='confirmed') throw Error('接力回执不完整，请核对目标设备')
      return {result,attempt}
    } catch (error) {
      if (error.notSent) save(st=>{
        const {node}=binding(st,input)
        if (node.executionAttempt===attempt) delete node.executionAttempt
        return st
      })
      throw error
    }
  }
  function commit(st,page,node,pin,{attempt,result}) {
    if (!node || node.executionAttempt!==attempt || node.orcaSessionId!==pin.orcaSessionId ||
        st.pages.some(p=>p.nodes.some(n=>n.orcaSessionId===result.orcaSessionId))) throw Error('接力绑定冲突，请核对新会话')
    ;(node.executionHistory ??= []).push(sourceOf(page,node))
    Object.assign(node,{host:pin.workerId,workDir:result.execWorkDir,workDirHost:pin.workerId,
      runtime:'direct',agent:'codex',model:pin.model,effort:pin.effort,backgroundBrowser:pin.backgroundBrowser,
      sessionHost:pin.workerId,launchedHost:pin.workerId,launchedAgent:'codex',launchedModel:pin.model,
      launchedEffort:pin.effort,orcaSessionId:result.orcaSessionId})
    delete node.executionTarget
    delete node.executionAttempt
  }
  function publicNode(n) {
    const {executionTarget,executionHistory,executionAttempt,...node}=n
    if (executionTarget) Object.assign(node,{executionPending:true,executionWorkerId:executionTarget.workerId})
    if (executionAttempt) node.executionUnconfirmed=true
    return node
  }
  // A queued transport job can outlive both the graph binding and a Worker
  // connection. Keep this check on the Hub; symbol keys never reach JSON.
  function guardImages(payload,input,host) {
    payload[transferGuard]=w=>{
      const {node}=binding(read(false),input)
      if (!host || w.id!==host || !fresh(w) || !w.pasteImages || node.executionTarget ||
          node.readOnly || node.sessionBlocked || node.agent!==payload.node.agent ||
          (node.orcaSessionId && (owner(node)!==host || !w.agents.some(a=>a.orcaSessionId===node.orcaSessionId))) ||
          [node.host,node.launchedHost,node.sessionHost].some(h=>h && !['local','auto',host].includes(h)))
        fail('图片所属会话或设备已变化，请刷新核对')
    }
  }
  function restrict(job,w) {
    const {payload}=job
    if (payload?.projectSnapshot) {
      if (payload.images?.length && !w.pasteImages) fail('执行设备未确认支持图片，请更新 Worker')
      if (!payload[transferGuard] || !w.snapshotProjects?.includes(payload.projectSnapshot.projectId))
        fail('设备项目授权已变化')
      payload[transferGuard]()
      if (job.type!=='direct:snapshot') fail('请更新项目接力通道')
      // The snapshot protocol must honor the same device ceiling at claim.
      access.restrict({...job,type:'direct:runNode'},w)
    } else {
      payload?.[transferGuard]?.(w)
      access.restrict(job,w)
    }
    if (payload?.backgroundBrowser===true && (!fresh(w) || !w.backgroundBrowser))
      fail('目标设备的后台浏览器不可用')
  }
  async function stop(input,node,host,snapshot) {
    const ticket=starting.get(index(input))
    if (!ticket) return {mode:'already_done',snapshot:snapshot()}
    ticket.cancelled=true
    if (!cancelQueuedRun(host,node.id) && ticket.receipt) {
      const r=await ticket.receipt
      if (!isDirectSid(r?.orcaSessionId) || r.workerId!==host || r.orcaSessionId===node.orcaSessionId)
        throw Error('未确认接力会话，无法停止')
      await dispatch(host,'stopNode',{nodeId:node.id,orcaSessionId:r.orcaSessionId},28000,true)
    }
    return {mode:'aborted',snapshot:snapshot()}
  }
  return {action,launch,commit,publicNode,restrict,stop,guardImages}
}
