import { requireManaged } from './codex-native.mjs'
export function normalizeDuty(value) {
  return typeof value === 'string' ? value.trim().slice(0,32) : ''
}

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
      requireManaged(node)
      id = node?.orcaSessionId
      host = node?.sessionHost
    } else if (op === 'importSession' && input.editLabel) {
      id = input.orcaSessionId
      host = input.host
      if (page.nodes.some(n => n.orcaSessionId === id)) throw Error('会话已关联，请刷新')
    }
    requireManaged({orcaSessionId:id})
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
  if (kind==='chat') requireManaged({orcaSessionId:id})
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

export function cleanWorkDirInput(raw) {
  const value = String(raw || '').trim()
  return value.replace(/^(['"])([\s\S]*)\1$/, '$2').trim()
}

export function normalizePagePaths(state) {
  let dirty = false
  for (const page of state.pages) {
    if (typeof page.workDir !== 'string') continue
    const clean = cleanWorkDirInput(page.workDir)
    if (clean !== page.workDir) {
      page.workDir = clean
      dirty = true
    }
  }
  return dirty
}

export function createTabGroup(state,{title,groupId}) {
  if (typeof title !== 'string' || !title.trim() || title.length > 100 || /[\r\n\0]/.test(title)) {
    throw Error('分组名称须为 1 到 100 个字符的单行文字')
  }
  const id = groupId || 'grp_'+Date.now().toString(36)+'_'+Math.random().toString(36).slice(2,8)
  if (typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id) || state.customGroups?.some(g=>g.id===id)) {
    throw Error('分组标识无效或已存在')
  }
  state.customGroups ??= []
  state.customGroups.push({id,title:title.trim(),createdAt:Date.now()})
  const order = state.tabOrders?.groups
  const key = 'group:custom:'+id
  if (Array.isArray(order) && order.length && !order.includes(key)) order.push(key)
  return state
}

export function deleteTabGroup(state,{groupKey}) {
  if (typeof groupKey !== 'string' || !groupKey.startsWith('custom:')) throw Error('仅能删除自建项目分组')
  state.customGroups = (state.customGroups || []).filter(g=>'custom:'+g.id !== groupKey)
  const key = 'group:'+groupKey
  delete state.tabLabels?.[key]
  delete state.tabOrders?.['items:'+groupKey]
  if (state.tabOrders?.groups) state.tabOrders.groups = state.tabOrders.groups.filter(k=>k!==key)
  for (const [item,target] of Object.entries(state.tabGroups || {})) {
    if (target === groupKey) delete state.tabGroups[item]
  }
  return state
}

export function setTabGroup(state,{itemKey,groupKey='',newGroupTitle=''}) {
  if (!validTabKey(itemKey) || !/^(project|page):.+/.test(itemKey)) throw Error('无效的子项目标识')
  let target = String(groupKey || '').trim()
  if (String(newGroupTitle || '').trim()) {
    createTabGroup(state,{title:newGroupTitle})
    target = 'custom:'+state.customGroups.at(-1).id
  } else if (target.startsWith('custom:') && !state.customGroups?.some(g=>'custom:'+g.id===target)) {
    throw Error('目标分组已删除，请重新选择')
  }
  for (const [scope,keys] of Object.entries(state.tabOrders || {})) {
    if (!scope.startsWith('items:') || !Array.isArray(keys)) continue
    state.tabOrders[scope] = keys.filter(k=>k!==itemKey)
    if (scope === 'items:'+target) state.tabOrders[scope].push(itemKey)
  }
  if (target) (state.tabGroups ??= {})[itemKey] = target
  else delete state.tabGroups?.[itemKey]
  return state
}

export function updatePageMeta(state,{pageId,title,workDir,host}) {
  const page = state.pages.find(p=>p.id===pageId)
  if (!page) throw Error('未找到目标工作区')
  if (typeof title === 'string' && title.trim()) {
    if (/[\r\n\0]/.test(title)) throw Error('工作区名称须为单行文字')
    const root = page.nodes?.[0]
    const next = title.trim().slice(0,100)
    if (root && !root.orcaSessionId && root.title === page.title+' 主控事项') root.title = next+' 主控事项'
    page.title = next
    delete state.tabLabels?.['page:'+page.id]
  }
  if (typeof workDir === 'string') page.workDir = cleanWorkDirInput(workDir)
  if (typeof host === 'string' && host.trim()) {
    for (const n of page.nodes || []) {
      if (!n.orcaSessionId && (!n.host || n.host === page.projectHost)) n.host = host.trim()
    }
    page.projectHost = host.trim()
  }
  return state
}

export const tabMutations = {setTabLabel,setTabOrder,createTabGroup,deleteTabGroup,setTabGroup,updatePageMeta}

export function addWorkspacePage(state,input,{uid,title,host}) {
  const workDir = cleanWorkDirInput(input.workDir)
  if (input.reuseProject && workDir) {
    const normalize = dir=>cleanWorkDirInput(dir).normalize('NFC').replace(/\/+$/,'')
    const dir = normalize(workDir)
    const matches = state.pages.filter(p=>!p.customPage && !state.tabGroups?.['page:'+p.id] &&
      normalize(p.workDir) === dir && (p.projectHost || p.nodes?.[0]?.host || 'local') === (input.host || 'local'))
    const existing = matches.find(p=>p.title===input.title) || matches[0]
    if (existing) {
      state.activePageId = existing.id
      state.selectedNodeId = existing.selectedNodeId || existing.nodes[0]?.id || ''
      return state
    }
  }
  const id = uid('page'), rootId = uid('node')
  if (!input.reuseProject && (input.groupKey || input.newGroupTitle)) {
    setTabGroup(state,{itemKey:'page:'+id,groupKey:input.groupKey,newGroupTitle:input.newGroupTitle})
  }
  state.pages.push({
    id,title,workDir,projectHost:host,selectedNodeId:rootId,...(!input.reuseProject && {customPage:true}),
    nodes:[{
      id:rootId,parentId:null,title:title+' 主控事项',agent:'antigravity',model:'gemini-4-neon',host,
      prompt:'',inputs:[],outputs:[],orcaSessionId:'',launchedAgent:'',launchedModel:'',launchedHost:'',
      lastAssistantMessage:'',createdAt:Date.now()
    }]
  })
  state.activePageId = id
  state.selectedNodeId = rootId
  return state
}

export function clearPageTabs(state,pageId) {
  const itemKey = 'page:'+pageId
  setTabGroup(state,{itemKey})
  delete state.tabLabels?.[itemKey]
}
