import {createHash} from 'node:crypto'
import path from 'node:path'
import {requireManaged} from './codex-native.mjs'
import {taskLimited} from './hub-access.mjs'
import {configureNewTask} from './subagent.mjs'
import {sessionDir} from './hub-worker-routing.mjs'

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const refuse=()=>{throw Object.assign(Error('请刷新并核对任务、会话和项目授权'),{notSent:true})}
const clean=(s,max=256)=>typeof s==='string' && !!s && s.trim()===s && s.length<=max && !/[\p{C}\p{Zl}\p{Zp}]/u.test(s)
const fields=['pageId','nodeId','expectedSessionId','op','title','requestId']
const engines=['codex','antigravity']
function check(input) {
  const keys=input?.op!=='rename' && Object.hasOwn(input || {},'agent')?[...fields,'agent']:fields
  if (!input || Array.isArray(input) || Object.keys(input).length!==keys.length ||
      !keys.every(k=>Object.hasOwn(input,k)) || !['rename','child','sibling'].includes(input.op) ||
      !clean(input.pageId) || !clean(input.nodeId) || input.expectedSessionId!=='' && !clean(input.expectedSessionId) ||
      !clean(input.title,128) || !clean(input.requestId,256) ||
      input.agent!==undefined && !engines.includes(input.agent)) refuse()
}

function editable(n) {
  if (!n || n.kind==='resource' || n.readOnly || n.hidden || n.private || n.archived || n.planId ||
      n.parentPlanId || n.handoffFrom || n.executionTarget || n.executionAttempt || n.recovery || n.sessionBlocked) return false
  try { requireManaged(n);return true } catch { return false }
}

// Only a genuine root may produce another root. A broken or ambiguous
// lineage must never be flattened into a new top-level task.
function siblingParent(page,node,index) {
  const rows=index.byPage.get(page)
  const seen=new Set()
  let current=rows?.get(node.id)
  while (current) {
    const {id,parentId,extraParentIds}=current
    if (!clean(id) || seen.has(id) || !editable(current) || index.ambiguous.has(current.orcaSessionId) ||
        extraParentIds!=null && (!Array.isArray(extraParentIds) || extraParentIds.length)) return
    seen.add(id)
    if (parentId==null || parentId==='') return node.parentId || null
    if (!clean(parentId)) return
    current=rows.get(parentId)
  }
}

export function hubManageTask({workers,fresh,access,policy,uid,save,changed,buildSnapshot}) {
  // Resolve both directory and executor from the existing card and a live
  // Worker grant. A catalog project or a client-provided path alone is not a grant.
  // Build once per snapshot, and independently inside each mutation. Never
  // reuse a prior projection as authority after a Worker or graph change.
  function bindings(state) {
    const seen=new Set(),ambiguous=new Set(),sessions=new Map(),byPage=new Map()
    for (const p of state.pages) for (const n of p.nodes) {
      if (!byPage.has(p)) byPage.set(p,new Map())
      const rows=byPage.get(p)
      rows.set(n.id,rows.has(n.id)?null:n)
      if (!n.orcaSessionId) continue
      if (seen.has(n.orcaSessionId)) ambiguous.add(n.orcaSessionId)
      seen.add(n.orcaSessionId)
    }
    for (const w of workers.values()) if (fresh(w)) for (const a of w.agents) {
      const sid=a?.orcaSessionId
      if (!sid) continue
      if (sessions.has(sid)) ambiguous.add(sid)
      sessions.set(sid,{worker:w,agent:a})
    }
    return {ambiguous,sessions,byPage}
  }
  function project(page,n,index) {
    const hosts=[n.host,n.sessionHost,n.launchedHost,n.workDirHost].filter(h=>h && !['auto','local'].includes(h))
    const host=hosts[0] || page.projectHost
    const w=workers.get(host)
    if (!host || ['auto','local'].includes(host) || hosts.some(h=>h!==host) || !fresh(w)) return
    const dir=n.workDir || (page.projectHost===host && page.workDir)
    if (typeof dir!=='string' || !path.isAbsolute(dir) || dir==='/' || path.resolve(dir)!==dir) return
    const grants=w.projects.filter(p=>p.workDir===dir && w.snapshotProjects?.includes(p.id))
    if (grants.length!==1 || w.projects.filter(p=>p.id===grants[0].id).length!==1) return
    if (n.orcaSessionId) {
      const entry=index.sessions.get(n.orcaSessionId)
      if (index.ambiguous.has(n.orcaSessionId) || entry && entry.worker!==w) return
      const a=entry?.agent
      if (a && (a.hidden || a.private || a.archived || a.repoHidden ||
          [sessionDir(a),a.cwd,a.workDir].some(d=>d && d!==dir))) return
    }
    const agents=engines.filter(k=>w.directEngines?.[k]===true && w.directStatus?.[k]==='ready')
    return {host,workDir:dir,agents,worker:w}
  }
  function capabilities(page,node,index) {
    const n=policy.empty(node)
    const canRenameTask=editable(n)
    const grant=canRenameTask && project(page,n,index)
    const taskAgents=grant?.agents || []
    const create=taskAgents.length>0
    return {canRenameTask,canCreateChild:create,canCreateSibling:create && siblingParent(page,node,index)!==undefined,taskAgents}
  }
  function manage(input) {
    check(input)
    const {pageId,nodeId,expectedSessionId,op,title,requestId,agent='codex'}=input
    const key=hash(['manageTask',requestId])
    const signature=hash([pageId,nodeId,expectedSessionId,op,title,agent])
    let taskId
    save(state=>{
      const pages=state.pages.filter(p=>p.id===pageId)
      const page=pages[0],rows=page?.nodes.filter(n=>n.id===nodeId)
      if (pages.length!==1 || rows?.length!==1 || !editable(rows[0]) ||
          (rows[0].orcaSessionId || '')!==expectedSessionId) refuse()
      const source=rows[0]
      const prior=state.taskManagementReceipts?.[key]
      if (prior) {
        if (prior.signature!==signature || !page.nodes.some(n=>n.id===prior.taskId && editable(n))) refuse()
        taskId=prior.taskId
        return state
      }
      if (op==='rename') {
        source.title=title
        source.titleEdited=true
        taskId=nodeId
      } else {
        const index=bindings(state)
        const grant=project(page,policy.empty(source),index)
        const parentId=op==='child'?nodeId:siblingParent(page,source,index)
        if (!grant?.agents.includes(agent) || parentId===undefined) refuse()
        const {host,workDir,worker}=grant
        const limited=taskLimited(page,source) || access.view(worker).accessMode!=='full'
        taskId=uid('node')
        const node={id:taskId,parentId,title,titleEdited:true,
          host,workDir,workDirHost:host,agent,runtime:'direct',model:'default',effort:'',
          orcaSessionId:'',prompt:'',inputs:[],outputs:[],createdAt:Date.now(),
          ...(limited && {accessLimit:'default'})}
        page.nodes.push(configureNewTask(node,{title},worker.models,page))
      }
      state.taskManagementReceipts ??= {}
      state.taskManagementReceipts[key]={signature,taskId}
      return state
    })
    changed()
    return {snapshot:buildSnapshot(),taskId}
  }
  return {bindings,capabilities,manage}
}
