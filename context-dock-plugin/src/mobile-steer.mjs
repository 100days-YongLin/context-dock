import {createHmac,timingSafeEqual} from 'node:crypto'

const id=(v,max=256)=>typeof v==='string' && v.length<=max && !!v.trim() && v.trim()===v && !/[\p{C}\p{Zl}\p{Zp}]/u.test(v)
export const staleItem=(n,item)=>
  item?.expectedSessionId!==undefined && item.expectedSessionId!==(n.orcaSessionId ?? '') ||
  item?.expectedHost!==undefined && item.expectedHost!==(n.sessionHost || n.launchedHost || n.host)
export const restricted=n=>!!(n?.readOnly || n?.archived || n?.hidden || n?.private || n?.repoHidden)
const blocked=n=>n.hasPendingQuestion || n.pendingQuestionKey || n.pendingQuestion || n.pendingApproval ||
  n.blocked || n.sessionBlocked || n.sessionOccupied || n.recovery || n.hasPendingQueue || n.hasPendingApproval ||
  n.journal?.hasPendingQueue || n.queuePaused || restricted(n)
const refuse=()=>{throw Object.assign(Error('当前轮次已变化或不支持插队，请刷新核对，勿重复发送'),{statusCode:409,mobileSafe:true})}
const turnLease=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

// The Hub is the only authority for a steerable turn. Never infer it from
// working status, the last message, or a client-supplied provider identifier.
export function steerFields(n,owner,pageId,device) {
  const {host,session}=owner
  if (!id(n.steerTurnId,512) || !owner.hub || owner.uncertain || owner.executionConflict ||
      !id(device?.hash) || !id(device.id) || !id(pageId) || !id(n.id) || !id(n.orcaSessionId) ||
      !id(host) || ['auto','local'].includes(host) || n.runtime!=='direct' || !['codex','antigravity'].includes(n.agent) ||
      session?.runtime!=='direct' || session.agent!==n.agent || n.liveState!=='working' || session.state!=='working' ||
      blocked(n) || blocked(session) || n.launchedAgent && n.launchedAgent!==n.agent ||
      n.executionTarget || n.executionAttempt || n.planId || n.parentPlanId || n.handoffFrom || n.executionPending ||
      n.executionUnconfirmed || n.queueFailure || n.messageQueue?.some(q=>q?.sendError || staleItem(n,q))) return
  // Keep existing Codex handles valid. ACP requires the Hub's live UUID lease
  // and the selected Worker's engine capability, never a saved model label.
  const acp=n.agent==='antigravity'
  if (acp && (owner.device?.directEngines?.antigravity!==true || !turnLease.test(n.steerTurnId) ||
      session.steerTurnId!==undefined && session.steerTurnId!==n.steerTurnId)) return
  const steerToken=createHmac('sha256',device.hash)
    .update(JSON.stringify([acp?'steer:antigravity':'steer',device.id,pageId,n.id,host,n.orcaSessionId,n.steerTurnId])).digest('hex')
  return {canSteer:true,steerToken}
}

export function steerMutation(n,owner,input,device) {
  const {pageId,nodeId,expectedSessionId,requestId,steerToken}=input
  const prompt=typeof input.promptOverride==='string'?input.promptOverride.trim():''
  // A desktop image lease does not grant uploads through a mobile text token.
  // Reject attachment fields before constructing the text-only Hub mutation.
  if (input.steer!==true || input.answerQuestion || input.questionId!==undefined ||
      ['images','files','imageMeta','fileMeta'].some(key=>Object.hasOwn(input,key)) ||
      input.runtime!==undefined && input.runtime!=='direct' || !id(requestId,128) || !prompt || prompt.length>12000 ||
      /^\/|^【后台浏览器|\0/.test(prompt) || expectedSessionId!==n.orcaSessionId || nodeId!==n.id ||
      typeof steerToken!=='string' || !/^[a-f0-9]{64}$/.test(steerToken)) refuse()
  const current=steerFields(n,owner,pageId,device)
  if (!current || !timingSafeEqual(Buffer.from(steerToken),Buffer.from(current.steerToken))) refuse()
  return {pageId,nodeId,expectedSessionId,requestId:'mobile:'+device.id+':'+requestId,
    runtime:'direct',promptOverride:prompt,steer:true,expectedTurnId:n.steerTurnId}
}
