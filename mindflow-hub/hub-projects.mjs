import fs from 'node:fs'
import {projectPull} from './hub-project-sync.mjs'
import {sessionDir} from './hub-worker-routing.mjs'
import {observeChatProgress,progressFor} from './hub-progress.mjs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {resolveSessionOwnerHost} from './handoff.mjs'
import {isCodexThread} from './codex-native.mjs'
import {isDirectSid} from './direct-store.mjs'
import {restoredProject} from './worker-projects.mjs'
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
// A location refusal permits only an explicit same-device engine selection.
export function engineIdle(row) {
  if (row?.state==='failed' && row.agent==='antigravity' && row.runtime==='direct' &&
      isDirectSid(row.orcaSessionId) && row.lastErrorCode==='DIRECT_LOCATION_UNSUPPORTED')
    return idle({...row,state:'idle'})
  return idle(row)
}
const visible=a=>a && !a.repoHidden && !a.hidden && !a.private && !a.archived
const eligible=n=>n && n.kind!=='resource' && !isCodexThread(n) && n.orcaSessionId && !n.readOnly

// Only a declared, exact project root can be reused in place. A page title,
// a matching basename, or a directory supplied by a controller is not a grant.
function originalRoot(page,node,w,verifiedDir) {
  if (!eligible(node) || isDirectSid(node.orcaSessionId) || node.runtime==='direct' ||
      owner(node)!==w.id || ['local','auto'].includes(w.id) || node.workDirHost && node.workDirHost!==w.id) return
  const workDir=node.workDir || (page.projectHost===w.id ? page.workDir : verifiedDir)
  if (typeof workDir!=='string' || !path.isAbsolute(workDir) || workDir==='/' || path.resolve(workDir)!==workDir) return
  const matches=w.projects.filter(p=>w.snapshotProjects.includes(p.id) && p.workDir===workDir)
  if (matches.length!==1 || w.projects.filter(p=>p.id===matches[0].id).length!==1) return
  return {projectId:matches[0].id,workDir}
}

function matchesSession(w,n,root) {
  const live=w.queueRows?.get(n.orcaSessionId)?.live
  return visible(live) && !live.dispatchAt && w.agents.includes(live) &&
    (sessionDir(live) || live.cwd || live.workDir)===root.workDir &&
    (!live.cwd || live.cwd===root.workDir) && (!live.workDir || live.workDir===root.workDir) &&
    (!live.agent || live.agent===(n.launchedAgent || n.agent))
}

function privateGrant(file,uid) {
  const {O_RDONLY,O_NOFOLLOW,O_NONBLOCK}=fs.constants
  const fd=fs.openSync(file,O_RDONLY|O_NOFOLLOW|O_NONBLOCK)
  try {
    const st=fs.fstatSync(fd)
    if (!st.isFile() || st.uid!==uid || (st.mode & 0o7777)!==0o600 ||
        st.nlink!==1 || !st.size || st.size>16384) return
    const bytes=Buffer.alloc(st.size+1)
    if (fs.readSync(fd,bytes)!==st.size) return
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,st.size)))
  } finally { fs.closeSync(fd) }
}

// Operator files only. Re-read on preview, claim and commit. A scoped file
// takes precedence and a malformed one cannot fall through to the legacy file.
function localHistoryGrant(dataDir,source,recordedDir,history) {
  try {
    const dir=fs.lstatSync(dataDir)
    if (!dir.isDirectory() || dir.uid!==process.getuid() || (dir.mode & 0o022)) return
    const root=path.join(dataDir,'local-history-grants')
    const parent=fs.lstatSync(root,{throwIfNoEntry:false})
    const safe=parent?.isDirectory() && parent.uid===dir.uid && (parent.mode & 0o7777)===0o700
    const file=path.join(root,ref(source)+'.json')
    const scoped=safe && fs.lstatSync(file,{throwIfNoEntry:false})
    if (!scoped && !recordedDir) return
    const grant=privateGrant(scoped?file:path.join(dataDir,'local-history-grant.json'),dir.uid)
    if (grant?.version!==(scoped?2:1) || !Object.entries(source).every(([k,v])=>grant[k]===v)) return
    const verified=scoped && Object.hasOwn(grant,'workDirVerifiedBy')
    if (Object.keys(grant).length!==(verified?8:7) || (verified && grant.workDirVerifiedBy!==source.host)) return
    // Missing paths require an operator's explicit original-machine attestation.
    // Never infer a directory from another card, worker catalog or request.
    const workDir=grant.workDir
    if (recordedDir ? recordedDir!==workDir : !verified) return
    if (typeof workDir!=='string' || workDir==='/' || !path.isAbsolute(workDir) || path.resolve(workDir)!==workDir ||
        workDir.trim()!==workDir || /[\x00-\x1f\x7f]/.test(workDir)) return
    const historyHash=createHash('sha256').update(history.handoff(source),'utf8').digest('hex')
    if (grant.historyHash!==historyHash) return
    return {localOnly:true,workDir,historyHash}
  } catch { return }
}

// Never trust a path, account or repository supplied by the control client.
// History and project bytes live outside the graph, scoped by the exact binding.
export function hubProjects({dataDir,secrets,read,save,workers,fresh,changed,dispatch,
  nativeOnly=process.env.MINDFLOW_NATIVE_ONLY==='1'}) {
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
    worker.historyOnly=caps.orcaAvailable===false && Array.isArray(body.agents)
  }
  // A native-only heartbeat contains no legacy sessions. Absence cannot
  // establish idleness or a directory. Only reuse evidence from the exact
  // archived binding with a Worker root or explicit Hub-local authorization.
  function archived(state,page,node) {
    if (!nativeOnly || !eligible(node) || isDirectSid(node.orcaSessionId) || node.runtime==='direct' ||
        !idle(progressFor(state,node))) return
    const source=sourceOf(page,node),row=saved(state,source)
    if (uploading.has(ref(source)) ||
        !source.host || ['auto','local'].includes(source.host)) return
    const w=workers.get(source.host)
    if (!Object.hasOwn(state.projectBindings || {},ref(source))) {
      const dir=node.workDir || page.workDir
      if (!w || !fresh(w) || !w.historyOnly || !w.accessMode || !visible(node) ||
          (node.workDirHost && node.workDirHost!==source.host) ||
          (!node.workDir && page.projectHost && page.projectHost!==source.host) ||
          [node.host,node.sessionHost,node.launchedHost].some(h=>h && !['auto','local',source.host].includes(h)) ||
          node.executionHistory?.some(h=>h.orcaSessionId===source.orcaSessionId)) return
      const grant=localHistoryGrant(dataDir,source,dir,history)
      if (!grant || state.pages.filter(p=>p.id===page.id).length!==1 ||
          page.nodes.filter(n=>n.id===node.id).length!==1 ||
          state.pages.flatMap(p=>p.nodes).filter(n=>n.orcaSessionId===source.orcaSessionId).length!==1 ||
          [...workers.values()].some(other=>fresh(other) && (other.queueRows?.has(source.orcaSessionId) ||
            other.agents.some(a=>a.orcaSessionId===source.orcaSessionId)))) return
      return grant
    }
    if (!row || !valid(row.projectId)) return
    if (fresh(w) && (!w.historyOnly || w.queueRows?.has(source.orcaSessionId) ||
        w.agents.some(a=>a.orcaSessionId===source.orcaSessionId) ||
        !w.snapshotProjects.includes(row.projectId))) return
    const dir=node.workDir || page.workDir
    const snapshot=/^[a-f0-9]{64}$/.test(row.id) && (row.expectedId===undefined || row.expectedId===row.id)
    if (snapshot && (row.idle===true || row.archiveIdle===key([dir,row.id])))
      return {projectId:row.projectId,id:row.id}
    if (dir && row.localIdle===key([dir])) return {projectId:row.projectId}
  }
  // An active native session attests only its own exact directory. This
  // proof is never a snapshot root, a cross-device grant or an offline grant.
  function engineRoot(state,page,node,w) {
    const sid=node.orcaSessionId
    if (!w || w.id!==owner(node) || !fresh(w) || !w.accessMode || !eligible(node) ||
        !visible(node) || ['auto','local'].includes(w.id)) return
    if (!isDirectSid(sid)) {
      if (!nativeOnly) return
      const grant=local(state,page,node,w)
      return grant?.workDir ? grant : undefined
    }
    const live=w.queueRows?.get(sid)?.live
    const dir=node.workDir || (page.projectHost===w.id && page.workDir)
    if (!live || !visible(live) || !engineIdle(live) || live.orcaSessionId!==sid ||
        !w.agents.includes(live) || w.agents.filter(a=>a.orcaSessionId===sid).length!==1 ||
        live.agent!==node.agent || (node.launchedAgent && node.launchedAgent!==live.agent) ||
        (node.runtime && node.runtime!=='direct') || (live.runtime && live.runtime!=='direct') ||
        (node.workDirHost && node.workDirHost!==w.id) || live.steerTurnId ||
        typeof dir!=='string' || !path.isAbsolute(dir) || path.resolve(dir)!==dir || dir==='/' ||
        dir.trim()!==dir || /[\x00-\x1f\x7f]/.test(dir) || restoredProject(dir) ||
        sessionDir(live)!==dir || [live.cwd,live.folderPath,live.workDir].some(d=>d && d!==dir)) return
    return {workDir:dir,sourceAgent:live.agent,sourceStamp:Math.max(live.updatedAt || 0,live.lastActivityAt || 0)}
  }
  function local(state,page,node,w) {
    if (!w || !fresh(w) || !w.accessMode) return
    const source=sourceOf(page,node)
    const prior=saved(state,source)
    if (nativeOnly && source.host===w.id && !w.queueRows?.has(node.orcaSessionId)) {
      const proof=archived(state,page,node)
      if (!proof || proof.localOnly) return proof
      const root=originalRoot(page,node,w,!page.projectHost && page.workDir)
      if (root?.projectId===proof.projectId && prior.localIdle===key([root.workDir])) return root
      // Without path evidence, even the original machine must restore in isolation.
      return proof.id ? proof : undefined
    }
    let verifiedDir
    if (!node.workDir && !page.projectHost) {
      // Legacy pages omitted the project host. Only a live original session
      // may corroborate this path. Never manufacture offline proof from it.
      const sid=node.orcaSessionId,live=w.queueRows?.get(sid)?.live
      if (source.host!==w.id || !live || live.orcaSessionId!==sid ||
          [node.sessionHost,node.launchedHost,node.host].some(h=>h && !['auto','local',w.id].includes(h)) ||
          state.pages.flatMap(p=>p.nodes).filter(n=>n.orcaSessionId===sid).length!==1 ||
          w.agents.filter(a=>a.orcaSessionId===sid).length!==1 ||
          [...workers.values()].some(other=>other.id!==w.id && fresh(other) && other.agents.some(a=>a.orcaSessionId===sid)) ||
          !/^[a-f0-9]{64}$/.test(prior?.id) || (prior.expectedId!==undefined && prior.expectedId!==prior.id) ||
          uploading.has(ref(source))) return
      verifiedDir=sessionDir(live) || live.cwd || live.workDir
      if (verifiedDir!==page.workDir || live.folderPath && live.folderPath!==verifiedDir) return
    }
    const root=originalRoot(page,node,w,verifiedDir)
    if (!root) return
    if (prior && prior.projectId!==root.projectId) return
    if (w.queueRows?.has(node.orcaSessionId)) {
      if (!matchesSession(w,node,root)) return
      if (verifiedDir) {
        try { history.handoff(source) } catch { return }
      }
    } else {
      if (!w.historyOnly || !prior || w.agents.some(a=>a.orcaSessionId===node.orcaSessionId) ||
          !idle(progressFor(state,node))) return
      if (prior.localIdle!==key([root.workDir])) {
        if (prior.id && prior.archiveIdle===key([root.workDir,prior.id]))
          return {projectId:prior.projectId,id:prior.id}
        return
      }
    }
    return root
  }
  function observe(state,w) {
    if (!state.projectBindings) return
    for (const page of state.pages) for (const n of page.nodes) {
      if (!eligible(n) || owner(n)!==w.id) continue
      const row=saved(state,sourceOf(page,n))
      if (!row) continue
      const live=w.queueRows?.get(n.orcaSessionId)?.live
      const confirmed=visible(live) && idle(live) && w.agents.includes(live)
      const legacy=nativeOnly && !isDirectSid(n.orcaSessionId)
      const missing=w.historyOnly && !w.queueRows?.has(n.orcaSessionId) &&
        !w.agents.some(a=>a.orcaSessionId===n.orcaSessionId)
      if (legacy) {
        // Never let an old connector mint fresh idle evidence after cutoff.
        if (!missing || !w.snapshotProjects.includes(row.projectId)) {
          row.idle=false
          delete row.localIdle
          delete row.archiveIdle
        }
        continue
      }
      if (row.localIdle || row.archiveIdle || row.idle) {
        const root=originalRoot(page,n,w)
        const granted=root && row.projectId===root.projectId
        // Older sync records prove snapshot identity, never an in-place path.
        if (granted && row.id && missing) {
          const proof=key([root.workDir,row.id])
          if (row.idle===true && !row.localIdle) row.archiveIdle=proof
          if (row.archiveIdle!==proof) delete row.archiveIdle
        } else delete row.archiveIdle
        if (!granted || row.localIdle!==key([root.workDir]) ||
            (!missing && (!confirmed || !matchesSession(w,n,root)))) delete row.localIdle
      }
      row.idle=Boolean(row.id && w.snapshotProjects.includes(row.projectId) && confirmed)
    }
  }
  function targets(state,w) {
    if (!w.snapshotProjects?.length) return {}
    const active=new Map(w.agents.map(a=>[a.orcaSessionId,a]))
    const projectSync=[]
    for (const p of state.pages) for (const n of p.nodes) {
      if (!eligible(n) || n.executionHistory?.some(h=>h.localOnly) || owner(n)!==w.id || !visible(active.get(n.orcaSessionId)) ||
          nativeOnly && !isDirectSid(n.orcaSessionId)) continue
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
    if ((nativeOnly && !isDirectSid(orcaSessionId)) || !eligible(node) || node.executionHistory?.some(h=>h.localOnly) ||
        !fresh(w) || !w.snapshotProjects?.includes(projectId) ||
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
          delete row.archiveIdle
          if (chat) delete row.localIdle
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
        if (chat) {
          const page=state.pages.find(p=>p.id===source.pageId)
          const node=page.nodes.find(n=>n.id===source.nodeId)
          const worker=workers.get(source.host)
          const root=originalRoot(page,node,worker)
          if (root?.projectId===projectId && matchesSession(worker,node,root) &&
              idle(worker.queueRows.get(source.orcaSessionId).live) && idle(chat))
            row.localIdle=key([root.workDir])
          else delete row.localIdle
        }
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
    if (nativeOnly && !isDirectSid(node.orcaSessionId)) return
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
  return {saved,sync,report,observe,targets,transfer,archive,record,previous,link,local,engineRoot,archived,
    handoff:source=>history.handoff(source),uploading:source=>uploading.has(ref(source))}
}
