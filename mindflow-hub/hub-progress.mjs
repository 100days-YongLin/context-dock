import {isCodexThread} from './codex-native.mjs'
import {resolveSessionOwnerHost} from './handoff.mjs'

// Historical observations only. Never populate the live registry or authorize
// queue delivery from a checkpoint, even immediately after a Hub restart.
const states=new Set(['working','waiting','blocked','idle','done','failed','interrupted','cancelled','stopped'])
const empty=new Map()
const key=(host,sid)=>JSON.stringify([host,sid])
const positive=n=>Number.isSafeInteger(n) && n>0 ? n : 0

function binding(node) {
  if (!node.orcaSessionId || isCodexThread(node) || node.kind==='resource') return
  const host=resolveSessionOwnerHost(node,empty)
  if (host && host!=='auto' && host!=='local') return key(host,node.orcaSessionId)
}

export function pruneProgress(st) {
  if (!st.sessionProgress) return
  const retained=new Set()
  for (const page of st.pages) for (const node of page.nodes) retained.add(binding(node))
  for (const id of Object.keys(st.sessionProgress)) if (!retained.has(id)) delete st.sessionProgress[id]
}

export function progressFor(st,node) {
  const id=binding(node)
  return id && st.sessionProgress?.[id]
}

function record(st,id,agent,event) {
  if (!states.has(agent?.state)) return
  const old=st.sessionProgress?.[id]
  const at=positive(agent.lastActivityAt) || positive(agent.updatedAt)
  if (at && at<old?.lastActivityAt) return
  const next={state:agent.state,lastActivityAt:at || old?.lastActivityAt || 0}
  if (event || old?.event) next.event=event || old.event
  if (old && old.state===next.state && old.lastActivityAt===next.lastActivityAt && old.event===next.event) return
  st.sessionProgress ??= {}
  st.sessionProgress[id]={...next,observedAt:Date.now()}
}

// An old idle sample after restart must not release a queued message.
// queueSession also requires the reported row to be in worker.agents.
export function currentAgents(st,worker) {
  worker.agents=worker.agents.filter(agent=>{
    const previous=st.sessionProgress?.[key(worker.id,agent.orcaSessionId)]
    const at=positive(agent.lastActivityAt) || positive(agent.updatedAt)
    // An undated heartbeat is usable only before the first dated checkpoint.
    return at>=(previous?.lastActivityAt || 0)
  })
  return new Map(worker.agents.map(agent=>[agent.orcaSessionId,agent]))
}

export function observeProgress(st,host,agents) {
  for (const page of st.pages) for (const node of page.nodes) {
    const agent=agents.get(node.orcaSessionId)
    // Optimistic dispatch timestamps come from the Hub clock, not the Worker.
    if (!agent || agent.dispatchAt) continue
    const id=binding(node)
    if (id===key(host,node.orcaSessionId)) record(st,id,agent)
  }
}

export function dispatchedProgress(st,node,host) {
  const id=binding(node)
  if (id && id===key(host,node.orcaSessionId)) {
    st.sessionProgress ??= {}
    const lastActivityAt=st.sessionProgress[id]?.lastActivityAt || 0
    st.sessionProgress[id]={state:'working',observedAt:Date.now(),lastActivityAt}
  }
}

// Only the newest public event's position and type. Never retain the chat
// payload, epoch, tool arguments, tool name, errors or question contents.
export function observeChatProgress(st,save,host,node,chat) {
  const id=binding(node)
  if (!id || id!==key(host,node.orcaSessionId) || !states.has(chat.state)) return
  const last=Array.isArray(chat.entries) && chat.entries.findLast(e=>
    positive(e?.ordinal) && (['tool','question','error'].includes(e.kind) ||
      (e.kind==='message' && ['user','assistant'].includes(e.role))))
  const old=st.sessionProgress?.[id]
  const at=positive(chat.journal?.lastActivityAt) || positive(chat.lastActivityAt) || positive(chat.updatedAt)
  if (at && at<old?.lastActivityAt) return
  const event=last && {ordinal:last.ordinal,kind:last.kind}
  if (old?.state===chat.state && (!at || at===old.lastActivityAt) &&
      (!event || (event.ordinal===old.event?.ordinal && event.kind===old.event.kind))) return
  save(current=>{
    if (current.sessionProgress?.[id]?.observedAt===old?.observedAt)
      record(current,id,{state:chat.state,lastActivityAt:at},event)
    return current
  })
}

// Only apply a live history response after the caller checks heartbeat freshness.
export function syncAgentHistory(agent,sid,chat) {
  const questionKey=chat.pendingQuestion ? sid+':'+chat.pendingQuestion.ordinal : ''
  const {state,failureKey,lastError,lastErrorCode}=chat
  if (agent.state===state && agent.failureKey===failureKey && agent.lastError===lastError &&
      agent.lastErrorCode===lastErrorCode && (agent.pendingQuestionKey || '')===questionKey) return false
  Object.assign(agent,{state,failureKey,lastError,lastErrorCode,
    pendingQuestionTitle:chat.pendingQuestion?.questions?.[0]?.title || '',
    hasPendingQuestion:!!questionKey,pendingQuestionKey:questionKey})
  return true
}
