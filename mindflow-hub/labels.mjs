const validTabKey = key => typeof key === 'string' && /^(group|project|page):/.test(key) && key.length <= 8192

export function setTabOrder(state, {scope, keys}) {
  if (typeof scope !== 'string' || scope.length > 512 ||
      (scope !== 'groups' && !scope.startsWith('items:')) ||
      ['__proto__','constructor','prototype'].includes(scope)) {
    throw Error('无效的排序范围')
  }
  if (!Array.isArray(keys) || keys.length > 300 || !Array.from(keys).every(validTabKey)) {
    throw Error('无效的项目标识')
  }
  state.tabOrders ??= {}
  if (keys.length) state.tabOrders[scope] = [...new Set(keys)]
  else delete state.tabOrders[scope]
  if (!Object.keys(state.tabOrders).length) delete state.tabOrders
  return state
}

// Display names are separate from the Orca catalog and workspace paths.
export function setTabLabel(state, {key, label}) {
  if (!validTabKey(key)) {
    throw Error('无效的项目标识')
  }
  if (typeof label !== 'string' || label.length > 100 || /[\r\n]/.test(label)) {
    throw Error('名称必须为单行，最多 100 个字符')
  }
  state.tabLabels ??= {}
  if (label.trim()) state.tabLabels[key] = label.trim()
  else delete state.tabLabels[key]
  return state
}

// Resolve against the current catalog. Never use the next launch device for a bound chat.
export function renameTarget(snapshot, op, input) {
  let host, id, kind, label
  if (op === 'setTabLabel') {
    const project = snapshot.catalog.projects.find(p => p.id &&
      input.key === 'project:' + JSON.stringify([p.hostId || 'local',p.id]))
    if (!project) throw Error('仅支持同步 Orca 子项目')
    host = project.hostId || 'local'
    id = project.id
    kind = 'project'
    label = input.label
  } else {
    const page = snapshot.pages.find(p => p.id === input.pageId)
    if (!page) throw Error('工作区已变更，请刷新')
    if (op === 'updateNode') {
      const node = page.nodes.find(n => n.id === input.nodeId)
      id = node?.orcaSessionId
      host = node?.sessionHost
    } else if (op === 'importSession' && input.editLabel) {
      id = input.orcaSessionId
      host = input.host
      if (page.nodes.some(n => n.orcaSessionId === id)) throw Error('会话已关联，请刷新')
    }
    if (!id || id !== input.expectedSessionId || host !== input.expectedHost ||
        !snapshot.orcaSessions.some(s => s.orcaSessionId === id && s.host === host && s.kind === 'chat')) {
      throw Error('Orca 会话已变化或不支持改名，请刷新后重试')
    }
    kind = 'chat'
    label = input.title
  }
  if (!host || host === 'auto' || !snapshot.catalog.hosts.some(h => h.id === host && h.canRename)) {
    throw Error('目标设备离线或不支持同步改名')
  }
  return {host,kind,id,label:validName(label)}
}

function validName(label) {
  if (typeof label !== 'string' || !label.trim() || label.length > 100 || /[\r\n\0]/.test(label)) {
    throw Error('同步名称须为 1 到 100 个字符的单行文字')
  }
  return label.trim()
}

export async function renameOrca(run, {kind,id,label}) {
  label = validName(label)
  if (typeof id !== 'string' || !id.trim() || id.startsWith('-')) throw Error('Orca 标识无效')
  const local = args => run([...args,'--environment','local'],{timeoutMs:4500})
  try {
    if (kind === 'chat') {
      await local(['chat','rename','--session',id,'--name',label])
    } else if (kind === 'project' && id.startsWith('folder:')) {
      await local(['worktree','set','--worktree',id,'--display-name',label])
    } else if (kind === 'project') {
      const {setups} = await local(['project','setups'])
      const matches = setups.filter(s => s.repoId === id && s.hostId === 'local')
      if (matches.length !== 1 || !matches[0].id) throw Error()
      await local(['project','setup-update','--setup',matches[0].id,'--host','local','--display-name',label])
    } else throw Error()
  } catch {
    throw Error('Orca 未确认改名，请检查原名称后重试，或取消勾选仅保存到 MindFlow')
  }
  return {renamed:true}
}

export function setDeskFlag(state,{key,flag,value}) {
  if (typeof key !== 'string' || !/^(task|chat):.{1,512}$/.test(key) ||
      !['pinned','archived'].includes(flag) || typeof value !== 'boolean') throw Error('无效的工作台设置')
  const desk = state.desk ??= {}
  const row = desk[key] ??= {}
  if (value) row[flag] = true
  else delete row[flag]
  if (!Object.keys(row).length) delete desk[key]
  return state
}
