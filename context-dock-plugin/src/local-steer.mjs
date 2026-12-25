import {directAgents} from './direct-runtime.mjs'
import {runDirect} from './direct-worker.mjs'
import {stoppedQueueSession,liveTurn,steerPayload,steerPolicy,refuse} from './direct-steer-policy.mjs'
import {validateDirect} from './local-engines.mjs'

const worker={id:'local',pasteImages:true,pasteFiles:true,steerAttachments:true}
const current=node=>directAgents().find(a=>a.orcaSessionId===node.orcaSessionId)
export function localResumeLive(node) {
  if ([node.host,node.sessionHost,node.launchedHost].some(h=>h && !['local','auto'].includes(h))) return
  const live=current(node)
  if (live?.state==='interrupted') return stoppedQueueSession(node,live) ? live : undefined
  if (live?.agent===node.agent && ['done','idle','failed'].includes(live.state) &&
      !live.hasPendingQuestion && !live.pendingQuestion && !live.hasPendingApproval && !live.sessionOccupied) return live
}

export function localTurn(node,live,itemId) {
  if ([node.host,node.sessionHost,node.launchedHost].some(h=>h && !['local','auto'].includes(h))) return
  return liveTurn(node,live,itemId)
}

// Only this process can own the current provider connection. Never authorize
// a write from a cached snapshot, or convert a lost turn into a fresh send.
const policy=steerPolicy((node,itemId)=>{
  const live=current(node),turn=localTurn(node,live,itemId)
  if (turn) return {turn,worker,steerImages:live.steerImages===true}
},(node,allowStopped)=>{
  const live=localResumeLive(node)
  if (live && (allowStopped || live.state!=='interrupted')) return {live}
})

export function localQueueTurn(node,item,input) {
  if (input.expectedQueueRevision!==undefined && input.expectedQueueRevision!==(node.queueRevision ?? 0) ||
      input.expectedSessionId!==undefined && input.expectedSessionId!==(node.orcaSessionId ?? '')) refuse(node)
  return policy.queueTurn(node,item,input)
}

export function localSteer(node,input,itemId) {
  if (input.expectedTurnId===undefined && !input.steer) return
  const steer=policy.prepare(node,input,itemId)
  if (!steer) return
  validateDirect(node)
  if (input.expectedSessionId!==undefined && input.expectedSessionId!==node.orcaSessionId) refuse(node)
  const payload=steerPayload(input,steer,node,itemId)
  if (node.accessLimit==='default' || node.messageQueue?.some(q=>q.id===itemId && q.accessLimit==='default'))
    payload.accessLimit='default'
  return async(vaultDir,signal)=>{
    const result=await runDirect(payload,{vaultDir,workerId:worker.id,signal})
    policy.confirm(payload,result,worker.id)
  }
}
