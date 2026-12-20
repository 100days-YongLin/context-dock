import {createHash} from 'node:crypto'

// parentId still defines the layout tree. Delegation follows the full DAG.
export const parentIds = node => [node?.parentId,...(Array.isArray(node?.extraParentIds) ? node.extraParentIds : [])].filter(Boolean)
export const hasParent = (node,id) => parentIds(node).includes(id)

// Only ancestors on the current path are cycles. A diamond can revisit a finished node.
export function wouldCreateCycle(nodes,childId,parentId) {
  const byId=new Map(nodes.map(n=>[n.id,n]))
  const active=new Set([childId]),done=new Set()
  const stack=[{id:parentId}]
  while (stack.length) {
    const {id,exit}=stack.pop()
    if (!id || done.has(id)) continue
    if (exit) {
      active.delete(id)
      done.add(id)
      continue
    }
    if (active.has(id)) return true
    active.add(id)
    stack.push({id,exit:true})
    for (const parent of parentIds(byId.get(id))) stack.push({id:parent})
  }
  return false
}

function assignParents(node,ids,reset=false) {
  const previous=node.parentId
  if (node.extraParentIds?.length && node.dispatchedBy===undefined) node.dispatchedBy=null
  if (reset || previous!==ids[0]) delete node.offset
  node.parentId=ids[0] || null
  node.extraParentIds=ids.slice(1)
  if (node.parentId) {
    node.manualParent=true
    delete node.manualRoot
  } else {
    node.manualRoot=true
    delete node.manualParent
    delete node.subagent
  }
  // Removing a sender must never redirect its outstanding question to a survivor.
  if (node.dispatchedBy && !ids.includes(node.dispatchedBy.nodeId)) node.dispatchedBy=null
}

export function mutateParents(page,{op,nodeId,parentId,pageId}) {
  const node=page.nodes.find(n=>n.id===nodeId && n.kind!=='resource')
  if (!node) throw Error('未找到目标节点')
  if (op!=='setParent' && (!parentId || pageId!==page.id)) throw Error('请指定同页上级节点')
  const ids=parentIds(node)
  if (parentId && !page.nodes.some(n=>n.id===parentId && n.kind!=='resource')) throw Error('未找到上级节点')
  if (op==='removeParent') {
    if (!ids.includes(parentId)) throw Error('上级连线不存在')
    assignParents(node,ids.filter(id=>id!==parentId))
    return
  }
  if (op==='addParent' && ids.includes(parentId)) throw Error('上级连线已存在')
  if (wouldCreateCycle(page.nodes,nodeId,parentId)) throw Error('不能将上级任务连为自己的子任务')
  if (op==='addParent') assignParents(node,[...ids,parentId])
  else assignParents(node,parentId?[parentId]:[],true)
}

export function detachSubtree(page,nodeId) {
  const removed=new Set([nodeId])
  if (!page.nodes.some(n=>n.id===nodeId)) throw Error('未找到目标节点')
  for (const id of removed) {
    for (const n of page.nodes) {
      const ids=parentIds(n)
      if (ids.includes(id) && ids.every(p=>removed.has(p))) removed.add(n.id)
    }
  }
  for (const n of page.nodes) {
    if (removed.has(n.id)) continue
    const ids=parentIds(n)
    const keep=ids.filter(id=>!removed.has(id))
    if (ids.length!==keep.length) assignParents(n,keep)
    if (removed.has(n.anchorTaskId)) delete n.anchorTaskId
  }
  const sids=page.nodes.filter(n=>removed.has(n.id)).map(n=>n.orcaSessionId).filter(Boolean)
  if (sids.length) page.dismissedSessions=[...new Set([...(page.dismissedSessions || []),...sids])].slice(-120)
  return removed
}

export function redirectParents(page,from,to) {
  for (const child of page.nodes) {
    if (!hasParent(child,from)) continue
    const replacement=wouldCreateCycle(page.nodes,child.id,to) ? null : to
    const ids=parentIds(child).map(id=>id===from?replacement:id).filter(Boolean)
    if (replacement && child.dispatchedBy?.nodeId===from) child.dispatchedBy.nodeId=to
    assignParents(child,[...new Set(ids)])
  }
}

// Never infer a sender from the user-editable prompt or from layout order.
export function dispatchSource(page,node,source) {
  if (source===undefined) return
  const parent=page.nodes.find(n=>n.id===source?.nodeId && n.kind!=='resource')
  if (!parent || !hasParent(node,parent.id) || (parent.orcaSessionId || '')!==source.sessionId ||
      wouldCreateCycle(page.nodes,node.id,parent.id)) throw Error('派发上级或会话已变更，请刷新')
  return {nodeId:parent.id,sessionId:source.sessionId}
}

export function recordSender(node,source) {
  if (source) node.dispatchedBy=source
  else if (node.extraParentIds?.length) node.dispatchedBy=null
  else delete node.dispatchedBy
}

export function questionParent(page,node) {
  const ids=parentIds(node)
  const source=node?.dispatchedBy
  const id=source===undefined && ids.length===1 ? ids[0] : source?.nodeId
  if (!id || !ids.includes(id)) return
  const parent=page.nodes.find(n=>n.id===id)
  if (!parent?.orcaSessionId || (source && source.sessionId!==parent.orcaSessionId)) return
  if (page.nodes.some(n=>n!==parent && n.orcaSessionId===parent.orcaSessionId)) return
  return parent
}

export function shouldQueue(node,live,locked) {
  return locked || node.messageQueue?.length || node.queuePaused || live?.hasPendingQuestion ||
    live?.hasPendingQueue || ['working','waiting','blocked'].includes(live?.state)
}

export function validateDispatchRequestId(id) {
  if (id!==undefined && (typeof id!=='string' || !id.trim() || id.length>512)) throw Error('委派请求标识无效')
}

// The MCP snapshot and the execution lock can observe different busy states.
// Both enqueue paths must identify the same retry, even before the child binds.
export function dispatchQueueInput({pageId,nodeId,requestId,expectedSessionId,supersedesRequestId,promptOverride,images=[],files=[],targetWorkDir},dispatchedBy) {
  const entry={op:'enqueue',pageId,nodeId,text:promptOverride,dispatchedBy,images,files,targetWorkDir}
  if (expectedSessionId!==undefined) entry.expectedSessionId=expectedSessionId
  if (supersedesRequestId!==undefined) {
    validateDispatchRequestId(supersedesRequestId)
    if (!requestId || supersedesRequestId===requestId || !expectedSessionId || !dispatchedBy.sessionId)
      throw Error('替代委派必须指定不同的请求标识及原会话')
    entry.supersedesItemId=dispatchQueueInput({pageId,nodeId,requestId:supersedesRequestId},dispatchedBy).itemId
  }
  if (requestId!==undefined) {
    validateDispatchRequestId(requestId)
    const scope=[pageId,nodeId,dispatchedBy.nodeId,dispatchedBy.sessionId,requestId]
    entry.itemId='q_mcp_'+createHash('sha256').update(JSON.stringify(scope)).digest('hex').slice(0,44)
  }
  return entry
}

export function enqueueDispatch(queue,input,dispatchedBy) {
  return queue.mutate(dispatchQueueInput(input,dispatchedBy))
}
