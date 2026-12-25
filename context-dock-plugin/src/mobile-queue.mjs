import {restricted,steerFields} from './mobile-steer.mjs'
import {isDeepStrictEqual} from 'node:util'
import {createHmac} from 'node:crypto'

export const queueAction='mindflow.queue'
const valid=s=>typeof s==='string' && !!s.trim() && s.length<=256 && !/[\p{C}]/u.test(s)
const revision=v=>Number.isSafeInteger(v) && v>=0 && v<Number.MAX_SAFE_INTEGER
const refuse=()=>{throw Object.assign(Error('请刷新并核对原会话及待发队列，勿重复操作'),{statusCode:409,mobileSafe:true})}
const keys=['pageId','nodeId','expectedQueueRevision','op']

export function checkQueue(input) {
  if (!input || typeof input!=='object' || Array.isArray(input) ||
      !['resume','merge','remove','withdraw','reorder','sendNow'].includes(input.op) ||
      !valid(input.pageId) || !valid(input.nodeId) ||
      !revision(input.expectedQueueRevision)) refuse()
  const fields=[...keys]
  if (input.op!=='merge' || Object.hasOwn(input,'expectedSessionId')) {
    if (!valid(input.expectedSessionId)) refuse()
    fields.push('expectedSessionId')
  }
  if (input.op!=='resume' && input.op!=='merge') {
    if (typeof input.itemId!=='string' || !/^[a-f0-9]{64}$/.test(input.itemId)) refuse()
    fields.push('itemId')
  }
  if (input.op==='reorder') {
    if (!['up','down'].includes(input.dir)) refuse()
    fields.push('dir')
  }
  if (Object.keys(input).length!==fields.length || !fields.every(k=>Object.hasOwn(input,k))) refuse()
}

// Hub remove/reorder can also wake the drain loop. Never let a phone
// indirectly release a delegation, an unconfirmed send or a hidden payload.
const plainFields=new Set(['id','text','createdAt','expectedHost','expectedSessionId','imageMeta','fileMeta','role','kind','accessLimit'])
const idle=s=>['idle','done','interrupted'].includes(s)
const unsafe=n=>n.hasPendingApproval || n.journal?.hasPendingQueue || n.hasPendingQuestion || n.pendingQuestion || n.pendingQuestionKey || n.pendingApproval ||
  n.sessionOccupied || n.sessionBlocked || n.blocked || n.recovery || n.hasPendingQueue

// Withdrawal can return the complete original. Recheck its audience on the
// receipt even when the last item has gone and there are no controls left.
function queueOwner(n,owner) {
  const {host,session}=owner
  return owner.hub && !owner.uncertain && !owner.executionConflict && !restricted(n) && !restricted(session) &&
    valid(host) && !['local','auto'].includes(host) && valid(n.orcaSessionId) &&
    n.runtime==='direct' && session?.runtime==='direct' && n.agent===session.agent &&
    ['codex','antigravity'].includes(n.agent) && !n.executionPending && !n.executionUnconfirmed &&
    !n.planId && !n.parentPlanId && !n.handoffFrom
}

export function queueControls(n,owner,pageId,device,preview) {
  const items=n.messageQueue
  const rev=n.queueRevision
  const {host,session}=owner
  if (!queueOwner(n,owner) || !valid(device?.hash) || unsafe(n) || unsafe(session) ||
      n.queueFailure || !revision(rev) || !Array.isArray(items) || !items.length || items.length>20 ||
      ![n.liveState,session.state].every(s=>idle(s) || s==='working') ||
      new Set(items.map(q=>q?.id)).size!==items.length) return
  const attachments=items.some(q=>q?.imageMeta?.length || q?.fileMeta?.length)
  const texts=[]
  for (const q of items) {
    if (!valid(q?.id) || /^q_mcp_/i.test(q.id) || q.expectedSessionId!==n.orcaSessionId ||
        q.expectedHost!==host || q.accessLimit!==undefined && q.accessLimit!=='default' ||
        q.role!==undefined && q.role!=='user' || q.kind!==undefined && q.kind!=='message' ||
        Object.keys(q).some(k=>!plainFields.has(k)) || typeof q.text!=='string' ||
        [q.imageMeta,q.fileMeta].some(a=>a!==undefined && !Array.isArray(a))) return
    // Apply the same content checks without ever projecting attachment names or bodies.
    const text=preview(n,attachments?{...q,imageMeta:[],fileMeta:[]}:q)
    if (!text && (q.text.trim() || !(q.imageMeta?.length || q.fileMeta?.length))) return
    texts.push(text)
  }
  const merge=items.length>1 && !n.executionTarget && !n.executionAttempt &&
    items.map(q=>q.text).join('\n\n').length<=12000 && {canMergeQueue:true}
  // A whole-queue capability never grants per-item handles or resume.
  if (attachments) return merge?{queueRevision:rev,...merge}:undefined
  const turn=steerFields(n,owner,pageId,device)
  const ready=idle(n.liveState) && idle(session.state)
  // A busy handle must expire even if a turn ends without changing the queue.
  const binding=ready?[]:[turn?.steerToken || 'busy']
  const rows=[]
  for (const q of items) {
    const text=texts[rows.length]
    const itemId=createHmac('sha256',device.hash)
      .update(JSON.stringify(['queue',pageId,n.id,n.orcaSessionId,host,rev,q.id,...binding,...(q.accessLimit?['limit:default']:[])])).digest('hex')
    // A preview folds whitespace and strips controls. Only return safe original text verbatim.
    const canWithdraw=!/[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(q.text.replace(/[\t\r\n]/g,''))
    rows.push({itemId,text,canRemove:true,...(canWithdraw && {canWithdraw:true}),
      canMoveUp:rows.length>0,canMoveDown:rows.length+1<items.length,
      canSendNow:ready || !!turn,...(turn && {canSteer:true})})
  }
  return {...merge,queueRevision:rev,canResumeQueue:n.queuePaused===true,queueItems:rows}
}

export function resolveQueue(input,node,controls) {
  checkQueue(input)
  if (!controls || node.orcaSessionId!==input.expectedSessionId ||
      controls.queueRevision!==input.expectedQueueRevision) refuse()
  const {op}=input
  if (op==='merge') {
    if (!controls.canMergeQueue) refuse()
    return {...input}
  }
  if (op==='resume') {
    if (!controls.canResumeQueue) refuse()
    return {...input}
  }
  if (!controls.queueItems) refuse()
  const index=controls.queueItems.findIndex(row=>row.itemId===input.itemId)
  const row=controls.queueItems[index]
  if (!row || !(op==='remove'?row.canRemove:op==='withdraw'?row.canWithdraw:op==='sendNow'?row.canSendNow:
      input.dir==='up'?row.canMoveUp:row.canMoveDown)) refuse()
  return {...input,itemId:node.messageQueue[index].id,
    ...(op==='sendNow' && row.canSteer && {expectedTurnId:node.steerTurnId})}
}

export function verifyQueueResult(input,before,after,withdrawn,owner) {
  if (after.orcaSessionId!==input.expectedSessionId || after.runtime!=='direct' ||
      input.expectedTurnId!==undefined && after.agent!==before.agent ||
      (after.sessionHost || after.launchedHost || after.host)!==(before.sessionHost || before.launchedHost || before.host) ||
      !revision(after.queueRevision) || after.queueRevision<=input.expectedQueueRevision) refuse()
  const items=after.messageQueue ?? []
  if (!Array.isArray(items)) refuse()
  if (input.op==='merge') {
    const originals=before.messageQueue, merged=items[0]
    // The Hub can tighten permissions at merge time, never relax a prior limit.
    const limited=originals.some(q=>q.accessLimit==='default')
    if (items.length!==1 || !merged || !!after.queuePaused!==!!before.queuePaused ||
        merged.expectedHost!==originals[0].expectedHost || merged.expectedSessionId!==input.expectedSessionId ||
        merged.text!==originals.map(q=>q.text).join('\n\n') ||
        (merged.accessLimit!=='default' && (limited || merged.accessLimit!==undefined)) ||
        ['imageMeta','fileMeta'].some(k=>!isDeepStrictEqual(merged[k] ?? [],originals.flatMap(q=>q[k] ?? [])))) refuse()
  } else if (input.op==='resume') {
    if (after.queuePaused) refuse()
  } else if (input.op==='reorder') {
    const order=before.messageQueue.map(q=>q.id)
    const from=order.indexOf(input.itemId)
    const to=from+(input.dir==='up'?-1:1)
    const [item]=order.splice(from,1)
    order.splice(to,0,item)
    if (items.length!==order.length || items.some((q,i)=>q.id!==order[i])) refuse()
  } else if (items.some(q=>q.id===input.itemId)) refuse()
  if (input.op==='withdraw') {
    const original=before.messageQueue.find(q=>q.id===input.itemId)
    if (!queueOwner(after,owner) || after.agent!==before.agent || !original || withdrawn?.id!==original.id || withdrawn.text!==original.text ||
        withdrawn.accessLimit!==original.accessLimit ||
        [withdrawn.images,withdrawn.files,withdrawn.imageMeta,withdrawn.fileMeta]
          .some(a=>a!==undefined && (!Array.isArray(a) || a.length)) ||
        Object.keys(withdrawn).some(k=>!plainFields.has(k) && k!=='images' && k!=='files') ||
        ['expectedHost','expectedSessionId','role','kind'].some(k=>Object.hasOwn(withdrawn,k) && withdrawn[k]!==original[k])) refuse()
    return withdrawn.text
  }
}
