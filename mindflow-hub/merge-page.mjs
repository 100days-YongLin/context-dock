import {parentIds,wouldCreateCycle} from './parents.mjs'
import {addWorkspacePage, cleanWorkDirInput, clearPageTabs, setTabGroup} from './labels.mjs'
import {requireManaged} from './codex-native.mjs'

const directory = value=>cleanWorkDirInput(value).normalize('NFC').replace(/\/+$/,'')
const projectKey = (host,dir)=>JSON.stringify([host || 'local',directory(dir)])

// Keep redirects on the surviving page, independent of worker catalog refreshes.
export function mergedDestination(state,host,dir) {
  const key=projectKey(host,dir)
  return state.pages.find(p=>p.mergedProjects?.includes(key))
}

export function visibleProjects(state,projects) {
  const hidden=new Set(state.pages.flatMap(p=>p.mergedProjects || []))
  return projects.filter(p=>!hidden.has(projectKey(p.hostId,p.workDir)))
}

function selectPage(state,page) {
  state.activePageId=page.id
  state.selectedNodeId=page.nodes.find(n=>n.id===page.selectedNodeId)?.id || page.nodes[0]?.id || ''
  return state
}

export function openWorkspace(state,input,options) {
  const dest=input.reuseProject && input.workDir && mergedDestination(state,options.host,input.workDir)
  return dest ? selectPage(state,dest) : addWorkspacePage(state,input,options)
}

// Match projects.js projectGroups: one page per catalog entry, then manual tabs.
function pageTabs(state,projects) {
  const assignments=state.tabGroups || {}
  const groups=new Set(['custom',...(state.customGroups || []).map(g=>'custom:'+g.id)])
  const remaining=new Set(state.pages), tabs=new Map()
  for (const p of projects) {
    const host=p.hostId || 'local', dir=directory(p.workDir)
    const group=JSON.stringify([host,p.groupId || p.groupName || ''])
    groups.add(group)
    if (!dir) continue
    const unique=projects.filter(other=>directory(other.workDir)===dir).length===1
    const candidates=[...remaining].filter(page=>!page.customPage && !assignments['page:'+page.id] &&
      directory(page.workDir)===dir && (page.projectHost ? page.projectHost===host : unique || page.nodes[0]?.host===host))
    const page=candidates.find(page=>page.title===p.title) || candidates[0]
    if (!page) continue
    remaining.delete(page)
    tabs.set(page,{host,group,key:'project:'+JSON.stringify([host,p.id || dir])})
  }
  for (const page of remaining) tabs.set(page,{
    host:page.projectHost || page.nodes[0]?.host || 'local',group:'custom',key:'page:'+page.id
  })
  for (const tab of tabs.values()) if (groups.has(assignments[tab.key])) tab.group=assignments[tab.key]
  return tabs
}

const busy=new Set(['working','running','sending','waiting','blocked','approval','queued'])
function validate(state,pages,{plans=[],live=new Map(),locks=new Set()}) {
  const ids=new Set(), sessions=new Set()
  const pending=new Set(Object.keys(state.legacyHandoffs || {}).map(key=>JSON.parse(key)[1]))
  for (const page of pages) {
    if (plans.some(p=>p.pageId===page.id)) throw Error('工作区有关联计划，无法合并')
    const local=new Set(page.nodes.map(n=>n.id))
    for (const n of page.nodes) {
      const sid=String(n.orcaSessionId || '').trim().replace(/^orca_session_id:/i,'')
      if (!n.id || ids.has(n.id)) throw Error('节点标识冲突，无法合并')
      if (sid && sessions.has(sid)) throw Error('两处绑定了同一会话，无法合并')
      ids.add(n.id)
      if (sid) sessions.add(sid)
      if (n.planId || n.parentPlanId || n.planStepId) throw Error('存在计划节点，无法合并')
      const agent=live.get(sid)
      if (n.messageQueue?.length || n.hasPendingQueue || agent?.hasPendingQueue) throw Error('有待发消息，请先处理队列')
      if (sid && pending.has(sid)) throw Error('会话接力尚未确认，无法合并')
      if (locks.has(page.id+'::'+n.id) || [n.state,n.liveState,n.planStepState,agent?.state].some(s=>busy.has(s)) ||
          [n,agent].some(a=>a?.hasPendingQuestion || a?.pendingQuestion || a?.pendingQuestionKey || a?.pendingApproval || a?.hasPendingApproval))
        throw Error('任务正在运行、等待答复或审批，请稍后再合并')
      if ([...parentIds(n),n.anchorTaskId,...(n.upstreamIds || []),...(n.downstreamIds || [])].some(id=>id && !local.has(id)))
        throw Error('存在失效的父节点或连线，请修复后再合并')
      const parents=parentIds(n)
      if (new Set(parents).size!==parents.length || parents.some(id=>wouldCreateCycle(page.nodes,n.id,id))) throw Error('上级连线重复或存在回路')
      if (n.kind!=='resource') requireManaged(n)
    }
  }
}

function moveLedger(ledger,from,to) {
  const next={...ledger}
  for (const [key,value] of Object.entries(ledger)) {
    const parts=JSON.parse(key)
    if (parts[0]!==from) continue
    parts[0]=to
    const dest=JSON.stringify(parts)
    if (value.status==='sending' || Object.hasOwn(next,dest)) throw Error('机器人投递中或记录冲突，无法合并')
    next[dest]=value
    delete next[key]
  }
  return next
}

// CSS stacks the branches with a 42px gap, but transforms do not occupy
// layout space. Shift the entire incoming tree, including attached resources.
function combineNodes(source,target,host,live) {
  const y=n=>Number(n.offset?.y) || 0
  const bottom=target.nodes.reduce((max,n)=>Math.max(max,y(n)),0)
  const top=source.nodes.reduce((min,n)=>Math.min(min,y(n)),0)
  const shift=target.nodes.length ? bottom-top : 0
  const incoming=source.nodes.map(n=>{
    const node={...n}
    // Absolutely positioned resources do not inherit the stack's height.
    const free=n.kind==='resource' && n.freePosition && n.offset
    const delta=shift+(free ? target.nodes.length*200 : 0)
    if (delta) node.offset={x:n.offset?.x || 0,y:y(n)+delta}
    if (node.kind!=='resource') {
      const agent=live?.get(n.orcaSessionId)
      node.workDir=n.workDir || source.workDir || String(agent?.worktreeId || '').split('::')[1] || agent?.folderPath || ''
      if (!node.workDir && target.workDir) throw Error('来源任务未指定工作目录，请先设置目录再合并')
      node.workDirHost=n.workDirHost || host
      if (!node.host) node.host=node.sessionHost || node.launchedHost || host
    }
    return node
  })
  // A common page must not turn a former root into an auto-discovered child.
  return [...target.nodes,...incoming].map(n=>n.kind!=='resource' && !n.parentId ? {...n,manualRoot:true} : n)
}

export function mergePage(state,{pageId,targetPageId},context={}) {
  const find=id=>typeof id==='string' && id && state.pages.find(p=>p.id===id)
  const source=find(pageId), target=find(targetPageId)
  if (!source || !target || source===target || state.pages.filter(p=>p.id===pageId || p.id===targetPageId).length!==2)
    throw Error('请选择两个不同且仍存在的工作区')
  const tabs=pageTabs(state,context.projects || [])
  const tab=tabs.get(source)
  if (tab.group!==tabs.get(target).group) throw Error('只能合并同一项目分组中的工作区')
  validate(state,[source,target],context)
  const redirects=new Set([...(target.mergedProjects || []),...(source.mergedProjects || [])])
  const key=projectKey(tab.host,source.workDir)
  if (directory(source.workDir) && !source.customPage &&
      !state.pages.some(p=>p!==source && !p.customPage && projectKey(tabs.get(p).host,p.workDir)===key)) redirects.add(key)

  const nodes=combineNodes(source,target,tab.host,context.live)
  if (state.botDeliveryLedger) state.botDeliveryLedger=moveLedger(state.botDeliveryLedger,pageId,targetPageId)
  clearPageTabs(state,pageId)
  if (tab.key.startsWith('project:')) {
    setTabGroup(state,{itemKey:tab.key})
    delete state.tabLabels?.[tab.key]
  }
  target.nodes=nodes
  target.mergedProjects=[...redirects]
  target.dismissedSessions=[...new Set([...(target.dismissedSessions || []),...(source.dismissedSessions || [])])]
  state.pages=state.pages.filter(p=>p!==source)
  selectPage(state,target)
  target.selectedNodeId=state.selectedNodeId
  return state
}
