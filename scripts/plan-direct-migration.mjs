#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {parseArgs} from 'node:util'
import {isDirectSid} from '../mindflow-hub/direct-store.mjs'
import {validId} from '../mindflow-hub/direct-orca-archive.mjs'
import {validateDirectModel} from '../mindflow-hub/direct-models.mjs'
import {requireManaged} from '../mindflow-hub/codex-native.mjs'

const text=s=>typeof s==='string' && s && s===s.trim() && !/[\x00-\x1f\x7f]/.test(s)
const key=s=>typeof s==='string'?s.toLowerCase():''
const idle=s=>s==='idle' || s==='done'

async function snapshot(host,file) {
  if (file) {
    if (!fs.lstatSync(file).isFile()) throw Error()
    const data=JSON.parse(fs.readFileSync(file,'utf8'))
    if ('ok' in data && data.ok!==true) throw Error()
    return data.ok===true?data.output:data
  }
  const origin='http://127.0.0.1:18960'
  // Catalog refresh also selects the local read-only snapshot path.
  const response=await fetch(origin+'/api/request',{method:'POST',redirect:'error',
    headers:{origin,'content-type':'application/json'},signal:AbortSignal.timeout(45000),
    body:JSON.stringify({name:'mindflow.getSnapshot',input:{host,refreshDirect:true}})})
  if (!response.ok) throw Error()
  const data=await response.json()
  if (data?.ok!==true) throw Error()
  return data.output
}

function unavailable(row) {
  if (row.sessionBlocked || row.sessionOccupied || row.recovery || row.archiveBusy || row.handoffFrom ||
      row.readOnly || row.lastError || row.failureKey) return 'blocked'
  if (row.queuePaused || row.queueFailure || row.hasPendingQueue ||
      (row.messageQueue!=null && (!Array.isArray(row.messageQueue) || row.messageQueue.length))) return 'queue'
  if (row.hasPendingQuestion || row.pendingQuestion || row.pendingQuestionKey || row.pendingQuestionTitle || row.pendingApproval ||
      row.hasPendingApproval) return 'question'
  if (row.busy || row.running || row.working || row.dispatching || row.launching ||
      [row.liveState,row.state,row.planStepState].some(s=>s && !idle(s))) return 'busy'
}

function directory(page,node,live,host,local) {
  // A page can contain tasks on different machines. Never infer a bound
  // session's directory from the page or stat a remote path on this Mac.
  const cwd=node.workDir || live?.workDir || (!live && page.workDir)
  const owner=node.workDir?node.workDirHost:live?live.host:page.projectHost
  if (owner && owner!==host || !text(cwd) || !path.isAbsolute(cwd) || cwd.split('/').includes('..')) return
  if (live?.workDir && (!text(live.workDir) || path.resolve(live.workDir)!==path.resolve(cwd))) return
  if (local) {
    try { if (!fs.statSync(cwd).isDirectory()) return } catch { return }
  }
  return cwd
}

function plan(snap,host) {
  if (snap?.remoteUnavailable || !Array.isArray(snap?.pages) || !Array.isArray(snap.orcaSessions)) throw Error()
  const targets=snap.catalog.hosts.filter(h=>h.id===host)
  if (targets.length!==1 || targets[0].online!==true) throw Error()
  const device=targets[0]
  const local=host==='local' || (snap.hubMode==='remote-bridged' && snap.hubConfig?.workerId===host)
  const sessions=new Map(),counts=new Map(),items=[],reasons={}
  const pair=(p,n)=>JSON.stringify([p.id,n.id])
  const count=id=>counts.set(id,(counts.get(id) || 0)+1)
  for (const live of snap.orcaSessions) {
    const sid=key(live.orcaSessionId)
    sessions.set(sid,sessions.has(sid)?null:live)
  }
  for (const page of snap.pages) for (const node of page.nodes) {
    count(pair(page,node))
    if (node.orcaSessionId) count(key(node.orcaSessionId))
  }

  function inspect(page,node) {
    const sourceSid=node.orcaSessionId ?? ''
    if (node.kind==='resource' || node.planId || node.parentPlanId || node.planStepId ||
        node.runtime && node.runtime!=='orca' || isDirectSid(sourceSid)) return 'excluded'
    if (!text(page.id) || !text(node.id) || sourceSid!=='' && !validId(sourceSid)) return 'invalid'
    if (counts.get(pair(page,node))>1 || counts.get(key(sourceSid))>1) return 'duplicate'
    if ((node.sessionHost || node.host || node.launchedHost)!==host ||
        [node.host,node.launchedHost].some(h=>h && h!=='auto' && h!==host)) return 'host'
    const live=sourceSid?sessions.get(key(sourceSid)):null
    if (sourceSid && (!live || live.host!==host || live.orcaSessionId!==sourceSid ||
        live.runtime && live.runtime!=='orca' || live.agent && live.agent!==node.agent)) return 'unverified'
    const reason=unavailable(node) || (live && unavailable(live))
    if (reason) return reason
    if (live?!idle(live.state):!idle(node.liveState || node.state)) return 'unverified'
    const agent=node.agent,model=node.model ?? '',effort=node.effort ?? ''
    if (!['codex','antigravity'].includes(agent) || typeof model!=='string' || typeof effort!=='string' ||
        device.directStatus?.[agent]==='error' || node.launchedAgent && node.launchedAgent!==agent ||
        node.launchedModel && node.launchedModel!==model || node.launchedEffort && node.launchedEffort!==effort) return 'model'
    try {
      requireManaged(node)
      validateDirectModel(device,{agent,model,effort})
    } catch { return 'model' }
    const cwd=directory(page,node,live,host,local)
    if (!cwd) return 'cwd'
    items.push({pageId:page.id,nodeId:node.id,host,sourceSid,agent,model,effort,cwd})
  }
  let total=0
  for (const page of snap.pages) for (const node of page.nodes) {
    total++
    const reason=inspect(page,node)
    if (reason) reasons[reason]=(reasons[reason] || 0)+1
  }
  const sids=items.map(i=>i.sourceSid).filter(Boolean)
  return {items,sids,stats:{total,planned:items.length,bound:sids.length,unbound:items.length-sids.length,
    skipped:total-items.length,reasons}}
}

// Publish the plan last. Never truncate an older plan or its archive selector.
function save(out,{items,sids}) {
  const created=[]
  try {
    for (const [file,value] of [[out+'.sids',sids],[out,{version:1,items}]]) {
      const temp=path.join(path.dirname(file),'.plan-'+randomUUID())
      try {
        fs.writeFileSync(temp,JSON.stringify(value)+'\n',{flag:'wx',mode:0o600,flush:true})
        fs.linkSync(temp,file)
        created.push(file)
      } finally { fs.rmSync(temp,{force:true}) }
    }
  } catch (error) {
    for (const file of created) fs.unlinkSync(file)
    throw error
  }
}

try {
  const string={type:'string',multiple:true}
  const {values}=parseArgs({options:{host:string,out:string,snapshot:string}})
  if (values.host?.length!==1 || values.out?.length!==1 || values.snapshot && values.snapshot.length!==1) throw Error()
  const [host]=values.host,[out]=values.out
  if (!/^[\w.-]{1,128}$/.test(host) || host==='auto' || !out || values.snapshot?.[0]==='') throw Error()
  const result=plan(await snapshot(host,values.snapshot?.[0]),host)
  save(out,result)
  console.log(JSON.stringify(result.stats))
} catch {
  console.error('未生成迁移清单，请核对在线设备、快照和未占用的输出路径。用法 plan-direct-migration.mjs --host HOST --out FILE [--snapshot FILE]')
  process.exitCode=1
}
