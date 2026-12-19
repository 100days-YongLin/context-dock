// Correlate a direct request or Orca admission with its original receipt. Never persist the
// message, attachments, raw CLI output or provider credentials.
import {createHash} from 'node:crypto'
import {setTimeout as wait} from 'node:timers/promises'
import {isDirectSid} from './direct-store.mjs'

const digest=parts=>createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const token=v=>typeof v==='string' && /^[a-z0-9._:-]{1,256}$/i.test(v)
export const mutationId=v=>typeof v==='string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(v)

export function correlation(sid,chat,requestId) {
  if (isDirectSid(sid)) {
    if (chat || !token(requestId)) return
    const directKey=digest(['direct',requestId])
    return {directKey,id:digest([sid,directKey])}
  }
  if (!token(sid) || sid.startsWith('codex-native:')) return
  if (chat && chat.sessionId!==sid) return
  const key=token(chat?.operationId) && token(chat?.epoch)
    ? {operationId:chat.operationId,epoch:chat.epoch}
    : mutationId(requestId) ? {requestId} : null
  if (key) return {...key,id:digest([sid,key])}
}

export function checkedProof(sid,raw) {
  if (!raw?.id) return
  if (isDirectSid(sid)) {
    const {directKey,id}=raw
    if (typeof directKey==='string' && /^[a-f0-9]{64}$/.test(directKey) &&
        digest([sid,directKey])===id) return {directKey,id}
    return
  }
  const proof=correlation(sid,{sessionId:sid,operationId:raw.operationId,epoch:raw.epoch},raw.requestId)
  if (proof?.id===raw.id) return proof
}

export function bindProof(sid,raw,host) {
  const proof=checkedProof(sid,raw)
  if (proof && host && host!=='auto') return {...proof,host}
}

// A timeout, disconnected socket or busy writer alone says nothing about
// delivery. Retry only an explicit pre-delivery transport rejection.
export async function retryUnsent(send,signal) {
  for (let attempt=0;;attempt++) {
    signal?.throwIfAborted()
    try { return await send() }
    catch (e) {
      if (attempt>=2 || e.notSent!==true || e.sessionBusy || e.sessionBlockReason || e.deliveryProof ||
          e.orchestrationRequestId || !/^(ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN|ENETDOWN|ECONNRESET|ETIMEDOUT|ENOTFOUND|runtime_unavailable|runtime_timeout)$/.test(e.code)) throw e
      await wait(250*2**attempt,undefined,{signal})
    }
  }
}


const index=sid=>digest(['orca',sid])
const version=group=>digest(group.map(n=>[n.id,n.host,n.launchedHost,n.sessionHost,n.sessionBlockedAt,n.queueRevision,n.sessionBlockCause]))
const checkVersion=(group,proof)=>proof.directKey
  ? digest([version(group),proof.host,proof.id]) : version(group)
const notice=state=>({state,reason:'receipt'})
export function discardCheck(state,sid) {
  if (!state.deliveryChecks) return
  delete state.deliveryChecks[index(sid)]
  if (!Object.keys(state.deliveryChecks).length) delete state.deliveryChecks
}

export function cancelCheck(state,sid) {
  if (!state.deliveryChecks?.[index(sid)]) return
  discardCheck(state,sid)
  for (const page of state.pages) for (const n of page.nodes) {
    if (n.orcaSessionId===sid && n.recovery?.reason==='receipt') n.recovery=notice('failed')
  }
}

function matchesRuntime(n,sid,host) {
  if (!isDirectSid(sid)) return n.runtime!=='direct'
  return (!n.runtime || n.runtime==='direct') && host && host!=='auto' &&
    [n.host,n.sessionHost,n.launchedHost].every(value=>!value || value==='auto' || value===host)
}

export function scheduleCheck(state,sid,group,proof) {
  discardCheck(state,sid)
  const safe=proof && group.length && group.every(n=>matchesRuntime(n,sid,proof.host) && !n.queueFailure && !n.messageQueue?.length &&
    (!n.launchedHost || n.launchedHost==='auto' || n.launchedHost===proof.host))
  if (safe) {
    state.deliveryChecks ??= {}
    state.deliveryChecks[index(sid)]={...proof,version:checkVersion(group,proof)}
  }
  for (const n of group) n.recovery=notice(safe?'checking':'failed')
}

const checking=new Set()
const blocked=a=>!a || a.sessionOccupied || a.hasPendingQueue || a.hasPendingQuestion ||
  a.journal?.hasPendingQueue || !['idle','done'].includes(a.state) || a.lastError

function eligible(state,sid) {
  const stored=state.deliveryChecks?.[index(sid)]
  const proof=checkedProof(sid,stored)
  if (!proof || !stored.host) return
  const group=state.pages.flatMap(p=>p.nodes).filter(n=>n.orcaSessionId===sid)
  if (!group.length || checkVersion(group,stored)!==stored.version || group.some(n=>!n.sessionBlocked ||
      !n.queuePaused || n.queueFailure || !matchesRuntime(n,sid,stored.host) || n.messageQueue?.length ||
      n.recovery?.reason!=='receipt')) return
  return {group,proof,host:stored.host,version:stored.version}
}

// Revalidate inside the transaction. A late response must not undo a manual
// pause, queue edit, new incident or changed session/worker binding.
function update(save,sid,candidate,delivery,changed) {
  let updated=false
  save(current=>{
    const fresh=eligible(current,sid)
    if (!fresh || fresh.version!==candidate.version || fresh.host!==candidate.host ||
        fresh.proof.id!==candidate.proof.id) return current
    const terminal=['confirmed','returned','occupied'].includes(delivery)
    if (terminal) discardCheck(current,sid)
    for (const n of fresh.group) {
      if (delivery==='confirmed') {
        delete n.sessionBlocked
        delete n.sessionBlockedAt
        delete n.sessionBlockCause
        delete n.sessionBlockReason
        delete n.sessionBlockKey
        delete n.queuePaused
        delete n.recovery
      } else {
        n.recovery=notice('failed')
        if (terminal) {
          n.sessionBlockCause=delivery
          n.sessionBlockReason=delivery==='occupied'?'会话被其他窗口占用，请核对原会话':'Orca 已退回消息，未送达，请核对原会话'
        }
      }
      if (terminal) n.queueRevision++
    }
    updated=true
    return current
  })
  if (updated) changed?.()
}

export async function reconcile({read,save,agents,probe,changed}) {
  try {
    const state=read()
    if (!state.deliveryChecks || !Object.keys(state.deliveryChecks).length) return
    const sessions=new Set(state.pages.flatMap(p=>p.nodes.filter(n=>n.sessionBlocked).map(n=>n.orcaSessionId)))
    for (const sid of sessions) {
      const candidate=eligible(state,sid)
      if (!candidate) continue
      const {proof,host}=candidate
      const key=digest([host,proof.id,candidate.version])
      if (checking.has(key)) continue
      const available=()=>{
        const live=agents.get(sid)
        return !blocked(live) && live.orcaSessionId===sid && (isDirectSid(sid)
          ? live._workerId===host && (!live.runtime || live.runtime==='direct')
          : (live._workerId || live._hostKey)===host)
      }
      if (!available()) {
        if (candidate.group.some(n=>n.recovery.state==='checking')) update(save,sid,candidate,undefined,changed)
        continue
      }
      checking.add(key)
      let delivery
      try {
        // Hub probes require the original workerId on the transport envelope.
        // Older workers omit the redundant id inside the result.
        const result=await probe(host,{orcaSessionId:sid,proof})
        if (result?.orcaSessionId===sid && result.proofId===proof.id &&
            (result.workerId===undefined || result.workerId===host) && available() &&
            (!isDirectSid(sid) || result.delivery==='confirmed')) delivery=result.delivery
      } catch { /* Offline or incompatible worker. Keep protection. */ }
      finally { setTimeout(()=>checking.delete(key),5000).unref() }
      if (['confirmed','returned','occupied'].includes(delivery) ||
          candidate.group.some(n=>n.recovery.state==='checking')) update(save,sid,candidate,delivery,changed)
    }
  } catch { /* A read or transaction failure never authorizes a send. */ }
}
