import {projectPull} from './hub-project-sync.mjs'
import {sessionDir} from './hub-worker-routing.mjs'
import {observeChatProgress,progressFor} from './hub-progress.mjs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {resolveSessionOwnerHost} from './handoff.mjs'
import {isCodexThread} from './codex-native.mjs'
import {createProjectHistory} from './project-history.mjs'
import {loadProjectSnapshot,saveProjectSnapshot} from './project-snapshot.mjs'

const key=fields=>createHash('sha256').update(JSON.stringify(fields)).digest('hex')
const valid=id=>typeof id==='string' && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(id)
const deny=()=>{throw Error('无法确认项目授权或原会话，请重新同步')}
export const owner=node=>resolveSessionOwnerHost(node,new Map())
export const sourceOf=(page,node)=>({pageId:page.id,nodeId:node.id,host:owner(node),orcaSessionId:node.orcaSessionId})
const ref=source=>key([source.pageId,source.nodeId,source.host,source.orcaSessionId])
export const idle=a=>a && ['done','idle','stopped','interrupted','cancelled'].includes(a.state) &&
  !a.sessionOccupied && !a.hasPendingQuestion && !a.pendingQuestion && !a.pendingQuestionKey &&
  !a.hasPendingApproval && !a.pendingApproval && !a.hasPendingQueue && !a.journal?.hasPendingQueue &&
  !a.busy && !a.working && !a.running && !a.dispatching && !a.launching && !a.dispatchAt
const visible=a=>a && !a.repoHidden && !a.hidden && !a.private && !a.archived
const eligible=n=>n && n.kind!=='resource' && !isCodexThread(n) && n.orcaSessionId && !n.readOnly

// Never trust a path, account or repository supplied by the control client.
// History and project bytes live outside the graph, scoped by the exact binding.
export function hubProjects({dataDir,secrets,read,save,workers,fresh,changed,dispatch}) {
  const history=createProjectHistory({dataDir,secrets})
  const dir=(source,id)=>path.join(dataDir,'projects',key([source.pageId,id]))
  const saved=(state,source)=>state.projectBindings?.[ref(source)]
  const uploading=new Set()
  const schedule=projectPull({dispatch,sync,fresh})
  function report(worker,body) {
    const caps=body.capabilities || {}
    worker.snapshotProjects=(worker.snapshotProjects || []).filter(valid)
    worker.pushProjects=caps.projectSync===true
    worker.backgroundBrowser=caps.backgroundBrowser===true
  }
  function observe(state,w) {
    if (!state.projectBindings) return
    for (const page of state.pages) for (const n of page.nodes) {
      if (!eligible(n) || owner(n)!==w.id) continue
      const row=saved(state,sourceOf(page,n))
      if (row) row.idle=Boolean(row.id && w.snapshotProjects.includes(row.projectId) && visible(w.queueRows?.get(n.orcaSessionId)?.live) && idle(w.queueRows.get(n.orcaSessionId).live) &&
        w.agents.includes(w.queueRows.get(n.orcaSessionId).live))
    }
  }
  function targets(state,w) {
    if (!w.snapshotProjects?.length) return {}
    const active=new Map(w.agents.map(a=>[a.orcaSessionId,a]))
    const projectSync=[]
    for (const p of state.pages) for (const n of p.nodes) {
      if (!eligible(n) || owner(n)!==w.id || !visible(active.get(n.orcaSessionId))) continue
      const source=sourceOf(p,n)
      const projectId=saved(state,source)?.projectId
      const workDir=sessionDir(active.get(n.orcaSessionId)) || n.workDir || (p.projectHost===w.id && p.workDir)
      if (!workDir || !path.isAbsolute(workDir) || n.workDirHost && n.workDirHost!==w.id) continue
      projectSync.push({pageId:p.id,nodeId:n.id,orcaSessionId:n.orcaSessionId,workDir,
        ...(projectId && {projectId})})
    }
    schedule(w,projectSync)
    return {projectSync}
  }
  function resolve(st,input) {
    const {workerId,pageId,nodeId,orcaSessionId,projectId}=input
    const w=workers.get(workerId)
    const page=st.pages.find(p=>p.id===pageId)
    const node=page?.nodes.find(n=>n.id===nodeId)
    if (!eligible(node) || !fresh(w) || !w.snapshotProjects?.includes(projectId) ||
        owner(node)!==workerId || node.orcaSessionId!==orcaSessionId ||
        w.agents.filter(a=>a.orcaSessionId===orcaSessionId).length!==1) deny()
    if (st.pages.flatMap(p=>p.nodes).filter(n=>n.orcaSessionId===orcaSessionId).length!==1 ||
        !visible(w.queueRows?.get(orcaSessionId)?.live) || !w.agents.includes(w.queueRows.get(orcaSessionId).live)) deny()
    const actual=sessionDir(w.queueRows.get(orcaSessionId).live) || node.workDir || (page.projectHost===workerId && page.workDir)
    if (!actual || !path.isAbsolute(actual) || node.workDirHost && node.workDirHost!==workerId) deny()
    const root=w.projects.find(p=>p.id===projectId)?.workDir
    if (root && root!==actual && !/^\.mindflow-[a-f0-9]{64}\/project$/.test(path.relative(root,actual))) deny()
    const source=sourceOf(page,node)
    const prior=saved(st,source)
    if (prior && prior.projectId!==projectId) deny()
    return source
  }
  async function sync(input) {
    const {chat,snapshot,projectId}=input
    const state=read(false)
    const source=resolve(state,input)
    const prior=saved(state,source)
    if (!snapshot && !chat || chat && (chat.orcaSessionId!==source.orcaSessionId ||
        chat.private || chat.hidden || chat.archived || chat.offline)) deny()
    // New Workers bind the chat to a fresh scan. Null means the scan failed.
    // Legacy split uploads still need a subsequent successful snapshot.
    const expected=chat ? chat.snapshotId : prior?.expectedId
    if (expected!=null && (typeof expected!=='string' || !/^[a-f0-9]{64}$/.test(expected))) deny()
    if (snapshot && expected!==undefined && snapshot.id!==expected) deny()
    const index=ref(source)
    if (uploading.has(index)) throw Error('项目正在同步')
    uploading.add(index)
    try {
      // Revoke the pin before either the archive or the snapshot can change.
      // A failed write or a restart must not make the last good checkout eligible.
      if (prior?.id || chat && prior && prior.expectedId!==null) {
        save(st=>{
          const row=saved(st,source)
          if (row.id) row.previousId=row.id
          if (chat) row.expectedId=null
          delete row.id
          delete row.savedAt
          row.idle=false
          return st
        })
        changed()
      }
      const options={dir:dir(source,projectId)}
      const reuse=expected && expected===(prior?.id || prior?.previousId)
      const meta=snapshot ? await saveProjectSnapshot({...options,snapshot}) :
        reuse && await loadProjectSnapshot({...options,id:expected}).catch(()=>null)
      save(state=>{
        resolve(state,input)
        if (chat) {
          history.record(source,chat)
          const node=state.pages.find(p=>p.id===source.pageId).nodes.find(n=>n.id===source.nodeId)
          const agent=workers.get(source.host).agents.find(a=>a.orcaSessionId===source.orcaSessionId)
          observeChatProgress(state,fn=>fn(state),source.host,node,{...chat,state:agent.state})
        }
        state.projectBindings ??= {}
        const row=state.projectBindings[index] ??= {projectId}
        row.idle=Boolean(meta && idle(workers.get(source.host).queueRows.get(source.orcaSessionId).live))
        if (expected===undefined) delete row.expectedId
        else row.expectedId=expected
        if (meta) {
          delete row.previousId
          Object.assign(row,{id:meta.id,savedAt:Date.now()})
        }
        return state
      })
      changed()
      return chat && expected!==undefined ? {ok:true,snapshotReady:!!meta} : {ok:true}
    } finally {uploading.delete(index)}
  }
  function record(page,node,host,chat) {
    if (!eligible(node) || !visible(workers.get(host)?.agents.find(a=>a.orcaSessionId===node.orcaSessionId)) || host!==owner(node) || chat?.orcaSessionId!==node.orcaSessionId) return
    const source=sourceOf(page,node)
    const current=read(false).pages.find(p=>p.id===page.id)?.nodes.find(n=>n.id===node.id)
    if (current?.orcaSessionId!==source.orcaSessionId || owner(current)!==host) deny()
    // A legacy history page may be readable but not eligible for archiving.
    try { history.record(source,chat) } catch {}
  }
  function archive(page,node,cursor) {
    if (!eligible(node) || !owner(node) || ['local','auto'].includes(owner(node))) return
    const chat=history.read(sourceOf(page,node),cursor)
    if (chat) return {...chat,lastProgress:progressFor(read(false),node)}
  }
  function previous(page,node,cursor) {
    if (!Number.isSafeInteger(cursor?.previous) || cursor.previous<0) return
    const source=node.executionHistory?.[cursor.previous]
    if (!source || source.nodeId!==node.id || source.pageId!==page.id) deny()
    const chat=history.read(source,cursor.cursor)
    if (!chat) deny()
    return {...chat,orcaSessionId:node.orcaSessionId,pendingQuestion:null,hasPendingQuestion:false,
      cursor:chat.cursor?{previous:cursor.previous,cursor:chat.cursor}:cursor.previous?{previous:cursor.previous-1}:null}
  }
  function link(node,chat) {
    if (!chat || chat.cursor || !node.executionHistory?.length || chat.orcaSessionId!==node.orcaSessionId) return chat
    return {...chat,cursor:{previous:node.executionHistory.length-1}}
  }
  async function transfer(source,meta) {
    const current=()=>{
      const row=saved(read(false),source)
      if (!row?.id || row.id!==meta.id || row.projectId!==meta.projectId || uploading.has(ref(source))) deny()
    }
    current()
    const snapshot=await loadProjectSnapshot({dir:dir(source,meta.projectId),id:meta.id})
    current()
    if (snapshot?.id!==meta.id) deny()
    const context=history.handoff(source)
    if (typeof context!=='string' || !context.trim()) deny()
    // The transcript identifies the old binding for local audit only.
    return {projectId:meta.projectId,snapshot,context:context.replaceAll(source.orcaSessionId,'[原会话]')}
  }
  return {saved,sync,report,observe,targets,transfer,archive,record,previous,link,
    handoff:source=>history.handoff(source),uploading:source=>uploading.has(ref(source))}
}
