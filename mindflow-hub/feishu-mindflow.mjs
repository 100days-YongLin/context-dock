import {setTimeout as delay} from 'node:timers/promises'
import {isDirectSid} from './direct-store.mjs'
import {validateDirectModel} from './direct-models.mjs'
import {freshHeartbeat,isWorkerOnline} from './hub-worker-routing.mjs'

const refuse=()=>{throw Object.assign(Error('群任务绑定或权限不可用'),{notSent:true})}
const blocked=n=>n.sessionBlocked || n.queuePaused || n.messageQueue?.length || n.executionPending ||
  n.executionUnconfirmed || n.handoffFrom || n.pendingApproval || n.hasPendingApproval ||
  n.hasPendingQuestion || n.pendingQuestion || n.planId || n.parentPlanId || n.hidden
const privateText=/(?:\b(?:bearer|token|password|secret|api[ _-]?key|app[ _-]?secret)\s*[:=： ]\s*\S+|(?:密钥|密码|令牌)\s*[:=：]\s*\S+|\b(?:sk|ghp|xox[baprs])[-_][\w-]{8,}|-----BEGIN .*PRIVATE KEY|(?:file:\/\/|\/(?:Users|home|private|etc|var|tmp|root)\/|~\/|[A-Za-z]:\\)|open-apis\/bot\/v2\/hook\/|orca_session_id:|<\/?(?:think|tool_call|system)\b)/iu

export function validGroupInput(text) {
  return !/^[\p{Cf}\s]*(?:[/／]|【后台浏览器)/u.test(text) && !privateText.test(text)
}

// Only the authenticated binding supplies the node. A thread is shared by
// trusted participants of one group, never by aliases of its private SID.
export function groupTarget(state,page,node) {
  const sid=node.orcaSessionId || ''
  const dir=node.workDir || page.workDir
  const owner=node.workDir?node.workDirHost:page.projectHost
  if (typeof dir!=='string' || dir==='/' || !dir.startsWith('/') || owner && owner!==node.host ||
      [node.accessMode,node.accessLimit].some(v=>v!==undefined && v!=='default') ||
      !node.host || ['auto','local'].includes(node.host) || node.runtime!=='direct' ||
      (node.launchedAgent && node.launchedAgent!=='codex') || blocked(node) ||
      (sid && (!isDirectSid(sid) || state.pages.some(p=>p.nodes.some(n=>n!==node && n.orcaSessionId===sid))))) return
  return {host:node.host,sid,model:node.model,effort:node.effort,dir,limit:node.accessLimit,
    access:node.accessMode,previous:node.lastAssistantMessage,original:node.prompt}
}

function publicAnswer(result,sid,requestId,sensitive,target) {
  if (result?.orcaSessionId!==sid || result.requestId!==requestId) throw Error()
  if (result.state==='working') return
  const text=result.text?.trim()
  if (result.state!=='done' || !text || text.includes('\0') || text.length>8000 || result.error || result.private || result.reasoning || result.toolCalls ||
      result.hidden || result.partial || result.truncated || sensitive(text) || privateText.test(text) ||
      text.includes(sid) || text.includes(requestId) || (target.dir && target.dir!=='/' && text.includes(target.dir)) ||
      [target.previous,target.original].some(v=>v && (v.trim()===text || v.length>=16 && text.includes(v)))) throw Error()
  return text
}

// Use ordinary node execution, but only read the exact confirmed turn. Never
// sample the live preview, lastAssistantMessage or an arbitrary chat tail.
export async function runGroupTurn({binding,target,requestId,text,card,lookup,workers,runNode,submit,checks,sensitive,signal,pinSession,sessionTaken}) {
  const {pageId,nodeId}=binding
  const {host}=target
  let sid=target.sid
  function check() {
    const current=lookup()
    const w=workers.get(host)
    if (signal.aborted || !current || current.host!==host || current.sid!==sid ||
        !isWorkerOnline(w) || !freshHeartbeat(w) || w.accessMode!=='default' || w.feishuTurnResult!==true) refuse()
    return current
  }
  const live=check()
  function readyToSend() {
    const worker=workers.get(host)
    validateDirectModel(worker,{agent:'codex',model:live.model,effort:live.effort})
    const agent=sid && worker.agents?.find(a=>a.orcaSessionId===sid)
    if (agent && (agent.hasPendingQuestion || agent.pendingApproval || agent.hasPendingApproval ||
        ['blocked','waiting'].includes(agent.state))) refuse()
  }
  readyToSend()
  await card({status:'running',title:'正在执行群任务',text:'使用群共享节点的原会话与工作区，结果将发布到本群。'})
  check()
  const payload={pageId,nodeId,expectedSessionId:sid,runtime:'direct',promptOverride:text,requestId}
  checks.set(requestId,(hostId,job)=>{
    const current=check()
    readyToSend()
    if (hostId!==host || job.node?.id!==nodeId || (job.node.orcaSessionId || '')!==sid ||
        job.node.agent!=='codex' || job.node.runtime!=='direct' || job.command || job.answerQuestion ||
        job.workDir!==live.dir || job.modelChanged || job.chatHandoff || job.forceNewLaunch || job.taskHandoff || job.steer ||
        current.model!==live.model || current.effort!==live.effort || current.dir!==live.dir ||
        current.limit!==live.limit || current.access!==live.access) refuse()
  })
  try {
    // Pin synchronously after saveState, before channel sync can retire the
    // old empty-session grant and invalidate the original card.
    let confirmed=false
    await runNode(payload,receipt=>{
      check()
      if (!isDirectSid(receipt?.orcaSessionId) || (sid && receipt.orcaSessionId!==sid) ||
          receipt.workerId!==host || receipt.delivery!=='confirmed' ||
          receipt.mode!==(sid?'sent':'launched') || receipt.execWorkDir!==live.dir ||
          receipt.agent!=='codex' || receipt.remappedWorkDir || receipt.error || receipt.notSent ||
          receipt.delivered===false || (!sid && sessionTaken(receipt.orcaSessionId))) throw Error()
      return ()=>{
        if (!sid) pinSession(receipt.orcaSessionId)
        sid=receipt.orcaSessionId
        confirmed=true
      }
    })
    if (!confirmed) throw Error()
    checks.set(requestId,(hostId,job)=>{
      check()
      if (hostId!==host || job.node || job.orcaSessionId!==sid) refuse()
    })
    const deadline=Date.now()+15*60*1000
    let wait=500
    while (Date.now()<deadline) {
      check()
      const result=await submit(host,'feishuTurnResult',{orcaSessionId:sid,requestId},15000,true)
      check()
      const answer=publicAnswer(result,sid,requestId,sensitive,live)
      if (answer) return await card({status:'done',title:'群任务完成',text:answer})
      await delay(wait,undefined,{signal})
      wait=Math.min(4000,wait*2)
    }
    throw Error()
  } finally { checks.delete(requestId) }
}
