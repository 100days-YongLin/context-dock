import {isDeepStrictEqual} from 'node:util'
import {liveTurn,steerPolicy,steerPayload,prompt,checkAttachments,refuse} from './direct-steer-policy.mjs'
import {taskScope} from './hub-access.mjs'

// A turn handle exists only in a fresh, unique Worker heartbeat. Never use
// saved progress, an optimistic launch or a PC-supplied node field as proof.
export function hubSteer({workers,fresh,owner,queueSession,read}) {
  function proof(node,itemId) {
    const sid=node.orcaSessionId
    const hosts=new Set([node.sessionHost,node.launchedHost,node.host].filter(h=>h && !['auto','local'].includes(h)))
    if (hosts.size!==1) return
    const worker=workers.get([...hosts][0])
    if (!worker || !fresh(worker) || worker.directEngines?.[node.agent]!==true) return
    const row=worker.queueRows?.get(sid),live=row?.live
    const turn=liveTurn(node,live,itemId)
    if (!turn || !worker.agents.includes(live) || row.state!=='working') return
    try { owner(sid,worker.id) } catch { return }
    const steerImages=node.agent==='antigravity' && live.steerImages===true &&
      worker.steerAttachments===true && worker.pasteImages===true
    return {worker,turn,steerImages}
  }

  function bind(input,steer,pageId,node,itemId) {
    const payload=steerPayload(input,steer,node,itemId)
    const sid=node.orcaSessionId,turn=payload.expectedTurnId
    const selected=itemId && node.messageQueue.find(q=>q.id===itemId)
    const check=worker=>{
      const page=read(false).pages.find(p=>p.id===pageId)
      const current=page?.nodes.find(n=>n.id===node.id)
      const live=current && proof(current,itemId)
      if (!live || live.worker!==worker || live.turn!==turn || current.orcaSessionId!==sid || current.agent!==node.agent ||
          itemId && (current.queueRevision!==node.queueRevision ||
            !current.messageQueue?.some(q=>q.id===itemId && q.expectedSessionId===sid &&
              (!q.expectedHost || q.expectedHost===worker.id) && prompt(q.text,q.imageMeta,q.fileMeta)===payload.node.prompt &&
              isDeepStrictEqual(q,selected)))) refuse(node)
      checkAttachments(current,live,payload.images,payload.files)
    }
    payload[turnGuard]=check
    payload[taskScope]={pageId,nodeId:node.id,expectedSessionId:sid,queueId:itemId}
    return payload
  }
  return {proof,...steerPolicy(proof,queueSession),bind}
}

export const turnGuard=Symbol('live direct turn')
