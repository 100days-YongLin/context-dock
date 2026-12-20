#!/usr/bin/env node
// Offline only. Use a frozen raw graph and trusted import receipts, never a UI snapshot.
import fs from 'node:fs'
import path from 'node:path'
import {parseArgs} from 'node:util'
import {createHash,randomUUID} from 'node:crypto'
import {isDirectSid} from '../mindflow-hub/direct-store.mjs'
import {validId} from '../mindflow-hub/direct-orca-archive.mjs'
import {validModelId} from '../mindflow-hub/direct-catalog.mjs'
import {requireManaged} from '../mindflow-hub/codex-native.mjs'
import {hasParent,parentIds} from '../mindflow-hub/parents.mjs'

const clean=s=>typeof s==='string' && s===s.trim() && !/[\x00-\x1f\x7f]/.test(s)
const text=s=>clean(s) && s.length>0
const directory=s=>text(s) && path.posix.isAbsolute(s) && !s.split('/').includes('..')
const key=s=>String(s || '').trim().replace(/^orca_session_id:/i,'').toLowerCase()
const pair=(a,b)=>JSON.stringify([a,b])
function check(ok) { if (!ok) throw Error() }
function unique(set,id) {
  check(!set.has(id))
  set.add(id)
}

function receiptItems(receipt) {
  check(receipt?.version===1 && Array.isArray(receipt.items) && Object.keys(receipt).length===2)
  const fields=['pageId','nodeId','host','sourceSid','agent','model','effort','cwd','sid']
  const targets=new Set(),sessions=new Set()
  for (const i of receipt.items) {
    check(i && Object.keys(i).every(k=>fields.includes(k)) && fields.every(k=>clean(i[k])))
    check(i.pageId && i.nodeId && /^[\w.-]{1,128}$/.test(i.host) && i.host!=='auto' && directory(i.cwd))
    check(['codex','antigravity'].includes(i.agent) && (!i.model || validModelId(i.model)) && i.effort.length<=64)
    unique(targets,pair(i.pageId,i.nodeId))
    if (!i.sourceSid) { check(!i.sid); continue }
    check(validId(i.sourceSid) && !isDirectSid(i.sourceSid) && isDirectSid(i.sid))
    unique(sessions,key(i.sourceSid))
    unique(sessions,key(i.sid))
  }
  return receipt.items
}

function indexGraph(state) {
  check([1,2].includes(state?.version) && Array.isArray(state.pages) &&
    !('orcaSessions' in state) && !('hubMode' in state) && !state.catalog)
  const pages=new Set(),targets=new Map(),owners=new Map(),dismissed=new Set(),inFlight=new Set()
  for (const table of [state.legacyHandoffs,state.contextUpdates]) {
    for (const id of Object.keys(table || {})) {
      const parts=JSON.parse(id)
      check(Array.isArray(parts) && parts.length===2 && text(parts[1]))
      inFlight.add(key(parts[1]))
    }
  }
  for (const page of state.pages) {
    check(text(page?.id) && Array.isArray(page.nodes) && Array.isArray(page.dismissedSessions ?? []))
    unique(pages,page.id)
    for (const sid of page.dismissedSessions || []) dismissed.add(key(sid))
    for (const n of page.nodes) {
      check(text(n?.id) && (n.orcaSessionId==null || typeof n.orcaSessionId==='string'))
      const id=pair(page.id,n.id),sid=key(n.orcaSessionId)
      check(!targets.has(id))
      targets.set(id,{page,n})
      if (sid) owners.set(sid,owners.has(sid)?null:n)
    }
  }
  return {targets,owners,dismissed,inFlight}
}

function blocked(n) {
  if (n.queuePaused || n.queueFailure || n.hasPendingQueue ||
      n.messageQueue!=null && (!Array.isArray(n.messageQueue) || n.messageQueue.length)) return 'queue'
  if (n.pendingQuestion || n.hasPendingQuestion || n.pendingQuestionKey || n.pendingQuestionTitle ||
      n.pendingApproval || n.hasPendingApproval) return 'approval'
  if (n.sessionBlocked || n.sessionOccupied || n.recovery || n.handoffFrom || n.lastError ||
      n.failureKey || n.archiveBusy || n.readOnly) return 'blocked'
  if (n.busy || n.running || n.working || n.dispatching || n.launching ||
      [n.state,n.liveState,n.planStepState].some(s=>s && !['idle','done'].includes(s))) return 'busy'
}

function pending(state,graph,sid) {
  const hash=createHash('sha256').update(pair('orca',sid)).digest('hex')
  return graph.inFlight.has(key(sid)) || state.deliveryChecks?.[hash]
}

function dependency(page,n,sid) {
  for (const child of page.nodes) {
    if (child.handoffFrom?.nodeId===n.id || key(child.handoffFrom?.orcaSessionId)===key(sid)) return true
    const linked=hasParent(child,n.id)
    if (child.dispatchedBy?.sessionId===sid && (!linked || child.dispatchedBy.nodeId!==n.id)) return true
    if ((linked || child.subagentFromSid===sid) && blocked(child)) return true
    if (Array.isArray(child.messageQueue) && child.messageQueue.some(q=>key(q?.dispatchedBy?.sessionId)===key(sid))) return true
  }
  return false
}

function inspect(state,graph,target,i) {
  if (!target) return 'missing'
  const {page,n}=target
  if (n.kind==='resource' || n.planId || n.planStepId || n.parentPlanId) return 'excluded'
  try { requireManaged(n) } catch { return 'excluded' }
  const done=n.runtime==='direct'
  const current=done?i.sid:i.sourceSid
  if ((n.runtime && !done && n.runtime!=='orca') || (n.orcaSessionId ?? '')!==current ||
      current && graph.owners.get(key(current))!==n) return 'binding'
  if (!current && (n.launchedHost || n.launchedAgent || n.launchedModel || n.launchedEffort)) return 'binding'
  if (i.sid && (graph.dismissed.has(key(i.sid)) ||
      graph.owners.has(key(done?i.sourceSid:i.sid)))) return 'collision'
  const hosts=[n.host,n.sessionHost,n.launchedHost].filter(h=>h && h!=='auto')
  if (!hosts.includes(i.host) || hosts.some(h=>h!==i.host)) return 'host'
  if (n.agent!==i.agent || (n.launchedAgent && n.launchedAgent!==i.agent) ||
      (n.model ?? '')!==i.model || (n.effort ?? '')!==i.effort ||
      (n.launchedModel && n.launchedModel!==i.model) ||
      (n.launchedEffort && n.launchedEffort!==i.effort)) return 'model'
  // A bound session can have its own directory on a different host from the page.
  const cwd=n.workDir || (!i.sourceSid && page.workDir)
  const owner=n.workDir?n.workDirHost:!i.sourceSid && page.projectHost
  if (owner && owner!==i.host || cwd && (!directory(cwd) || path.posix.resolve(cwd)!==path.posix.resolve(i.cwd)) ||
      !cwd && !i.sourceSid) return 'cwd'
  if (done) return 'unchanged'
  const reason=blocked(n)
  if (reason) return reason
  if (i.sourceSid && (pending(state,graph,i.sourceSid) || pending(state,graph,i.sid) ||
      dependency(page,n,i.sourceSid))) return 'dependency'
}

// Older Hubs treat a changed SID anywhere in a subscribed subtree as a
// completion. Use their existing one-turn suppression until the first idle
// heartbeat settles. Never replace a manual claim or cancel a real active turn.
function guardBotBaselines(state,changes) {
  if (!state.botDeliveryLedger) return
  const affected=new Set(),byPage=new Map()
  for (const [{page,n},i] of changes) {
    if (!i.sourceSid) continue
    if (!byPage.has(page)) byPage.set(page,new Map(page.nodes.map(row=>[row.id,row])))
    const nodes=byPage.get(page),stack=[n.id]
    while (stack.length) {
      const id=stack.pop(),k=pair(page.id,id)
      if (affected.has(k)) continue
      affected.add(k)
      stack.push(...parentIds(nodes.get(id)))
    }
  }
  for (const [k,cursor] of Object.entries(state.botDeliveryLedger)) {
    const [pageId,nodeId]=JSON.parse(k)
    if (!affected.has(pair(pageId,nodeId)) || cursor.active || cursor.stoppedTurn ||
        cursor.candidateVersion || cursor.manualTurnSuppression) continue
    Object.assign(cursor,{migrationBaseline:true,manualTurnSuppression:true})
  }
}

function bind({page,n},i) {
  Object.assign(n,{runtime:'direct',host:i.host,workDir:i.cwd,workDirHost:i.host})
  if (!i.sourceSid) return
  Object.assign(n,{orcaSessionId:i.sid,launchedHost:i.host,launchedAgent:i.agent,
    launchedModel:i.model,launchedEffort:i.effort})
  // Prevent automatic re-discovery of a retired Orca child on the next heartbeat.
  const dismissed=page.dismissedSessions ??= []
  if (!dismissed.includes(i.sourceSid)) dismissed.push(i.sourceSid)
  for (const child of page.nodes) {
    if (child.dispatchedBy?.nodeId===n.id && child.dispatchedBy.sessionId===i.sourceSid)
      child.dispatchedBy.sessionId=i.sid
    if (child.subagentFromSid===i.sourceSid) child.subagentFromSid=i.sid
  }
}

function read(file) {
  check(fs.lstatSync(file).isFile())
  const fd=fs.openSync(file,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try { return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(fs.readFileSync(fd))) }
  finally { fs.closeSync(fd) }
}

// Publish a complete private file without a check-then-rename overwrite race.
function publish(file,state) {
  const temp=path.join(path.dirname(file),'.bindings-'+randomUUID())
  const fd=fs.openSync(temp,'wx',0o600)
  try {
    try { fs.writeFileSync(fd,JSON.stringify(state,null,2)+'\n'); fs.fsyncSync(fd) }
    finally { fs.closeSync(fd) }
    fs.linkSync(temp,file)
  } finally { fs.unlinkSync(temp) }
}

function main() {
  const string={type:'string',multiple:true}
  const {values}=parseArgs({options:{state:string,receipt:string,out:string}})
  for (const name of ['state','receipt','out']) check(values[name]?.length===1 && values[name][0])
  const items=receiptItems(read(values.receipt[0])),state=read(values.state[0]),graph=indexGraph(state)
  const changes=[],skipped=[]
  let unchanged=0
  // Decide against a single immutable view, independent of receipt order.
  for (const [index,i] of items.entries()) {
    const target=graph.targets.get(pair(i.pageId,i.nodeId))
    const reason=inspect(state,graph,target,i)
    if (!reason) changes.push([target,i])
    else if (reason==='unchanged') unchanged++
    else skipped.push({index,reason})
  }
  guardBotBaselines(state,changes)
  for (const [target,i] of changes) bind(target,i)
  publish(values.out[0],state)
  console.log(JSON.stringify({ok:true,applied:changes.length,unchanged,skipped}))
}

try { main() } catch {
  console.error('未完成转换，请核对原始图、导入回执及未使用的输出路径。用法 apply-direct-bindings.mjs --state FILE --receipt FILE --out FILE')
  process.exitCode=1
}
