const cleanSid = value => String(value || '').trim().replace(/^orca_session_id:/i,'')
const directory = value => String(value || '').normalize('NFC').replace(/\/+$/,'') || (value === '/' ? '/' : '')

function describeChild(c,page) {
  return {
    nodeId:c.id, pageId:page.id, roleName:String(c.title || '').trim() || '子任务',
    note:String(c.note || '').trim(), agent:c.agent || 'antigravity', model:c.model || '',
    host:c.sessionHost || c.host || page.projectHost || 'local',
    orcaSessionId:c.orcaSessionId || '', state:c.liveState || (c.orcaSessionId ? 'done' : 'idle'),
    queuedCount:Array.isArray(c.messageQueue) ? c.messageQueue.length : 0,
    latestSummary:String(c.lastAssistantMessage || '').slice(0,320),
    outputs:(c.outputs || []).slice(0,5).map(o=>({
      title:o.title, filePath:o.filePath || '', summary:String(o.summary || '').slice(0,200)
    }))
  }
}

export function resolveNodeTeam(snapshot,{parentSessionId='',nodeId='',pageId='',workDir=''}={}) {
  const pages = (snapshot?.pages || []).filter(p=>!pageId || p.id === pageId)
  const all = pages.flatMap(page=>(page.nodes || []).map(selfNode=>({page,selfNode})))
  const sid = cleanSid(parentSessionId)
  let matches = nodeId ? all.filter(x=>x.selfNode.id === nodeId) : []
  if (!matches.length && sid) matches = all.filter(x=>x.selfNode.orcaSessionId === sid)
  if (!nodeId && !parentSessionId && workDir) {
    matches = all.filter(({page,selfNode})=>directory(page.workDir) === directory(workDir) &&
      !selfNode.parentId)
    for (const test of [
      ({page,selfNode})=>page.nodes.some(c=>c.parentId === selfNode.id),
      ({selfNode})=>selfNode.liveState === 'working',
      ({selfNode})=>Boolean(selfNode.orcaSessionId)
    ]) {
      if (matches.length <= 1) break
      const candidates = matches.filter(test)
      if (candidates.length === 1) matches = candidates
    }
  }
  if (matches.length !== 1) return null
  const {page,selfNode} = matches[0]
  const parent = page.nodes.find(n=>n.id === selfNode.parentId) || null
  const children = page.nodes.filter(c=>c.parentId === selfNode.id).map(c=>describeChild(c,page))
  return {page,selfNode,parent,children}
}

export function matchChildByRole(children=[],query='') {
  const q = String(query || '').trim(), lower = q.toLowerCase(), sid = cleanSid(q)
  if (q) {
    for (const test of [
      c=>c.nodeId === q || (sid && c.orcaSessionId === sid) || c.roleName.toLowerCase() === lower,
      c=>c.roleName.toLowerCase().includes(lower) || (c.roleName.length >= 2 && lower.includes(c.roleName.toLowerCase())),
      c=>c.note?.toLowerCase().includes(lower)
    ]) {
      const matches = children.filter(test)
      if (matches.length === 1) return matches[0]
      if (matches.length) break
    }
  }
  throw Error('未找到匹配「'+query+'」的唯一下属角色；当前可用子节点角色：'+(children.map(c=>c.roleName).join('、') || '无'))
}

const line = value => String(value || '').replace(/[\r\n]+/g,' ').trim()
export function formatTeamRosterBlock({selfNode,parent,children=[]}={}) {
  if (!children.length && !parent) return ''
  const lines = ['【当前节点团队拓扑】']
  if (parent) lines.push('上级主控节点：「'+line(parent.title)+'」'+(parent.orcaSessionId?' (orca_session_id:'+parent.orcaSessionId+')':''))
  if (children.length) {
    lines.push('直属子节点（主控 nodeId='+selfNode.id+(selfNode.orcaSessionId?', parentSessionId=orca_session_id:'+selfNode.orcaSessionId:'')+'）。按角色名调用 context_dock MCP 的 dispatch_to_child_agent 分配任务，read_child_agent 查看对话与产出，list_child_agents 刷新名册。')
    for (const c of children) {
      const session = c.orcaSessionId ? 'orca_session_id:'+c.orcaSessionId : '未启动，调用 dispatch_to_child_agent 可按角色名直接拉起'
      lines.push(line('- [角色: '+c.roleName+']'+(c.note?' 备注('+c.note+')':'')+' 模型('+c.agent+'/'+(c.model || '默认')+') 设备('+c.host+') 状态('+c.state+(c.orcaSessionId?'':'·待首次启动')+') session('+session+')'))
    }
  }
  return lines.join('\n')+'\n\n'
}

export function teamPromptPrefix(team,launching) {
  if (!team || (!launching && !team.children.length)) return ''
  return formatTeamRosterBlock(team) + (launching ? '' : '【当前节点指令】\n')
}

export function syncLiveModel(node,model) {
  if (!model || (node.model && (node.launchedModel || node.model !== model))) return false
  node.model ||= model
  node.launchedModel ||= model
  return true
}

export function hasLaunchingChild(page,parent,locks) {
  return page.nodes.some(c=>c.parentId === parent.id && !c.orcaSessionId &&
    (['sending','running'].includes(c.planStepState) || locks.has(page.id+'::'+c.id)))
}

export function fallbackParent(page,live) {
  const roots = page.nodes.filter(n=>!n.parentId && !n.subagent)
  const busy = roots.filter(n=>(live.get(n.orcaSessionId)?.state || n.liveState) === 'working')
  if (busy.length === 1) return busy[0]
  let node = page.nodes.find(n=>n.id === page.selectedNodeId)
  const seen = new Set()
  while (node?.parentId && !seen.has(node.id)) {
    seen.add(node.id)
    node = page.nodes.find(n=>n.id === node.parentId)
  }
  return roots.includes(node) ? node : roots.find(n=>n.orcaSessionId) || roots[0] || null
}

// Keep the configured card and any children attached to a transient heartbeat card.
export function bindLaunchedSession(state,page,node,sid) {
  if (!sid) return
  node.orcaSessionId = sid
  for (const other of [...page.nodes]) {
    if (other.id === node.id || other.orcaSessionId !== sid || !other.autoDiscovered || other.manualParent || other.manualRoot) continue
    if (other.lastAssistantMessage) node.lastAssistantMessage = other.lastAssistantMessage
    const key = o=>o.id || JSON.stringify([o.filePath,o.title,o.summary])
    const outputs = [...(node.outputs || []),...(other.outputs || [])]
    node.outputs = [...new Map(outputs.map(o=>[key(o),o])).values()]
    for (const child of page.nodes) if (child.parentId === other.id && child !== node) child.parentId = node.id
    if (page.selectedNodeId === other.id) page.selectedNodeId = node.id
    if (state.activePageId === page.id && state.selectedNodeId === other.id) state.selectedNodeId = node.id
    page.nodes = page.nodes.filter(x=>x !== other)
  }
}
