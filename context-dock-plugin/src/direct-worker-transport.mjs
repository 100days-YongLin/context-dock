import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {createHash} from 'node:crypto'
import {questionRef} from './question-relay.mjs'
import {readOrcaHistory} from './history.mjs'
import {sendQuestionAnswer} from './handoff.mjs'

const refused=message=>Object.assign(Error(message),{notSent:true})
const mutation=/^(?:feishuRunnerOnly|feishuInbox|direct:steer|direct:stopTurn|(?:direct:)?(?:runNode|command|handoff|snapshot|restricted|stopNode))$/
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms))

// Heartbeat and poll can race. One execution owns a job until its serialized
// receipt is ready. Never retain the original prompt, history or attachments.
export function workerTransport({hubUrl,workerId,headers,stopped,execute}) {
  const active=new Set(),receipts=new Map()
  let draining=false
  function prune(map) {
    for (const [id,item] of map) if (item.until<=Date.now()) map.delete(id)
    while (map.size>512) map.delete(map.keys().next().value)
  }
  async function post(item,retry) {
    if (item.sending) return
    item.sending=true
    try {
      for (const delay of retry?[0,300,1000,2500]:[0]) {
        if (delay) {
          if (stopped() && !draining) return
          await pause(delay)
          if (stopped() && !draining) return
        }
        try {
          const res=await fetch(hubUrl+'/api/worker/result',{method:'POST',redirect:'error',
            headers:headers(),signal:AbortSignal.timeout(8000),body:item.body})
          if (res.ok) {
            const receipt=await res.json()
            if (receipt?.ok===true) {
              // Older Hubs only confirm transport. An explicit mismatch is
              // terminal but must stay visible as unacknowledged.
              item.done=true
              item.ack=receipt.matched!==false
              return
            }
          }
          if (!res.ok) {
            await res.body?.cancel()
            if (res.status<500 && ![408,429].includes(res.status)) { item.done=true; return }
          }
        } catch { /* A dropped acknowledgement must never repeat the action. */ }
      }
    } finally { item.sending=false }
  }
  function flush() {
    prune(receipts)
    for (const item of receipts.values()) if (!item.done && item.retryUntil>Date.now()) void post(item,draining)
  }
  function activity() {
    prune(receipts)
    return {executing:[...active].filter(id=>!receipts.has(id)).length,
      unacknowledged:[...receipts.values()].filter(item=>!item.ack).length}
  }
  // Keep already-started writes and their bounded result retries alive during
  // graceful CLI shutdown. Never retry the prompt, or switch Hub credentials.
  function drain() {
    draining=true
    flush()
  }
  async function accept(job) {
    if (draining || stopped() || !job?.jobId) return
    if (!mutation.test(job.type)) return execute(job)
    const id=job.jobId
    if (active.has(id)) return
    prune(receipts)
    const prior=receipts.get(id)
    if (prior) return post(prior,false)
    active.add(id)
    try { await execute(job) } finally { active.delete(id) }
  }
  function reply({jobId,type},result) {
    const item={body:JSON.stringify({jobId,workerId,...result}),until:Date.now()+300000,retryUntil:Date.now()+60000}
    const retry=mutation.test(type)
    if (retry) { receipts.set(jobId,item); prune(receipts) }
    return post(item,retry)
  }
  return {accept,reply,flush,activity,drain}
}

export function checkAnswer({node,expectedSessionId:sid,questionId,requestId}) {
  if (!sid || sid!==node.orcaSessionId || typeof questionId!=='string' || !questionId.trim() ||
      (requestId!=null && (typeof requestId!=='string' || !requestId.trim())))
    throw refused('请刷新原会话并重新确认问题')
}

// Use the same claim namespace as the local Dashboard. A restart or a
// second connector must not answer a still-visible question a second time.
export async function answerWorkerQuestion(root,run,payload,signal,read=sid=>readOrcaHistory(run,sid,null,'',{questionOnly:true})) {
  checkAnswer(payload)
  const {node,expectedSessionId:sid,questionId,requestId}=payload
  const dir=path.join(root || os.homedir(),'.mindflow-questions')
  const claims=[]
  let pinned
  function claim(key) {
    const file=path.join(dir,'reply-'+createHash('sha256').update(JSON.stringify(key)).digest('hex'))
    try {
      fs.mkdirSync(dir,{recursive:true,mode:0o700})
      fs.writeFileSync(file,'',{flag:'wx',mode:0o600})
      claims.push(file)
    } catch { throw refused('该问题已提交或无法锁定，请核对原会话') }
  }
  async function checkedRun(args,options) {
    if (args[0]==='agent' && args[1]==='send') {
      const chat=await read(sid).catch(()=>{throw refused('暂时无法核对原问题，未发送，请刷新后再试')})
      const ref=questionRef(sid,chat)
      if (!ref || chat.orcaSessionId!==sid || chat.archived || chat.readOnly ||
          (pinned && pinned!==ref) || (questionId!==chat.pendingQuestion.id && questionId!==ref) ||
          (requestId?.startsWith('opt_') && requestId!=='opt_'+sid+':'+chat.pendingQuestion.ordinal+':'+questionId))
        throw refused('提问已变化，请刷新后再答复')
      if (!pinned) {
        claim(ref)
        if (requestId) claim([sid,requestId])
        pinned=ref
      }
    }
    return run(args,options)
  }
  try {
    return await sendQuestionAnswer(checkedRun,node,sid,node.prompt,{signal,verify:true,reviewed:payload.sessionReviewed})
  } catch (e) {
    if (e.notSent) for (const file of claims) fs.rmSync(file,{force:true})
    throw e
  }
}
