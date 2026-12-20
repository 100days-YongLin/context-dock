import {bindProof,checkedProof,correlation,discardCheck,idleStamp,mutationId,oncePerRequest,reconcile,retryUnsent,scheduleCheck,transientUnsent} from './direct-delivery-proof.mjs'
import {isDirectSid} from './direct-store.mjs'
import {directReceipt} from './direct-receipt.mjs'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {setTimeout as wait} from 'node:timers/promises'
import {claimDispatch} from './mindflow-lock.mjs'
import {querySqliteJson,readOrcaHistory} from './history.mjs'

const occupied='会话被其他窗口或进程占用，请先退出占用端，再核对原会话与待发消息后手动恢复'
const unknown='Orca 投递结果未知，请核对原会话和待发消息后手动恢复，勿重复发送'
const directUnknown='直连投递结果未知，请核对原会话和待发消息后手动恢复，勿重复发送'
const returned='Orca 已退回消息，未送达，请核对原会话与待发消息后手动恢复'
const queued='Orca 已排队，尚未确认送达，请核对原会话和待发消息后手动恢复，勿重复发送'
export const isOccupied=value=>/conversationOpenElsewhere|active[ _-]?writer|another (?:codex )?window.{0,55}conversation open|conversation (?:is )?(?:already )?open (?:elsewhere|in another)|会话被其他窗口|会话已被占用/i.test(String(value))
const hold=(reason,key)=>Object.assign(Error(reason),{sessionBlockReason:reason,failureKey:key})
export const busy=()=>Object.assign(Error('该会话正在派发执行中，请勿重复点击'),{notSent:true,sessionBusy:true})
export function claimSession(root,sid) {
  if (!sid) return ()=>{}
  root ||= os.homedir()
  fs.mkdirSync(root,{recursive:true,mode:0o700})
  return claimDispatch(root,null,'session:'+sid)
}

const aliases=(state,sid)=>state.pages.flatMap(p=>p.nodes).filter(n=>sid && n.orcaSessionId===sid)
export function assertAvailable(state,sid) {
  if (!sid) return
  const blocked=aliases(state,sid).find(n=>n.sessionBlocked)
  if (blocked) throw Object.assign(Error(blocked.sessionBlockReason || occupied),{notSent:true})
}

// Only fixed classifications and validated receipt identifiers may survive a Worker error.
function pauseSession(state,sid,reason,key,stage,proof) {
  const group=aliases(state,sid)
  const eligible=group.every(n=>!n.sessionBlocked && !n.queuePaused && !n.queueFailure)
  let changed=false
  const at=Date.now()
  const cause=reason===occupied?'occupied':reason===queued?'queued':reason===returned?'returned':stage
  for (const n of group) {
    if (key && n.sessionReviewed===key && !n.sessionBlocked) continue
    if (n.sessionBlocked && n.sessionBlockKey===key && n.sessionBlockReason===reason) continue
    changed=true
    n.sessionBlockedAt=at
    n.sessionBlockCause=cause
    n.sessionBlocked=true
    n.sessionBlockReason=reason
    n.sessionBlockKey=key
    n.queuePaused=true
    n.queueRevision=(n.queueRevision || 0)+1
  }
  if (changed) {
    if (reason===directUnknown || reason===unknown || reason===queued) scheduleCheck(state,sid,group,eligible && proof)
    else {
      discardCheck(state,sid)
      for (const n of group) if (n.recovery?.reason==='receipt') delete n.recovery
    }
  }
  return state
}

export function observeSession(state,sid,live) {
  if (!sid || !live) return
  if (live.sessionOccupied || isOccupied(live.lastError) || isOccupied(live.journal?.errorEntry?.detail))
    pauseSession(state,sid,occupied,sid+':'+(live.failureKey || 'occupied'))
}

export function reviewSession(state,node,input) {
  const sid=node.orcaSessionId
  const group=aliases(state,sid)
  if (!group.some(n=>n.sessionBlocked)) {
    if (input.reviewed || input.expectedSessionId && input.expectedSessionId!==sid) throw Error('会话状态已变更，请刷新后再核对')
    return false
  }
  if (input.reviewed!==true || input.expectedSessionId!==sid) throw Error('请先核对占用端、原会话和待发消息，再手动恢复')
  discardCheck(state,sid)
  for (const n of group) {
    if (n.recovery?.reason==='receipt') delete n.recovery
    if (n.sessionBlockKey) n.sessionReviewed=n.queueResumeKey=n.sessionBlockKey
    delete n.sessionBlocked
    delete n.sessionBlockedAt
    delete n.sessionBlockCause
    delete n.sessionBlockReason
    delete n.sessionBlockKey
    delete n.queuePaused
    delete n.queueFailure
    n.queueRevision=(n.queueRevision || 0)+1
    // Reviewing an incident never authorizes replay of a previous command.
    for (const item of n.messageQueue || []) item.sendError ||= '请核对原会话后手动发送或移除'
  }
  return true
}

export function recordDispatchError(save,sid,error) {
  return recordFailure(save,sid,error,'local_unconfirmed')
}

const proofFailures=new Set(['cli_unknown','receipt_missing','journal_pending','journal_unavailable','history_unconfirmed'])
function recordFailure(save,sid,error,stage,host='local',directProof) {
  const direct=isDirectSid(sid)
  const proof=stage==='receipt_mismatch'?undefined:bindProof(sid,direct?directProof:error.deliveryProof,host)
  if (!direct && proofFailures.has(error.proofFailure)) stage=error.proofFailure
  let reason=[occupied,unknown,returned,queued].find(r=>error.sessionBlockReason===r || error.message?.includes(r)) ||
    (isOccupied(error.code) || isOccupied(error.message) ? occupied :
      !error.notSent && /已领取任务|结果未知|回执显示答复已排队|operation_unknown|ownership_unknown|may already have reached/i.test(error.message) ? unknown : '')
  if (direct && (stage==='hub_claim_timeout' || reason && reason!==occupied)) reason=directUnknown
  if (reason && sid) {
    save(state=>pauseSession(state,sid,reason,error.failureKey,stage,proof))
    error.message=reason
    error.sessionBlockReason=reason
  }
}

// Follow just this command in its original epoch, never the newest queue card.
const database=()=>path.join(process.env.ORCA_USER_DATA_PATH || path.join(os.homedir(),'Library/Application Support/orca'),'agent-session-domain.db')
const enabled=db=>process.env.CONTEXT_DOCK_DISABLE_ORCA_DB!=='1' && !process.env.ORCA_PLUGIN_CHECK && fs.existsSync(db)
const literal=value=>"'"+value.replaceAll("'","''")+"'"
export async function journalDelivery(db,chat,{recheck=false}={}) {
  const {operationId,sessionId,epoch}=chat
  if (![operationId,sessionId,epoch].every(v=>typeof v==='string' && v.length && v.length<=256 && !v.includes('\0'))) return
  const [row,...rest]=await querySqliteJson(db,`
    WITH receipt AS (
      SELECT session_id, json_extract(result_json,'$.kind') AS kind,
        json_extract(result_json,'$.sequence') AS seq,json_extract(result_json,'$.epoch') AS receipt_epoch,
        json_extract(result_json,'$.messageId') AS mid
      FROM agent_session_command_receipts WHERE status='accepted' AND operation_id=${literal(operationId)}
        AND session_id=${literal(sessionId)})
    SELECT r.kind,a.dispatch_state AS dispatch,q.state AS card,
      EXISTS(SELECT 1 FROM journal_queue_cards pending WHERE pending.session_id=r.session_id AND pending.epoch=s.epoch
        AND pending.state NOT IN ('dispatched','withdrawn','cleared','cancelled','failed')) AS has_pending,
      (SELECT j.ordinal FROM journal_items j WHERE j.session_id=r.session_id AND j.epoch=s.epoch
       AND j.kind='status' AND j.sequence>a.submitted_sequence
       AND (a.dispatch_state='rejected' OR q.state='returned')
       AND NOT EXISTS (SELECT 1 FROM journal_submission_attempts b WHERE b.session_id=r.session_id
         AND b.epoch=s.epoch AND b.submitted_sequence>a.submitted_sequence AND b.submitted_sequence<=j.sequence) AND
       (lower(j.payload_json) LIKE '%conversationopenelsewhere%' OR lower(j.payload_json) LIKE '%active writer%'
        OR lower(j.payload_json) LIKE '%another codex window%') ORDER BY j.ordinal DESC LIMIT 1) AS conflict
    FROM receipt r JOIN journal_chat_state s ON s.session_id=r.session_id AND s.epoch=${literal(epoch)}
    LEFT JOIN journal_submission_attempts a ON a.session_id=r.session_id AND a.epoch=s.epoch AND a.current=1
      AND ((r.kind='journal-row' AND r.receipt_epoch=s.epoch AND a.submitted_sequence=r.seq)
        OR (r.kind='queued-draft' AND a.message_id=r.mid))
    LEFT JOIN journal_queue_cards q ON q.session_id=r.session_id AND q.epoch=s.epoch AND q.message_id=coalesce(a.message_id,r.mid)
    WHERE (r.kind='journal-row' AND r.receipt_epoch=s.epoch) OR (r.kind='queued-draft' AND (r.receipt_epoch IS NULL OR r.receipt_epoch=s.epoch))`,{timeout:800,liveOnly:true})
  if (!row || rest.length) return
  if (row.conflict!=null) throw hold(occupied,sessionId+':'+epoch+':'+row.conflict)
  if (['returned','withdrawn','cancelled','failed'].includes(row.card) || row.dispatch==='rejected') throw hold(returned)
  if ((row.card && row.card!=='dispatched') || (recheck && row.has_pending)) return 'queued'
  if (row.dispatch==='accepted' || (!row.dispatch && row.kind==='queued-draft' && row.card==='dispatched')) return 'confirmed'
  return 'pending'
}

function receiptStatus(result,sid,worker=false) {
  const records=[result,result?.outcome,result?.receipt,result?.outcome?.receipt].filter(Boolean)
  const values=records.flatMap(r=>[r.status,r.delivery,worker && r.mode==='sent'?undefined:r.mode,r.deliveryMode,r.state,r.dispatchState,r.kind])
  if (records.some(r=>isOccupied(r.code) || isOccupied(r.message) || isOccupied(r.error?.message))) throw hold(occupied)
  if (records.some(r=>r.orcaSessionId && r.orcaSessionId!==sid)) throw hold(unknown)
  if (records.some(r=>r.returned===true) || values.includes('returned')) throw hold(returned)
  if (records.some(r=>r.accepted===false || r.ok===false) || values.some(v=>['rejected','refused','failed'].includes(v)))
    throw Object.assign(Error('Orca 拒绝派发，未发送'),{notSent:true})
  if (values.some(v=>/unknown|unproven|timed_out|in_doubt/i.test(v))) throw hold(unknown)
  if (records.some(r=>r.queued===true) || values.some(v=>/^(?:queue|queued|queued_or_sent|admitted_queued)$/i.test(v))) return 'queued'
  if (values.some(v=>['accepted','admitted_submitted'].includes(v)) || result?.accepted===true) return 'pending'
  if (records.some(r=>r.delivered===true) || values.some(v=>['delivered','sent','confirmed','dispatched'].includes(v))) return 'confirmed'
}

// Recover a lost CLI response only by its original mutation UUID. This DB is
// admission evidence only. The matching journal attempt must still dispatch.
async function admittedChat(db,sid,requestId) {
  const rows=await querySqliteJson(path.join(path.dirname(db),'orchestration.db'),`
    SELECT json_extract(receipt,'$.receipt.chat') AS chat
    FROM mutation_receipts WHERE request_id=${literal(requestId)}
      AND method='agent.send' AND state='completed'
      AND json_extract(receipt,'$.status')='accepted'
      AND json_extract(receipt,'$.receipt.requestId')=request_id
      AND json_extract(receipt,'$.receipt.orcaSessionId')=${literal(sid)}
      AND json_extract(receipt,'$.receipt.chat.sessionId')=${literal(sid)}
    LIMIT 2`,{timeout:800,liveOnly:true})
  if (rows.length===1) return JSON.parse(rows[0].chat)
}

// Workers only read their own databases. No CLI mutation, transcript matching
// or inference from a later successful turn is permitted during recovery.
export async function verifyDelivery({orcaSessionId:sid,proof:raw,mobileProbe}) {
  const proof=checkedProof(sid,raw)
  if (isDirectSid(sid)) return directReceipt(sid,proof,mobileProbe===true)
  const db=database()
  if (!proof || !enabled(db)) return {delivery:'unknown'}
  let delivery
  try {
    const chat=proof.requestId ? await admittedChat(db,sid,proof.requestId)
      : {sessionId:sid,operationId:proof.operationId,epoch:proof.epoch}
    if (chat?.sessionId===sid) delivery=await journalDelivery(db,chat,{recheck:true})
  } catch (e) {
    if (e.sessionBlockReason===returned) delivery='returned'
    if (e.sessionBlockReason===occupied) delivery='occupied'
  }
  return {orcaSessionId:sid,proofId:proof.id,delivery:delivery || 'unknown'}
}

export function recheckSessions(options) {
  return reconcile({...options,probe:options.probe || ((host,payload)=>host==='local' && verifyDelivery(payload))})
}

const uncertain=proofFailure=>Object.assign(hold(unknown),{proofFailure})

export async function sendVerified(run,args,options={},reviewed) {
  const sid=args[2].replace(/^orca_session_id:/,'')
  const selector=args.indexOf('--environment',4)
  const env=selector<0 || args[selector+1]==='local' ? '' : args[selector+1]
  // Explicit sendNow/steer and approval paths have their own claim lifecycle.
  const id=!args.includes('--now',4) && options.requestId
  return oncePerRequest(run,env || 'local',sid,id,()=>verifySend(run,args,options,reviewed,sid,env))
}

async function verifySend(run,args,options,reviewed,sid,env) {
  const read=async()=>{
    let cli
    const chat=await readOrcaHistory(async(a,o)=>cli=await run(a,{...o,timeoutMs:1200,signal:options.signal}),sid,undefined,env).catch(()=>null)
    // The legacy CLI normalizer omits pending fields. Keep them for this
    // check only, without changing the ordinary read or storing a transcript.
    if (chat && cli) {
      for (const k of ['epoch','pendingQuestion','pendingQuestionKey','hasPendingQuestion','pendingApproval','hasPendingApproval','sessionOccupied','hasPendingQueue'])
        if (cli[k]) chat[k]=cli[k]
    }
    return chat
  }
  const before=await read()
  function check(chat) {
    const key=sid+':'+(chat?.failureKey || 'occupied')
    if ((chat?.sessionOccupied || isOccupied(chat?.lastError) || isOccupied(chat?.journal?.errorEntry?.detail)) && reviewed!==key)
      throw hold(occupied,key)
  }
  check(before)
  if (options.signal?.aborted) throw Error('已取消派发')
  const db=database()
  const local=!env && enabled(db)
  let result,requestId
  const stamp=!args.includes('--now',4) && !reviewed && options.retry!==false && idleStamp(before)
  if (options.retryStamp && options.retryStamp!==stamp) throw busy()
  const ready=async()=>{
    const current=await read()
    check(current)
    return stamp===idleStamp(current) && (!options.canRetry || options.canRetry())
  }
  try {
    options.signal?.throwIfAborted()
    // A Hub-connected Worker delegates the retry budget to the Hub, which
    // can see pauses, stops and reconnects. Never multiply both budgets.
    result=stamp && !options.forwardRetry
      ? await retryUnsent(()=>run(args,options),options.signal,ready)
      : await run(args,options)
  }
  catch (e) {
    if (isOccupied(e.code) || isOccupied(e.message)) throw hold(occupied)
    if (stamp && options.forwardRetry && !options.signal?.aborted && transientUnsent(e)) e.retryStamp=stamp
    if (/Nothing was sent|未找到 Orca CLI/.test(e.message)) e.notSent=true
    if (e.notSent) throw e
    if (!env && mutationId(e.orchestrationRequestId) &&
        ['operation_unknown','runtime_timeout','runtime_unavailable','ETIMEDOUT','ECONNRESET','EPIPE'].includes(e.code)) {
      if (!local) throw Object.assign(uncertain('receipt_missing'),{deliveryProof:correlation(sid,null,e.orchestrationRequestId)})
      requestId=e.orchestrationRequestId
    } else if (e instanceof SyntaxError || /timed? ?out|ETIMEDOUT|operation_unknown|ownership_unknown|may already have reached|may have been accepted|结果未知|Orca 命令执行失败|ECONNRESET|EPIPE|socket hang up|fetch failed/i.test([e.code,e.message].join(' '))) throw uncertain('cli_unknown')
    else throw e
  }
  const receipt=result?.receipt || result?.outcome?.receipt || result
  let chat=receipt?.chat
  if (!requestId && receipt?.orcaSessionId===sid && mutationId(receipt.requestId)) requestId=receipt.requestId
  const proof=!env && correlation(sid,chat,requestId)
  let status
  if ([result,result?.outcome,result?.receipt,result?.outcome?.receipt].some(r=>
      (r?.orcaSessionId && r.orcaSessionId!==sid) || (r?.chat?.sessionId && r.chat.sessionId!==sid))) throw uncertain('receipt_missing')
  try { status=receiptStatus(result,sid) }
  catch (e) {
    if (proof && e.sessionBlockReason===unknown) e.deliveryProof=proof
    throw e
  }
  const exact=local && (chat?.operationId || requestId)
  if (status==='confirmed' && !exact) return result
  // Cold starts can take over 10s to hand off. Only extend the wait for a
  // command we can track exactly. Never submit again or infer success from busy.
  const deadline=Date.now()+(exact?20000:6000)
  let failure=exact?'receipt_missing':'history_unconfirmed'
  do {
    if (options.signal?.aborted) throw hold(unknown)
    if (exact) {
      try {
        if (!chat?.operationId && requestId) chat=await admittedChat(db,sid,requestId)
        const proof=chat && await journalDelivery(db,chat)
        if (proof==='confirmed') return result ?? {orcaSessionId:sid,delivery:'confirmed'}
        if (proof==='queued') status=proof
        failure=proof?'journal_pending':'receipt_missing'
      } catch (e) {
        if (e.sessionBlockReason) throw e
        failure='journal_unavailable'
      }
    } else {
      const after=await read()
      check(after)
      // Older CLIs lack operation IDs. Require an exact new user entry and
      // actual assistant/tool activity, never just a queued echo.
      if (before && after && before.epoch===after.epoch) {
        const prev=before.entries, entries=after.entries
        const fresh=entries.slice(prev.length)
        if (prev.every((entry,i)=>JSON.stringify(entry)===JSON.stringify(entries[i])) &&
            fresh[0]?.role==='user' && fresh[0].text===args[3] &&
            (fresh[1]?.role==='assistant' || fresh[1]?.kind==='tool')) return result
      }
      if (!status && !after?.entries?.length) break
    }
    await wait(300)
  } while (Date.now()<deadline)
  const error=status==='queued'?hold(queued):uncertain(failure)
  if (proof) error.deliveryProof=proof
  throw error
}

export function hubDispatch({read,save,dispatch,changed,guardRetry}) {
  const active=new Map()
  const send=async (host,type,payload,...args)=>{
    const sid=type==='runNode' && payload.node?.orcaSessionId
    if (!sid) return dispatch(host,type,payload,...args)
    if (active.has(sid)) throw busy()
    const state=read()
    assertAvailable(state,sid)
    const controller=new AbortController()
    active.set(sid,controller)
    let stage='worker_unconfirmed',proof
    try {
      const reviewed=aliases(state,sid).find(n=>n.sessionReviewed)?.sessionReviewed
      const ordinary=payload.allowRetry!==false && !isDirectSid(sid) && !reviewed && !payload.answerQuestion && !payload.steer &&
        !payload.modelChanged && !payload.forceNewLaunch && !payload.workflow && !payload.questionRelay &&
        !payload.subagentLaunch && !payload.command && !payload.node.queuePaused && !payload.node.messageQueue?.length
      const submit=previous=>{
        const next={...payload,sessionReviewed:reviewed}
        if (previous) {
          const group=aliases(read(),sid)
          if (!group.length || group.some(n=>n.sessionBlocked || n.queuePaused || n.messageQueue?.length ||
              n.hasPendingQuestion || n.pendingQuestion || n.pendingApproval || n.hasPendingApproval)) throw busy()
          guardRetry?.(host,next,controller.signal)
          next.retryStamp=previous.retryStamp
        }
        return dispatch(host,type,next,...args)
      }
      const result=await oncePerRequest(active,host,sid,ordinary && payload.requestId,()=>
        ordinary ? retryUnsent(submit,controller.signal) : submit())
      const mismatch=result?.orcaSessionId && result.orcaSessionId!==sid ||
        result?.workerId && host!=='auto' && result.workerId!==host
      stage=mismatch?'receipt_mismatch':'receipt_unverified'
      if (!mismatch && result?.orcaSessionId===sid && !payload.modelChanged && !payload.forceNewLaunch) {
        const receipt=result.receipt || result.outcome?.receipt
        if (receipt?.orcaSessionId===sid) proof=correlation(sid,receipt.chat,receipt.requestId)
        else if (!receipt) proof=checkedProof(sid,result.deliveryProof)
      }
      if (payload.answerQuestion) {
        const status=receiptStatus(result,sid,true)
        if (status==='queued') throw hold(queued)
        if (status==='pending') throw hold(unknown)
      } else if (!payload.forceNewLaunch && !payload.modelChanged) {
        const status=receiptStatus(result,sid,true)
        if (!result?.orcaSessionId || mismatch) throw hold(unknown)
        if (status==='queued') throw hold(queued)
        if (status!=='confirmed') throw hold(unknown)
      }
      assertAvailable(read(),sid)
      return result
    } catch (e) {
      if (proof && [unknown,queued].includes(e.sessionBlockReason)) e.deliveryProof=proof
      // Only the Hub's original request identifies a direct send. Answers
      // bypass the request ledger and launches write a different session.
      const timeout=e.code==='HUB_CLAIM_TIMEOUT'
      const directProof=timeout && isDirectSid(sid) && !payload.answerQuestion &&
        !payload.modelChanged && !payload.forceNewLaunch && correlation(sid,null,payload.requestId)
      recordFailure(save,sid,e,timeout?'hub_claim_timeout':stage,host,directProof)
      if (e.sessionBlockReason) changed()
      throw e
    } finally { active.delete(sid) }
  }
  send.busy=sid=>active.has(sid)
  send.cancelRetry=sid=>active.get(sid)?.abort(Object.assign(Error('已取消补试'),{notSent:true}))
  return send
}
