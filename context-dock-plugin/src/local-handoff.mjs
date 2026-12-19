import {buildTaskHandoff,prepareTaskHandoff} from './handoff.mjs'
import {runtimeOf} from './direct-worker.mjs'
import {requireManaged} from './codex-native.mjs'
import {wouldCreateCycle} from './parents.mjs'

const invalid=()=>Object.assign(Error('无法核对接力来源的上级、会话或设备，请刷新后重新接力'),{notSent:true})

// Never accept the source device or any conversation text from the form.
function sourceFor(page,target,ref,live) {
  if (!ref || !page || !target || target.orcaSessionId || target.planId || runtimeOf(target)!=='direct' ||
      !['auto','local'].includes(target.host) || !ref.nodeId || ref.nodeId!==target.parentId ||
      typeof ref.orcaSessionId!=='string' || !ref.orcaSessionId.trim() || ref.nodeId===target.id) throw invalid()
  const parents=page.nodes.filter(n=>n.id===ref.nodeId)
  const parent=parents[0]
  if (parents.length!==1 || parent.kind==='resource' || parent.planId || parent.orcaSessionId!==ref.orcaSessionId ||
      wouldCreateCycle(page.nodes,target.id,parent.id)) throw invalid()
  requireManaged(parent)
  runtimeOf(parent)
  const current=live?.get(ref.orcaSessionId)?._hostKey
  const owner=parent.sessionHost || parent.launchedHost || parent.host
  if ((owner!=='local' && !(owner==='auto' && current==='local')) ||
      (current && current!=='local') || (parent.launchedHost && !['auto','local'].includes(parent.launchedHost)) ||
      (ref.host!==undefined && ref.host!=='local')) throw invalid()
  return {...parent,sessionHost:'local'}
}

export function localReference(page,target,ref,live) {
  const parent=sourceFor(page,target,ref,live)
  return {nodeId:parent.id,orcaSessionId:parent.orcaSessionId,host:'local'}
}

export function checkFirstTurn(node,input) {
  if (!node.handoffFrom) return
  if (node.orcaSessionId || node.runtime!=='direct' || input.workflow || input.answerQuestion ||
      input.questionRelay || input.questionId!=null || input.subagentLaunch || input.dispatchedBy ||
      /^\s*\//.test(input.promptOverride || node.prompt || ''))
    throw Object.assign(Error('请先用普通任务消息完成对话接力，不能用指令、答复或自动派发启动'),{notSent:true})
}

export async function localTaskHistory({page:original,node,live,read,vaultDir,latest,signal}) {
  const ref=node.handoffFrom
  // History reads can yield to edits, stops and binding changes in other processes.
  function verify() {
    signal?.throwIfAborted()
    const page=latest()
    const current=page?.nodes.find(n=>n.id===node.id)
    const pin=current?.handoffFrom
    if (!pin || pin.nodeId!==ref.nodeId || pin.orcaSessionId!==ref.orcaSessionId || pin.host!=='local' ||
        page.workDir!==original.workDir || current.host!==node.host || current.agent!==node.agent || current.workDir!==node.workDir ||
        current.model!==node.model || current.effort!==node.effort) throw invalid()
    return sourceFor(page,current,pin,live())
  }
  const payload=await buildTaskHandoff(verify(),(sid,cursor)=>{
    verify()
    return read(sid,cursor)
  })
  verify()
  const history=await prepareTaskHandoff(payload,{vaultDir})
  if (!history) throw invalid()
  verify()
  return history
}
