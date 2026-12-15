import { launchPolicy, questionReply, buildHandoff } from './handoff.mjs'
import {createQuestionRelay} from './question-relay.mjs'
import {runCodex} from './codex-exec.mjs'
import { createBotService, publicBots } from './feishu-bot.mjs'
import { workflows,planTree,taskExecution } from './workflows.mjs'
import { formatPromptWithAttachments, saveIncomingImages, saveIncomingFiles, readChatImageDataUrl } from './images.mjs'
import { readOrcaHistory } from './history.mjs'
import { contextHeader, nodeIdentityHint, collectRunOutputs } from './context.mjs'
import { indexOrca } from './orca-index.mjs'
import { syncDesktopThreads, deployOps, mutateDeployTargets, mutateResources, taskInputs, resolveNodeTeam, teamPromptPrefix, syncLiveModel, fallbackParent, hasLaunchingChild, bindLaunchedSession } from './team.mjs'
import { normalizeDuty, setDeskFlag, tabMutations, addWorkspacePage, clearPageTabs, normalizePagePaths, cleanWorkDirInput, renameTarget, renameOrca } from './labels.mjs'
import { createMessageQueue } from './queue.mjs'
import { applyLayout } from './layout.mjs'
import { DEFAULT_MODELS, resolveSubagentModel, configureNewTask, updateEffort, effortOptions, launchWithEffort } from './subagent.mjs'
import { createDispatchRegistry, interruptSession, stopTarget, stopPlan } from './stop.mjs'
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  compactHome,
  ensureVault,
  expandHome,
  getFullSnapshot,
  getMountedVaultDir,
  syncSessionInputs
} from './vault-core.mjs'

const execFileAsync = promisify(execFile)

const ORCA_BIN =
  process.env.ORCA_CLI_COMMAND || '/Applications/Orca.app/Contents/Resources/bin/orca'

function cleanOrcaEnv() {
  const env = { ...process.env }
  delete env.ORCA_SHARED_TOOL_PROCESS_PROVIDER
  delete env.ORCA_STRUCTURED_SESSION
  delete env.ORCA_PROVIDER_TREE
  return env
}

function uid(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`
}

async function runOrcaJson(args, { cwd, signal, timeoutMs = 15000 } = {}) {
  if (signal?.aborted) throw Error('已取消派发')
  if (!fs.existsSync(ORCA_BIN)) {
    throw new Error(`未找到 Orca CLI: ${ORCA_BIN}`)
  }
  const finalArgs = args.includes('--json') ? args : [...args, '--json']
  let stdout = ''
  try {
    const res = await execFileAsync(ORCA_BIN, finalArgs, {
      cwd: cwd && fs.existsSync(cwd) ? cwd : os.homedir(),
      signal, timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      env: cleanOrcaEnv()
    })
    stdout = res.stdout
  } catch (err) {
    if (signal?.aborted) throw Error('已取消派发')
    if (err && typeof err.stdout === 'string' && err.stdout.trim()) {
      try {
        const errJson = JSON.parse(err.stdout)
        if (errJson?.error?.message || errJson?.error?.code) {
          throw Object.assign(new Error(errJson.error.message || errJson.error.code),{code:errJson.error.code})
        }
      } catch (parseErr) {
        if (parseErr instanceof Error && !parseErr.message.includes('JSON')) {
          throw parseErr
        }
      }
    }
    throw new Error(
      `Orca 命令执行失败 (${args.slice(0, 2).join(' ')}): ${err?.stderr?.trim() || (args.includes('--prompt') ? '启动失败，请检查 Orca 会话' : err?.message || err)}`
    )
  }
  const parsed = JSON.parse(stdout)
  if (!parsed || parsed.ok === false) {
    throw Object.assign(new Error(parsed?.error?.message || parsed?.error?.code || 'Orca CLI 调用返回错误'),{code:parsed?.error?.code})
  }
  return parsed.result ?? parsed
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, filePath)
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return fallback
  }
}

function shortTitle(raw) {
  const s = String(raw || '').trim()
  const idx = s.indexOf(' - ')
  if (idx > 0 && /[\u4e00-\u9fa5]/.test(s.slice(0, idx))) {
    return s.slice(0, idx).trim()
  }
  return s
}

function mindflowFilePath(vaultDir) {
  return path.join(ensureVault(vaultDir), 'mindflow.json')
}

// 缓存机器列表与模型列表（避免每次轮询重复探测）
let cachedCatalog = null
let cachedCatalogAt = 0

export async function discoverOrcaCatalog(force = false) {
  const now = Date.now()
  if (!force && cachedCatalog && now - cachedCatalogAt < 45000) {
    return cachedCatalog
  }

  const localHostName = os.hostname().replace(/\.local$/i, '').trim() || '本地 Mac'
  const hosts = [
    {
      id: 'local',
      label: localHostName,
      kind: 'local',
      canRename: true,
      online: true,
      environmentSelector: ''
    }
  ]

  try {
    const [hostRes, envRes, repoRes] = await Promise.all([
      runOrcaJson(['host', 'list'], { timeoutMs: 5000 }).catch(() => ({ hosts: [] })),
      runOrcaJson(['environment', 'list'], { timeoutMs: 5000 }).catch(() => ({
        environments: []
      })),
      runOrcaJson(['repo', 'list'], { timeoutMs: 5000 }).catch(() => ({
        repos: []
      }))
    ])

    const seenEnvNames = new Set()
    for (const env of envRes.environments || []) {
      if (!env?.name) continue
      seenEnvNames.add(env.name)
      const matchedHost = (hostRes.hosts || []).find((h) => h?.name === env.name)
      hosts.push({
        id: `env:${env.name}`,
        label: `远端 ${env.name}`,
        kind: 'environment',
        online: matchedHost ? matchedHost.connected !== false : true,
        environmentSelector: env.name
      })
    }

    for (const h of hostRes.hosts || []) {
      if (!h || h.kind === 'local') continue
      if (h.kind === 'environment' && seenEnvNames.has(h.name)) continue
      if (h.kind === 'environment') {
        hosts.push({
          id: `env:${h.name}`,
          label: `远端 ${h.name}`,
          kind: 'environment',
          online: h.connected !== false,
          environmentSelector: h.name
        })
      } else if (h.kind === 'ssh' && h.connected) {
        hosts.push({
          id: `ssh:${h.id}`,
          label: `SSH · ${h.name}`,
          kind: 'ssh',
          online: true,
          environmentSelector: ''
        })
      }
    }

    const modelMap = new Map(DEFAULT_MODELS.map((m) => [m.value, m]))
    const [agModelsRes, cxModelsRes] = await Promise.all([
      runOrcaJson(['agent', 'models', '--agent', 'antigravity'], { timeoutMs: 4000 }).catch(() => null),
      runOrcaJson(['agent', 'models', '--agent', 'codex'], { timeoutMs: 4000 }).catch(() => null)
    ])
    for (const [agent, res] of [['antigravity', agModelsRes], ['codex', cxModelsRes]]) {
      for (const m of res?.models || []) {
        const id = m.id || m.model
        if (!id) continue
        const rawLabel = String(m.label || m.name || id).trim()
        const label = agent === 'codex' && !rawLabel.toLowerCase().startsWith('codex') ? `Codex · ${rawLabel}` : rawLabel
        modelMap.set(`${agent}::${id}`, { value: `${agent}::${id}`, agent, model: id, label, ...effortOptions(m) })
      }
    }
    const models = [...modelMap.values()]

    const projects = (repoRes.repos || [])
      .filter((p) => p && !p.isHidden && !p.hidden && !p.hiddenAt && p.path)
      .map((p) => ({
        id: p.id,
        title: shortTitle(p.displayName || p.name || path.basename(p.path)),
        fullName: p.displayName || p.name || path.basename(p.path),
        workDir: p.path,
        displayWorkDir: compactHome(p.path),
        hostId: p.hostId || 'local'
      }))

    hosts[0].modelKeys=models.map(m=>m.value)
    cachedCatalog = { hosts, models, projects }
    cachedCatalogAt = now
    return cachedCatalog
  } catch {
    return {
      hosts,
      models: DEFAULT_MODELS,
      projects: []
    }
  }
}

function makeInitialMindflowState(vaultSnap) {
  const pages = []

  // 自动根据用户真实常用项目生成初始工作区浏览器标签页
  const phdDir = '/Users/chenyonglin/ResearchWork/260911 PhD开题'
  const cdDir = '/Users/chenyonglin/Work/261208AI上下文管理'
  const robotDir = '/Users/chenyonglin/Work/261126 乐享机器人'

  // 查找已迁移到飞书 PromptRules 的开题规范卡片
  const phdSessionNode = vaultSnap.nodes.find((n) =>
    n.id.includes('db18726a-38e7-4230-862b-28a81b666eb7')
  )
  const phdInputs = (phdSessionNode?.items || []).map((it) => ({
    id: `in_${Math.random().toString(36).slice(2, 8)}`,
    kind: it.feishu?.url ? 'feishu' : it.kind,
    title: it.title,
    url: it.feishu?.url || '',
    filePath: it.filePath || '',
    sourceKey: it.key
  }))

  if (fs.existsSync(phdDir)) {
    const rootId = 'node_phd_root'
    pages.push({
      id: 'page_phd',
      title: '博士开题',
      workDir: phdDir,
      nodes: [
        {
          id: rootId,
          parentId: null,
          title: '开题报告撰写总控',
          agent: 'antigravity',
          model: phdSessionNode ? 'gemini-4-carbon' : 'gemini-4-neon',
          host: 'local',
          prompt: '统筹博士开题报告各章节论证结构、文献精简与图表规范审查',
          inputs: phdInputs,
          outputs: [],
          orcaSessionId: phdSessionNode ? 'db18726a-38e7-4230-862b-28a81b666eb7' : '',
          launchedAgent: phdSessionNode ? 'antigravity' : '',
          launchedModel: phdSessionNode ? 'gemini-4-carbon' : '',
          launchedHost: phdSessionNode ? 'local' : '',
          createdAt: Date.now()
        },
        {
          id: 'node_phd_fig',
          parentId: rootId,
          title: '核心架构与认知发展插图',
          agent: 'antigravity',
          model: 'gemini-4-neon',
          host: 'local',
          prompt: '按极简学术黑白灰 + #1E3A5F 强调色生成矢量架构图',
          inputs: phdInputs.filter((x) => x.title.includes('图表')),
          outputs: [],
          orcaSessionId: '',
          launchedAgent: '',
          launchedModel: '',
          launchedHost: '',
          createdAt: Date.now() + 1
        },
        {
          id: 'node_phd_latex',
          parentId: rootId,
          title: 'LaTeX 编译与格式排错',
          agent: 'codex',
          model: 'gpt-6.2-sol',
          host: 'local',
          prompt: '检查 proposal.tex 编译警告与参考文献格式一致性',
          inputs: [],
          outputs: [],
          orcaSessionId: 'f48d44c6-6d16-4752-8a39-3c001852f095',
          launchedAgent: 'codex',
          launchedModel: 'gpt-6.2-sol',
          launchedHost: 'local',
          createdAt: Date.now() + 2
        }
      ]
    })
  }

  if (fs.existsSync(robotDir)) {
    pages.push({
      id: 'page_robot',
      title: '乐享机器人',
      workDir: robotDir,
      nodes: [
        {
          id: 'node_robot_root',
          parentId: null,
          title: '乐享机器人接口与评测工作流',
          agent: 'codex',
          model: 'gpt-6.2-sol',
          host: 'local',
          prompt: '核对设备状态接口签名与平板评测 Demo 联调',
          inputs: [],
          outputs: [],
          orcaSessionId: '05ceb26e-7fa0-4357-8d41-e511699e8539',
          launchedAgent: 'codex',
          launchedModel: 'gpt-6.2-sol',
          launchedHost: 'local',
          createdAt: Date.now() + 3
        }
      ]
    })
  }

  pages.push({
    id: 'page_cd',
    title: '261208AI上下文管理',
    workDir: fs.existsSync(cdDir) ? cdDir : vaultSnap.vaultDir,
    nodes: [
      {
        id: 'node_cd_root',
        parentId: null,
        title: 'ContextDock 多线程画布迭代',
        agent: 'antigravity',
        model: 'gemini-4-carbon',
        host: 'local',
        prompt: '构建浏览器多页面 + 节点内调参 + 跨机调度的思维导图任务控制面板',
        inputs: [],
        outputs: [],
        orcaSessionId: 'c3ece1e3-b351-42d7-8e22-da4e005ca60f',
        launchedAgent: 'antigravity',
        launchedModel: 'gemini-4-carbon',
        launchedHost: 'local',
        createdAt: Date.now() + 4
      }
    ]
  })

  return {
    version: 1,
    activePageId: pages[0]?.id || 'page_cd',
    selectedNodeId: pages[0]?.nodes?.[0]?.id || '',
    pages,
    updatedAt: Date.now()
  }
}

export function readMindflowRaw(vaultDir = getMountedVaultDir()) {
  const root = ensureVault(vaultDir)
  const file = mindflowFilePath(root)
  const existing = readJsonSafe(file, null)
  if (existing && Array.isArray(existing.pages) && existing.pages.length > 0) {
    if (normalizePagePaths(existing)) writeJsonAtomic(file, existing)
    return existing
  }
  const snap = getFullSnapshot(root)
  const seeded = makeInitialMindflowState(snap)
  writeJsonAtomic(file, seeded)
  return seeded
}

export function saveMindflowRaw(vaultDir, updater) {
  const root = ensureVault(vaultDir)
  const cur = readMindflowRaw(root)
  const next = typeof updater === 'function' ? updater(cur) : { ...cur, ...updater }
  next.updatedAt = Date.now()
  writeJsonAtomic(mindflowFilePath(root), next)
  return next
}

async function fetchLiveAgentsByHost(hosts) {
  const map = new Map()
  const queries = [
    runOrcaJson(['agent', 'list'], { timeoutMs: 4500 })
      .then((r) => ({ hostKey: 'local', agents: r.agents || [] }))
      .catch(() => ({ hostKey: 'local', agents: [] }))
  ]

  for (const h of hosts) {
    if (h.kind === 'environment' && h.environmentSelector) {
      queries.push(
        runOrcaJson(['agent', 'list', '--environment', h.environmentSelector], {
          timeoutMs: 4500
        })
          .then((r) => ({ hostKey: h.id, agents: r.agents || [] }))
          .catch(() => ({ hostKey: h.id, agents: [] }))
      )
    }
  }

  const results = await Promise.all(queries)
  for (const { hostKey, agents } of results) {
    for (const a of agents) {
      if (a && a.orcaSessionId) {
        map.set(a.orcaSessionId, { ...a, _hostKey: hostKey })
      }
    }
  }
  return map
}

function collectContextShelf(vaultSnap) {
  const shelf = []
  const seen = new Set()
  for (const n of vaultSnap.nodes) {
    for (const it of n.items) {
      const dedupeKey = it.feishu?.docToken || it.filePath || it.key
      if (seen.has(dedupeKey)) continue
      seen.add(dedupeKey)
      shelf.push({
        key: it.key,
        scope: n.id === '_global' ? '全局' : shortTitle(n.title),
        isGlobal: n.id === '_global',
        checkedGlobal: n.id === '_global' && it.checked,
        kind: it.feishu?.url ? 'feishu' : it.kind,
        title: it.title,
        url: it.feishu?.url || '',
        filePath: it.filePath || '',
        content: typeof it.content === 'string' ? it.content.slice(0, 12000) : '',
        feishu: it.feishu || null
      })
    }
  }
  return shelf
}

function collectNodeOutputs(node, vaultSnap) {
  // 自动合并该会话通过 MCP record_task_output 归档的产出文件
  const sessionVaultId = node.orcaSessionId
    ? `session/structured-agent-session-${node.orcaSessionId}`
    : ''
  const sNode = sessionVaultId
    ? vaultSnap.nodes.find((vn) => vn.id === sessionVaultId)
    : null

  return collectRunOutputs(sNode?.outputs || [],node.outputs || [])
}

const botServices=new Map()
const previewPages=new Map()
export function previewLocalBotCard(root,input) {
  const pages=previewPages.get(root)
  return localBots(root).preview(input,pages?{pages}:readMindflowRaw(root))
}
export function localBots(root) {
  if (!botServices.has(root)) botServices.set(root,createBotService({
    settleMs:3500,file:path.join(root,'.mindflow-bot-secrets.json'),read:()=>readMindflowRaw(root),save:fn=>saveMindflowRaw(root,fn)
  }))
  return botServices.get(root)
}

const questionServices=new Map()
function localQuestions(root) {
  const environment=host=>host?.startsWith('env:')?host.slice(4):''
  if (!questionServices.has(root)) questionServices.set(root,createQuestionRelay({
    dir:path.join(root,'.mindflow-questions'),read:()=>readMindflowRaw(root),
    history:(host,sid)=>readOrcaHistory(runOrcaJson,sid,undefined,environment(host)),
    send:(host,page,node,text,steer)=>runOrcaJson(['agent','send','orca_session_id:'+node.orcaSessionId,text,
      ...(steer?['--now']:[]),...(environment(host)?['--environment',environment(host)]:[])],{timeoutMs:18000})
  }))
  return questionServices.get(root)
}

export async function pollLocalQuestions(root,reply) {
  const pages=readJsonSafe(mindflowFilePath(root),null)?.pages || []
  const bound=pages.flatMap(page=>page.nodes.filter(n=>n.orcaSessionId && !n.orcaSessionId.startsWith('codex-native:')))
  if (!reply && !bound.some(n=>n.parentId)) return
  const catalog=await discoverOrcaCatalog(false)
  const agents=await fetchLiveAgentsByHost(catalog.hosts)
  const index=await indexOrca(catalog.projects || [],[...agents.values()].filter(a=>a._hostKey==='local'))
  for (const a of index.agents) agents.set(a.orcaSessionId,{...a,_hostKey:'local'})
  const relay=localQuestions(root)
  return reply ? relay.reply(reply,agents) : relay.observe(pages,agents)
}

export async function getMindflowSnapshot(vaultDir = getMountedVaultDir(), { forceCatalog = false,notifyBots=true } = {}) {
  const root = ensureVault(vaultDir)
  const [vaultSnap, catalog] = await Promise.all([
    Promise.resolve(getFullSnapshot(root)),
    discoverOrcaCatalog(forceCatalog)
  ])
  const localPlans=localScheduler(root)
  const liveAgentMap = await fetchLiveAgentsByHost(catalog.hosts)

  const local = [...liveAgentMap.values()].filter(a => a._hostKey === 'local')
  const index = await indexOrca(catalog.projects || [], local)
  for (const agent of index.agents) liveAgentMap.set(agent.orcaSessionId, {...agent,_hostKey:'local'})
  localPlans.update(catalog,index)
  let raw=readMindflowRaw(root)
  let autoLinked = false
  saveMindflowRaw(root, (st) => {
    for (const p of st.pages || []) {
      if (syncDesktopThreads(p,index.agents,'local')) autoLinked=true
      for (const n of p.nodes || []) {
        if (!n.orcaSessionId) continue
        const liveA = liveAgentMap.get(n.orcaSessionId)
        if (syncLiveModel(n,liveA?.model,liveA?.effort)) autoLinked = true
        if (liveA?.parentSessionId && !n.parentId && !n.manualRoot && !n.manualParent) {
          const parentNode = p.nodes.find((x) => x.orcaSessionId === liveA.parentSessionId)
          if (parentNode && !wouldCreateCycleLocal(p.nodes, n.id, parentNode.id)) {
            n.parentId = parentNode.id
            n.subagent = true
            delete n.offset
            autoLinked = true
          }
        }
      }
      const dismissed = new Set(p.dismissedSessions || [])
      for (const a of liveAgentMap.values()) {
        if (!a?.orcaSessionId || !a?.parentSessionId || dismissed.has(a.orcaSessionId)) continue
        if (p.nodes.some((x) => x.orcaSessionId === a.orcaSessionId)) continue
        const parentNode = p.nodes.find((x) => x.orcaSessionId === a.parentSessionId)
        if (!parentNode || hasLaunchingChild(p,parentNode,localRunningLocks)) continue
        p.nodes.push({
          id: uid('node'),
          parentId: parentNode.id,
          autoDiscovered: true,
          subagent: true,
          subagentFromSid: parentNode.orcaSessionId,
          workDir: String(a.worktreeId || '').split('::')[1] || a.folderPath || parentNode.workDir || p.workDir || '',
          title: shortTitle(a.title || '子代理任务'),
          agent: a.agent || 'codex',
          model: a.model || '',
          host: a._hostKey || 'local',
          prompt: '',
          inputs: [],
          outputs: [],
          orcaSessionId: a.orcaSessionId,
          launchedAgent: a.agent || 'codex',
          launchedModel: a.model || '',
          launchedHost: a._hostKey || 'local',
          createdAt: Date.now()
        })
        autoLinked = true
      }
    }
    return st
  })
  if (autoLinked) raw = readMindflowRaw(root)
  if (notifyBots) void localQuestions(root).observe(raw.pages,liveAgentMap)
  const summaries=localPlans.list()
  const planStates=new Map(summaries.map(p=>[p.id,p.state]))
  let totalRunning = 0

  const enrichedPages = raw.pages.map((page) => {
    let pageRunning = 0
    const enrichedNodes = (page.nodes || []).map((node) => {
      if (node.kind==='resource') return node
      const live = node.orcaSessionId ? liveAgentMap.get(node.orcaSessionId) : null
      const owner=live?._hostKey || node.sessionHost || node.launchedHost || node.host
      const execution=taskExecution(node,live,planStates,catalog.hosts.find(h=>h.id===owner)?.online,localRunningLocks.has(page.id+'::'+node.id))
      const {liveState}=execution
      if (liveState === 'working' || liveState === 'blocked' || liveState === 'waiting') {
        pageRunning++
        totalRunning++
      }

      return {
        planId:'',...node,
        sessionHost: node.orcaSessionId ? owner : node.host,
        ...execution,
        pendingQuestionTitle:live?.pendingQuestionTitle,hasPendingQuestion:!!live?.hasPendingQuestion,pendingQuestionKey:live?.pendingQuestionKey || '',
        lastAssistantMessage: live?.lastAssistantMessage || node.lastAssistantMessage || '',
        outputs: node.agent==='codex-native'?node.outputs:collectNodeOutputs(node, vaultSnap)
      }
    })

    return {
      ...page,
      displayWorkDir: compactHome(page.workDir || ''),
      runningCount: pageRunning,
      nodes: enrichedNodes
    }
  })

  // 汇总当前工作区尚未上画布的活跃会话，方便一键导入
  const boundSessionIds = new Set()
  for (const p of enrichedPages) {
    for (const n of p.nodes) {
      if (n.orcaSessionId) boundSessionIds.add(n.orcaSessionId)
    }
  }
  const orcaSessions = [...liveAgentMap.values()]
    .filter(a => a.orcaSessionId && (!a.repoHidden || boundSessionIds.has(a.orcaSessionId)))
    .map((a) => ({
      kind: a.kind,
      parentSessionId: a.parentSessionId || '',
      orcaSessionId: a.orcaSessionId,
      title: a.title || a.workspace || '未命名对话',
      lastPreview: a.lastAssistantMessage ? String(a.lastAssistantMessage).replace(/\s+/g, ' ').trim().slice(0, 96) : '',
      agent: a.agent || 'antigravity',
      state: a.state || 'done', lastError:a.lastError, failureKey:a.failureKey,
      hasPendingQuestion:!!a.hasPendingQuestion,pendingQuestionKey:a.pendingQuestionKey || '',
      repo: a.repo || '',
      model: a.model || '',
      effort: a.effort || '',
      workspace: a.workspace || '',
      worktreeId: a.worktreeId || '',
      updatedAt: a.updatedAt || 0, lastActivityAt:a.lastActivityAt || 0,
      workDir: String(a.worktreeId || '').split('::')[1] || a.folderPath || '',
      host: a._hostKey || 'local'
    }))

  queueMicrotask(() => { void drainLocalMessageQueues(root, liveAgentMap) })

  const snapshot={
    botTargets:publicBots(raw),
    hubMode: 'local',
    plans:summaries,
    desk: raw.desk || {},
    tabLabels: raw.tabLabels || {},
    tabOrders: raw.tabOrders || {},
    deployTargets: raw.deployTargets || [],
    customGroups: raw.customGroups || [],
    tabGroups: raw.tabGroups || {},
    activePageId: raw.activePageId || enrichedPages[0]?.id || '',
    selectedNodeId: raw.selectedNodeId || '',
    totalRunning,
    feishuRootFolder: vaultSnap.feishuRootFolder || null,
    catalog: {...catalog,projects:index.projects.map(p=>({...p,hostId:p.hostId || 'local'}))},
    shelf: collectContextShelf(vaultSnap),
    orcaSessions,
    unboundLiveSessions: orcaSessions.filter(a => !boundSessionIds.has(a.orcaSessionId)).slice(0,20),
    pages: enrichedPages
  }
  // A preview must not refresh the catalog, run the scheduler or drain message queues.
  previewPages.set(root,enrichedPages.map(({id,title,nodes})=>({id,title,nodes:nodes.map(n=>({
    id:n.id,kind:n.kind,botId:n.botId,downstreamIds:n.downstreamIds,title:n.title,
    outputs:n.outputs,lastAssistantMessage:n.lastAssistantMessage
  }))})))
  if (notifyBots && snapshot.botTargets.length) void localBots(root).evaluateBotNotifications(snapshot).catch(()=>console.warn('本地机器人投递账本不可用'))
  return snapshot
}

function resolveInputs(root,inputs=[]) {
  if (!inputs.some(i=>i.sourceKey)) return inputs
  const items = new Map(getFullSnapshot(root).nodes.flatMap(n=>n.items.map(i=>[i.key,i])))
  return inputs.map(i=>{
    const item = items.get(i.sourceKey)
    return item ? {...i,title:item.title,content:item.content || i.content,filePath:item.filePath || i.filePath} : i
  })
}

function syncNodeInputsToVaultSession(root,sid,title,dir,inputs,previous) {
  syncSessionInputs(root,sid,title,dir,resolveInputs(root,inputs),previous)
}

const localRunningLocks = new Set()
const localDispatches=createDispatchRegistry()

export async function stopMindflowNode(vaultDir,input) {
  const root=ensureVault(vaultDir)
  const node=stopTarget(readMindflowRaw(root),input)
  localQueue(root).setPaused(input,true)
  localBots(root).suppressTurn(input)
  const interrupt=(host,payload)=>interruptSession(runOrcaJson,localDispatches,{
    ...payload,environment:host?.startsWith('env:') ? host.slice(4) : ''
  })
  const result=node.planId ? await stopPlan(localScheduler(root),node.planId,interrupt)
    : await interrupt(node.launchedHost || node.host,{nodeId:node.id,orcaSessionId:node.orcaSessionId})
  return {mode:result.mode,snapshot:await getMindflowSnapshot(root)}
}

const schedulers=new Map()

async function dispatchLocalPlan(host,type,payload) {
  if (host!=='local') throw Error('请在本机项目执行派活')
  if (type==='readChat') return readOrcaHistory(runOrcaJson,payload.orcaSessionId,payload.cursor)
  const {node,workDir}=payload
  if (!fs.existsSync(workDir)) throw Error('计划项目目录不可用')
  const dispatch=localDispatches.begin(node)
  try { return await runPlanStep(node,workDir,dispatch.signal) }
  finally { dispatch.release() }
}

async function runPlanStep(node,workDir,signal) {
  const options={cwd:workDir,timeoutMs:25000,signal}
  if (node.orcaSessionId) {
    await runOrcaJson(['agent','send','orca_session_id:'+node.orcaSessionId,node.prompt,'--now'],options)
    return {orcaSessionId:node.orcaSessionId,execWorkDir:workDir}
  }
  const result=await launchWithEffort(runOrcaJson,['agent','launch','--agent',node.agent,'--model',node.model,
    '--worktree','path:'+workDir,'--surface','chat','--prompt',node.prompt],options,node)
  const sid=result.orcaSessionId || result.sessionId || result.agent?.orcaSessionId || result.receipt?.orcaSessionId || result.outcome?.orcaSessionId || result.outcome?.sessionId
  return {orcaSessionId:sid?.replace(/^orca_session_id:/,''),execWorkDir:workDir}
}

function localScheduler(root) {
  if (schedulers.has(root)) return schedulers.get(root)
  let target,refreshing,timer
  function schedule() {
    if (!timer && engine.list().some(p=>['running','paused'].includes(p.state))) {
      timer=setTimeout(async()=>{
        try {await refresh();engine.tick()} catch { /* Retry transient catalog failures. */ }
        finally {timer=null;schedule()}
      },2500)
      timer.unref?.()
    }
  }
  const engine=workflows({dataDir:root,write:writeJsonAtomic,dispatch:dispatchLocalPlan,
    pages:()=>readMindflowRaw(root).pages,worker:id=>id==='local'?target:null,
    onPlanSync:planTree(fn=>saveMindflowRaw(root,fn),localRunningLocks,n=>collectNodeOutputs(n,getFullSnapshot(root))),
    changed:()=>queueMicrotask(schedule)})
  function update(catalog,index) {
    target={models:catalog.models,agents:index.agents,projects:index.projects.filter(p=>!p.hostId || p.hostId==='local')}
  }
  async function refresh() {
    if (!refreshing) refreshing=(async()=>{
      const catalog=await discoverOrcaCatalog()
      const live=await fetchLiveAgentsByHost([])
      update(catalog,await indexOrca(catalog.projects,[...live.values()]))
    })().finally(()=>{refreshing=null})
    return refreshing
  }
  const scheduler={...engine,update,refresh}
  schedulers.set(root,scheduler)
  schedule()
  return scheduler
}

export async function runLocalMindflowPlan(vaultDir,input) {
  const scheduler=localScheduler(ensureVault(vaultDir))
  if (!['list','get','chat','save','template'].includes(input.op)) await scheduler.refresh()
  return scheduler.action(input)
}

export async function readMindflowImage(vaultDir,input) {
  const page=readMindflowRaw(vaultDir).pages.find(p=>p.id===input.pageId)
  const node=page?.nodes.find(n=>n.id===input.nodeId)
  let sid=node?.orcaSessionId
  if (node?.planId) {
    const plan=await runLocalMindflowPlan(vaultDir,{op:'get',id:node.planId})
    sid=plan.steps.find(s=>s.sid===input.expectedSessionId)?.sid
  }
  if (!sid || (input.expectedSessionId && input.expectedSessionId!==sid)) throw Error('会话已切换')
  return readChatImageDataUrl(input.path || input.filePath,{vaultDir,orcaSessionId:sid})
}

const localQueues = new Map()
function localQueue(root) {
  if (!localQueues.has(root)) localQueues.set(root,createMessageQueue({
    dir:path.join(root,'.queue-payloads'),read:()=>readMindflowRaw(root),
    save:fn=>saveMindflowRaw(root,fn),send:input=>runOrSteerMindflowNode(root,input)
  }))
  return localQueues.get(root)
}
let localQueueDraining = false

async function drainLocalMessageQueues(root, liveAgentMap) {
  if (localQueueDraining) return
  localQueueDraining = true
  try {
    const raw = readMindflowRaw(root)
    for (const page of raw.pages || []) {
      for (const node of page.nodes || []) {
        if (node.queuePaused || !Array.isArray(node.messageQueue) || node.messageQueue.length === 0) continue
        if (node.planId) continue
        const lockKey = `${page.id}::${node.id}`
        if (localRunningLocks.has(lockKey)) continue
        const live = node.orcaSessionId ? liveAgentMap.get(node.orcaSessionId) : null
        if (localQueue(root).guardFailure({pageId:page.id,nodeId:node.id},node,live)) continue
        if (live && ['working', 'waiting', 'blocked'].includes(live.state)) continue
        const head = node.messageQueue[0]
        if (!head) continue
        try {
          await localQueue(root).deliver({pageId:page.id,nodeId:node.id,itemId:head.id})
        } catch (err) {
          console.warn('MindFlow queue auto-send failed:',err.message)
        }
      }
    }
  } finally {
    localQueueDraining = false
  }
}

export async function manageLocalMindflowQueue(
  vaultDir = getMountedVaultDir(),
  input = {}
) {
  const root = ensureVault(vaultDir)
  const withdrawn=await localQueue(root).mutate(input)
  return { snapshot: await getMindflowSnapshot(root), withdrawn }
}

export async function runOrSteerMindflowNode(
  vaultDir = getMountedVaultDir(),
  { pageId, nodeId, promptOverride = '', images, files, steer = false, forceNewLaunch = false, answerQuestion, expectedSessionId }
) {
  const root = ensureVault(vaultDir)
  const raw = readMindflowRaw(root)
  const page = raw.pages.find((p) => p.id === pageId)
  if (!page) throw new Error('未找到对应工作区页面')
  const node = (page.nodes || []).find((n) => n.id === nodeId)
  if (!node || node.kind==='resource') throw new Error('未找到对应任务节点')

  const native=node.agent==='codex-native'
  if (node.orcaSessionId && native!==node.orcaSessionId.startsWith('codex-native:')) throw Error('请新建节点切换执行模式')
  if (node.planId) throw Error('请在派活步骤中操作')
  if (images!==undefined && !Array.isArray(images)) throw Error('图片格式不正确')
  if (files!==undefined && !Array.isArray(files)) throw Error('文件格式不正确')
  const hasAttachment = Boolean(images?.length || files?.length)
  if (hasAttachment && node.host && !['auto','local'].includes(node.host)) throw Error('该环境不支持传附件，请选择本机或使用 Hub worker')
  const text = String(promptOverride || (hasAttachment ? '' : node.prompt) || '').trim()
  if (!text && !hasAttachment) {
    throw new Error('请先在节点内填写任务需求或调整指令')
  }

  const lockKey = `${pageId}::${nodeId}`
  if (localRunningLocks.has(lockKey)) {
    throw new Error('该节点正在派发执行中，请勿重复点击')
  }
  localRunningLocks.add(lockKey)
  const dispatch=localDispatches.begin(node)

  try {

  const taskDir = node.workDir || page.workDir
  const answer=questionReply(node,{answerQuestion,expectedSessionId})
  const owner=node.sessionHost || node.launchedHost || node.host
  const environmentOf=host=>host?.startsWith('env:') ? host.slice(4) : ''
  const envSelector=environmentOf(answer ? owner : node.host)
  const {modelChanged,chatHandoff,launching}=launchPolicy(node,{answer,forceNewLaunch,
    crossHost:environmentOf(owner)!==envSelector,models:cachedCatalog?.models})
  const history=chatHandoff ? await buildHandoff(node,runOrcaJson,envSelector) : ''
  localBots(root).beginTurn({pageId,nodeId},raw)
  const team = page.nodes.some(c=>c.parentId === nodeId)
    ? resolveNodeTeam(await getMindflowSnapshot(root),{pageId,nodeId})
    : resolveNodeTeam({...raw,catalog:cachedCatalog},{pageId,nodeId})
  const inputs = taskInputs(page,node)
  const prefix = teamPromptPrefix(team,launching)

  if (native) {
    if (envSelector) throw Error('原生 Codex 需要在本机运行')
    const result=await runCodex({workDir:taskDir,images,files,node:{...node,prompt:text,
      inputs:resolveInputs(root,inputs),teamRoster:prefix}},{signal:dispatch.signal,vaultDir:root,workerId:'local',notify:()=>getMindflowSnapshot(root)})
    saveMindflowRaw(root,st=>{
      const p=st.pages.find(p=>p.id===pageId)
      const n=p?.nodes.find(n=>n.id===nodeId)
      if (!n) return st
      bindLaunchedSession(st,p,n,result.orcaSessionId)
      Object.assign(n,{prompt:text,launchedAgent:node.agent,launchedModel:node.model,launchedEffort:node.effort,launchedHost:node.host})
      if (node.queuePaused) { delete n.queuePaused; delete n.queueFailure; n.queueRevision=(n.queueRevision || 0)+1 }
      return st
    })
    return await getMindflowSnapshot(root)
  }
  const savedImages=saveIncomingImages(images,{vaultDir:root})
  const savedFiles=saveIncomingFiles(files,{vaultDir:root})
  const instruction=formatPromptWithAttachments(text,savedImages,savedFiles)
  // 情况 1：已有运行/就绪会话，且未切换模型或机器 -> 通过 orca agent send 排队或立即插队 (--now)
  if (!launching) {
    syncNodeInputsToVaultSession(
      root,
      node.orcaSessionId,
      node.title,
      taskDir,
      inputs
    )
    const sendArgs = ['agent', 'send', `orca_session_id:${node.orcaSessionId}`, prefix + instruction]
    if (steer) sendArgs.push('--now')
    if (envSelector) sendArgs.push('--environment', envSelector)
    await runOrcaJson(sendArgs, { signal:dispatch.signal, cwd: taskDir, timeoutMs: 15000 })
    if (node.queuePaused) localQueue(root).setPaused({pageId,nodeId},false)

    saveMindflowRaw(root, (st) => {
      const p = st.pages.find((x) => x.id === pageId)
      const n = p?.nodes.find((x) => x.id === nodeId)
      if (n) n.prompt = text || (savedImages.length && !savedFiles.length ? '［附图］' : '［附件］')
      return st
    })
    return await getMindflowSnapshot(root)
  }

  // 情况 2：首次启动，或在节点里切换了新模型/新机器接力！
  let prevNote = history
  if (node.orcaSessionId && modelChanged && !history) {
    prevNote = `本节点前序阶段在 [${node.launchedAgent}/${node.launchedModel || '默认'}] 上的阶段结论：${node.lastAssistantMessage || '请结合当前工作区最新状态继续推进'}`
  }

  const header = contextHeader(resolveInputs(root,inputs), prevNote)
  const defaultTaskPrompt = savedImages.length && !savedFiles.length ? '请查看附图。' : '请查看并处理所附文件。'
  const fullPrompt = formatPromptWithAttachments(`${header}${prefix}【当前节点任务：${node.title}】\n${text || defaultTaskPrompt}\n\n（注：若上下文较多可调用 context_dock MCP 的 get_active_context；完成后请调用 record_task_output 归档核心结论与产出文件。${nodeIdentityHint(node,true)}）`,savedImages,savedFiles)

  let execWorkDir = taskDir && fs.existsSync(taskDir) ? taskDir : ''
  if (!envSelector && node.workDir && !execWorkDir) throw Error('原会话工作目录不可用，请检查工作树')
  if (!envSelector && !execWorkDir) {
    const fallbackDir = path.join(os.homedir(), 'orca', 'projects', 'mindflow-workspace')
    fs.mkdirSync(fallbackDir, { recursive: true })
    await runOrcaJson(['repo', 'add', '--path', fallbackDir, '--kind', 'folder'], {
      cwd: fallbackDir,
      timeoutMs: 6000
    }).catch(() => {})
    execWorkDir = fallbackDir
  }

  const launchArgs = ['agent', 'launch', '--agent', node.agent || 'antigravity']
  if (node.model) launchArgs.push('--model', node.model)
  if (envSelector) {
    launchArgs.push('--environment', envSelector)
  } else if (execWorkDir) {
    launchArgs.push('--worktree', `path:${execWorkDir}`)
  }
  launchArgs.push('--surface', 'chat', '--prompt', fullPrompt)

  let launchRes
  try {
    launchRes = await launchWithEffort(runOrcaJson,launchArgs, { signal:dispatch.signal,
      cwd: !envSelector && execWorkDir ? execWorkDir : os.homedir(),
      timeoutMs: 25000
    },node)
  } catch (err) {
    if (!envSelector && execWorkDir && /No Orca workspace|not found|selector_not_found/i.test(String(err.message || ''))) {
      await runOrcaJson(['repo', 'add', '--path', execWorkDir, '--kind', 'folder'], {
        cwd: execWorkDir,
        timeoutMs: 6000
      }).catch(() => {})
      launchRes = await launchWithEffort(runOrcaJson,launchArgs, { signal:dispatch.signal,
        cwd: execWorkDir,
        timeoutMs: 25000
      },node)
    } else {
      throw err
    }
  }

  // 从返回结果或最新 agent list 中提取新会话的 orcaSessionId
  let newSessionId =
    launchRes?.orcaSessionId ||
    launchRes?.sessionId ||
    launchRes?.agent?.orcaSessionId ||
    launchRes?.outcome?.orcaSessionId || launchRes?.outcome?.sessionId ||
    launchRes?.receipt?.orcaSessionId ||
    ''
  if (typeof newSessionId === 'string' && newSessionId.startsWith('orca_session_id:')) {
    newSessionId = newSessionId.slice('orca_session_id:'.length)
  }

  if (chatHandoff && (!newSessionId || newSessionId===node.orcaSessionId)) throw Error('未确认接力会话，原绑定已保留')
  if (!newSessionId) {
    const listArgs = ['agent', 'list']
    if (envSelector) listArgs.push('--environment', envSelector)
    const listRes = await runOrcaJson(listArgs, { timeoutMs: 6000 }).catch(() => ({
      agents: []
    }))
    const candidates = (listRes.agents || [])
      .filter((a) => a.orcaSessionId && a.agent === (node.agent || 'antigravity'))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    if (candidates[0]?.orcaSessionId) {
      newSessionId = candidates[0].orcaSessionId
    }
  }

  if (newSessionId) {
    if (node.parentId) localQuestions(root).arm(newSessionId)
    syncNodeInputsToVaultSession(root, newSessionId, node.title, taskDir, inputs)
  }

  saveMindflowRaw(root, (st) => {
    const p = st.pages.find((x) => x.id === pageId)
    const n = p?.nodes.find((x) => x.id === nodeId)
    if (n) {
      n.prompt = text || (savedImages.length && !savedFiles.length ? '［附图］' : '［附件］')
      if (node.queuePaused) { delete n.queuePaused; delete n.queueFailure; n.queueRevision=(n.queueRevision || 0)+1 }
      bindLaunchedSession(st,p,n,newSessionId)
      n.launchedAgent = n.agent
      n.launchedModel = node.model
      n.launchedEffort = launchRes?.launchedEffort ?? node.effort ?? ''
      if (n.effort===node.effort) n.effort=n.launchedEffort
      n.launchedHost = n.host
    }
    if (p) p.selectedNodeId = nodeId
    if (st.activePageId === pageId) st.selectedNodeId = nodeId
    return st
  })

  return await getMindflowSnapshot(root)
  } finally {
    dispatch.release()
    localRunningLocks.delete(lockKey)
  }
}

export async function spawnLocalMindflowSubagent(
  vaultDir = getMountedVaultDir(),
  input = {}
) {
  const root = ensureVault(vaultDir)
  const prompt = String(input.prompt || '').trim()
  if (!prompt) throw new Error('请填写子代理执行指令')

  const cleanDir = (d) => String(d || '').normalize('NFC').replace(/\/+$/, '')
  const reqDir = cleanDir(input.workDir || '')
  const parentSid = String(input.parentSessionId || '')
    .replace(/^orca_session_id:|^structured-agent-session-/, '')
    .trim()

  const [vaultSnap, catalog] = await Promise.all([
    Promise.resolve(getFullSnapshot(root)),
    discoverOrcaCatalog(false)
  ])
  const liveAgentMap = await fetchLiveAgentsByHost(catalog.hosts)
  const local = [...liveAgentMap.values()].filter((a) => a._hostKey === 'local')
  const index = await indexOrca(catalog.projects || [], local)
  for (const agent of index.agents) liveAgentMap.set(agent.orcaSessionId, { ...agent, _hostKey: 'local' })

  const liveParent = parentSid ? liveAgentMap.get(parentSid) : null
  const liveParentDir = liveParent
    ? cleanDir(String(liveParent.worktreeId || '').split('::')[1] || liveParent.folderPath || '')
    : ''
  const effectiveDir = reqDir || liveParentDir

  const query =
    input.modelQuery ||
    (input.agent && input.model ? `${input.agent}::${input.model}` : input.model || 'astra6.3')
  const resolved = resolveSubagentModel(query, catalog.models || [])

  let targetPageId = ''
  let parentId = ''
  let childId = ''

  saveMindflowRaw(root, (st) => {
    let page =
      (input.pageId && st.pages.find((p) => p.id === input.pageId)) ||
      (input.parentNodeId && st.pages.find(p=>p.nodes?.some(n=>n.id===input.parentNodeId))) ||
      (parentSid && st.pages.find((p) => p.nodes?.some((n) => n.orcaSessionId === parentSid))) ||
      (effectiveDir && st.pages.find((p) => cleanDir(p.workDir) === effectiveDir)) ||
      null

    if (!page && effectiveDir) {
      page = {
        id: uid('page'),
        title: shortTitle(path.basename(effectiveDir) || '工作区'),
        workDir: effectiveDir,
        projectHost: input.host || 'local',
        selectedNodeId: '',
        nodes: []
      }
      st.pages.push(page)
    }
    page = page || st.pages.find((p) => p.id === st.activePageId) || st.pages[0]
    if (!page) throw new Error('未找到可用工作区页面')
    targetPageId = page.id

    let parentNode =
      (input.parentNodeId && page.nodes.find((n) => n.id === input.parentNodeId)) ||
      (parentSid && page.nodes.find((n) => n.orcaSessionId === parentSid)) ||
      null

    if (!parentNode && parentSid) {
      const pHost = liveParent?._hostKey || page.projectHost || 'local'
      const pAgent = liveParent?.agent || 'antigravity'
      const pModel = liveParent?.model || ''
      parentNode = {
        id: uid('node'),
        parentId: null,
        workDir: effectiveDir || page.workDir || '',
        title: shortTitle(liveParent?.title || page.title || '主任务'),
        agent: pAgent,
        model: pModel,
        host: pHost,
        prompt: '',
        inputs: [],
        outputs: [],
        orcaSessionId: parentSid,
        launchedAgent: pAgent,
        launchedModel: pModel,
        launchedHost: pHost,
        lastAssistantMessage: liveParent?.lastAssistantMessage || '',
        createdAt: Date.now()
      }
      page.nodes.push(parentNode)
    }

    if (parentNode?.kind==='resource' || (!parentNode && input.parentNodeId)) throw Error('未找到指定主控节点')
    if (!parentNode) parentNode = fallbackParent(page,liveAgentMap)

    const host = input.host || parentNode?.host || page.projectHost || 'local'
    const execDir = effectiveDir || parentNode?.workDir || page.workDir || ''
    const inheritedInputs = parentNode
      ? collectNodeOutputs(parentNode, vaultSnap).map((o) => ({
          id: uid('in'),
          kind: 'output',
          title: o.title,
          filePath: o.filePath || '',
          content: o.summary || ''
        }))
      : []

    const upstreamPlan =
      String(input.planSummary || '').trim() ||
      (parentNode?.orcaSessionId && liveAgentMap.get(parentNode.orcaSessionId)?.lastAssistantMessage) ||
      parentNode?.lastAssistantMessage ||
      ''
    if (upstreamPlan && !inheritedInputs.some((i) => i.content && upstreamPlan.includes(i.content.slice(0, 80)))) {
      inheritedInputs.unshift({
        id: uid('in'),
        kind: 'output',
        title: `${parentNode?.title || '上级任务'} · 规划上下文`,
        filePath: '',
        content: upstreamPlan.slice(0, 4000)
      })
    }

    childId = typeof input.childNodeId==='string' && /^node_[a-z0-9_]{6,48}$/i.test(input.childNodeId) ? input.childNodeId : uid('node')
    if (page.nodes.some(n=>n.id===childId)) throw Error('子任务已存在')
    parentId = parentNode?.id || null
    const childTitle =
      String(input.title || '').trim().slice(0, 100) ||
      `执行 · ${(parentNode?.title || '子代理任务').slice(0, 36)}`

    const newNode = {
      id: childId,
      parentId,
      subagent: true,
      subagentFromSid: parentNode?.orcaSessionId || parentSid || '',
      workDir: execDir,
      title: childTitle,
      agent: resolved.agent,
      model: resolved.model,
      host,
      prompt,
      inputs: inheritedInputs,
      outputs: [],
      orcaSessionId: '',
      launchedAgent: '',
      launchedModel: '',
      launchedHost: '',
      createdAt: Date.now()
    }
    page.nodes.push(configureNewTask(newNode,input,catalog.models))
    page.selectedNodeId = childId
    if (st.activePageId === page.id) st.selectedNodeId = childId
    return st
  })

  const snap = await runOrSteerMindflowNode(root, {
    pageId: targetPageId,
    nodeId: childId,
    promptOverride: prompt,
    forceNewLaunch: true
  })
  const created = snap.pages.find((p) => p.id === targetPageId)?.nodes.find((n) => n.id === childId)
  return {
    ok: true,
    pageId: targetPageId,
    parentNodeId: parentId,
    childNodeId: childId,
    orcaSessionId: created?.orcaSessionId || '',
    agent: resolved.agent,
    model: resolved.model,
    modelLabel: resolved.shortLabel,
    host: created?.host || 'local',
    snapshot: snap
  }
}

export async function readMindflowNodeChat(
  vaultDir = getMountedVaultDir(),
  { pageId, nodeId, cursor, expectedSessionId }
) {
  const root = ensureVault(vaultDir)
  const raw = readMindflowRaw(root)
  const page = raw.pages.find((p) => p.id === pageId)
  const node = page?.nodes?.find((n) => n.id === nodeId)
  if (!node || !node.orcaSessionId) {
    return {
      orcaSessionId: '',
      state: 'idle',
      entries: []
    }
  }

  const ownerHost = node.launchedHost || node.host || 'local'
  const envSelector = ownerHost.startsWith('env:') ? ownerHost.slice(4) : ''
  if (expectedSessionId && expectedSessionId!==node.orcaSessionId) throw Error('会话已切换，请刷新')
  return readOrcaHistory(runOrcaJson,node.orcaSessionId,cursor,envSelector)
}

export async function focusNativeOrcaSession(
  vaultDir = getMountedVaultDir(),
  { pageId, nodeId }
) {
  const root = ensureVault(vaultDir)
  const raw = readMindflowRaw(root)
  const page = raw.pages.find((p) => p.id === pageId)
  const node = page?.nodes?.find((n) => n.id === nodeId)
  if (!page) throw new Error('未找到工作区')

  const taskDir = node?.workDir || page.workDir
  if (taskDir && fs.existsSync(taskDir)) {
    await runOrcaJson(['worktree', 'activate', '--worktree', `path:${taskDir}`], {
      timeoutMs: 6000
    }).catch(() => {})
  }
  return { ok: true, orcaSessionId: node?.orcaSessionId || '' }
}

function wouldCreateCycleLocal(nodes, childId, candidateParentId) {
  if (!candidateParentId) return false
  if (childId === candidateParentId) return true
  const byId = new Map((nodes || []).map((n) => [n.id, n]))
  const seen = new Set([childId])
  let curr = candidateParentId
  while (curr) {
    if (seen.has(curr)) return true
    seen.add(curr)
    curr = byId.get(curr)?.parentId || null
  }
  return false
}

export async function mutateMindflowGraph(
  vaultDir = getMountedVaultDir(),
  { op, payload = {} }
) {
  const root = ensureVault(vaultDir)

  if (payload.syncOrca === true) {
    const target = renameTarget(await getMindflowSnapshot(root),op,payload)
    await renameOrca(runOrcaJson,target)
    if (target.kind === 'project') payload = {...payload,label:''}
  }
  saveMindflowRaw(root, (st) => {
    if (op === 'setDeskFlag') return setDeskFlag(st,payload)
    if (op==='upsertBotTarget' || op==='removeBotTarget') return localBots(root).mutate(st,op,payload,uid)
    if (deployOps.includes(op)) return mutateDeployTargets(st,op,payload,uid)
    if (Object.hasOwn(tabMutations, op)) return tabMutations[op](st, payload)
    if (op === 'selectPage') {
      const p = st.pages.find((x) => x.id === payload.pageId)
      if (!p) throw new Error(`未找到目标工作区标签: ${payload.pageId}`)
      st.activePageId = p.id
      st.selectedNodeId =
        p.selectedNodeId && p.nodes.some((n) => n.id === p.selectedNodeId)
          ? p.selectedNodeId
          : p.nodes[0]?.id || ''
      return st
    }

    if (op === 'addPage') {
      const host = payload.host || 'local'
      const title = shortTitle(payload.title || path.basename(cleanWorkDirInput(payload.workDir)) || '新工作区')
      return addWorkspacePage(st, payload, {uid, title, host})
    }

    if (op === 'removePage') {
      if (st.pages.length <= 1) return st
      clearPageTabs(st, payload.pageId)
      localScheduler(root).cancelNodes(st.pages.find(p=>p.id===payload.pageId)?.nodes || [])
      st.pages = st.pages.filter((p) => p.id !== payload.pageId)
      if (st.activePageId === payload.pageId) {
        const first = st.pages[0]
        st.activePageId = first?.id || ''
        st.selectedNodeId = first?.selectedNodeId || first?.nodes?.[0]?.id || ''
      }
      return st
    }

    const page = st.pages.find((p) => p.id === (payload.pageId || st.activePageId))
    if (!page) throw new Error('未找到目标工作区页面')

    if (mutateResources(page,op,payload,uid,(n,previous)=>{
      syncNodeInputsToVaultSession(root,n.orcaSessionId,n.title,n.workDir || page.workDir,taskInputs(page,n),previous)
    },st.deployTargets,st.botTargets)) return st

    if (op === 'layout') {
      applyLayout(page, payload)
      return st
    }

    if (op === 'selectNode') {
      const hit = page.nodes.find((n) => n.id === payload.nodeId)
      if (!hit) throw new Error('未找到目标节点')
      page.selectedNodeId = hit.id
      if (st.activePageId === page.id) st.selectedNodeId = hit.id
      return st
    }

    if (op === 'setParent') {
      const node = page.nodes.find((n) => n.id === payload.nodeId)
      if (!node) throw new Error('未找到目标节点')
      const nextParentId = payload.parentId ? String(payload.parentId) : null
      if (nextParentId) {
        const parent = page.nodes.find((n) => n.id === nextParentId)
        if (!parent) throw new Error('未找到上级节点')
        if (wouldCreateCycleLocal(page.nodes, node.id, parent.id)) {
          throw new Error('不能将上级任务连为自己的子任务')
        }
        node.parentId = parent.id
        node.manualParent = true
        delete node.manualRoot
        delete node.offset
      } else {
        node.parentId = null
        node.manualRoot = true
        delete node.manualParent
        delete node.subagent
        delete node.offset
      }
      return st
    }

    if (op === 'addNode') {
      const newId = typeof payload.nodeId==='string' && /^node_[a-z0-9_]{6,48}$/i.test(payload.nodeId) ? payload.nodeId : uid('node')
      if (page.nodes.some(n=>n.id===newId)) return st
      let parent = null
      if (payload.parentId) {
        parent = page.nodes.find((n) => n.id === payload.parentId)
        if (!parent) throw new Error(`未找到父节点: ${payload.parentId}`)
      }
      const inheritedInputs =
        parent
          ? collectNodeOutputs(parent, getFullSnapshot(root)).map((o) => ({
              id: uid('in'),
              kind: 'output',
              title: o.title,
              filePath: o.filePath || '',
              content: o.summary || ''
            }))
          : []
      const newNode = {
        id: newId,
        parentId: parent ? parent.id : null,
        workDir: parent?.workDir || '',
        title: payload.title || (parent ? '新建子分支任务' : '新建独立主事项'),
        agent: payload.agent || parent?.agent || 'antigravity',
        model: payload.model || parent?.model || 'gemini-4-neon',
        effort: parent?.effort || '',
        host: payload.host || parent?.host || page.projectHost || 'local',
        prompt: payload.prompt || '',
        inputs: inheritedInputs,
        outputs: [],
        orcaSessionId: '',
        launchedAgent: '',
        launchedModel: '',
        launchedHost: '',
        createdAt: Date.now()
      }
      page.nodes.push(configureNewTask(newNode,payload,cachedCatalog?.models))
      page.selectedNodeId = newId
      if (st.activePageId===page.id) st.selectedNodeId = newId
      return st
    }

    if (op === 'importSession') {
      if (!payload.orcaSessionId) throw Error('请选择有效的 Orca 会话')
      const existing = page.nodes.find(n => n.orcaSessionId === payload.orcaSessionId)
      if (existing) {
        if (payload.editLabel) throw Error('会话已关联，请在任务列表中编辑')
        if (typeof payload.duty === 'string') existing.duty = normalizeDuty(payload.duty)
        page.selectedNodeId = existing.id
        if (st.activePageId === page.id) st.selectedNodeId = existing.id
        return st
      }
      const newId = uid('node')
      const agent = payload.agent || 'antigravity'
      const model = payload.model || ''
      const host = payload.host || 'local'
      const imported={
        id: newId,
        parentId: payload.parentId || null,
        workDir: payload.workDir || '',
        duty: normalizeDuty(payload.duty),
        note: typeof payload.note === 'string' ? payload.note.trim().slice(0,500) : '',
        title: payload.editLabel && payload.title?.trim() || shortTitle(payload.title || '导入对话'),
        agent,
        model,
        host,
        prompt: '',
        inputs: [],
        outputs: [],
        orcaSessionId: payload.orcaSessionId || '',
        launchedAgent: agent,
        launchedModel: model,
        launchedHost: host,
        createdAt: Date.now()
      }
      if (agent==='codex-native') updateEffort(imported,payload,cachedCatalog?.models)
      page.nodes.push(imported)
      page.selectedNodeId = newId
      if (st.activePageId === page.id) st.selectedNodeId = newId
      return st
    }

    if (op === 'updateNode') {
      const node = page.nodes.find((n) => n.id === payload.nodeId)
      if (!node) return st
      if (typeof payload.duty === 'string') node.duty = normalizeDuty(payload.duty)
      if (typeof payload.note === 'string') node.note = payload.note.trim().slice(0,500)
      if (typeof payload.title === 'string' && payload.title!==node.title) {
        node.title=payload.title
        if (!node.orcaSessionId) node.titleEdited=true
        if (node.planId) node.usePlanTitle=false
      }
      if (typeof payload.agent === 'string') node.agent = payload.agent
      if (typeof payload.model === 'string') node.model = payload.model
      if (typeof payload.host === 'string') node.host = payload.host
      if (typeof payload.prompt === 'string') node.prompt = payload.prompt
      updateEffort(node,payload,cachedCatalog?.models)
      return st
    }

    if (op === 'deleteNode') {
      const toRemove = new Set([payload.nodeId])
      let added = true
      while (added) {
        added = false
        for (const n of page.nodes) {
          if (n.parentId && toRemove.has(n.parentId) && !toRemove.has(n.id)) {
            toRemove.add(n.id)
            added = true
          }
        }
      }
      localScheduler(root).cancelNodes(page.nodes.filter(n=>toRemove.has(n.id)))
      page.nodes = page.nodes.filter((n) => !toRemove.has(n.id))
      if (!page.nodes.some(n=>n.kind!=='resource')) {
        page.nodes.push({
          id: uid('node'),
          parentId: null,
          title: `${page.title || '工作区'} 主控事项`,
          agent: 'antigravity',
          model: 'gemini-4-neon',
          host: page.projectHost || 'local',
          prompt: '',
          inputs: [],
          outputs: [],
          orcaSessionId: '',
          launchedAgent: '',
          launchedModel: '',
          launchedHost: '',
          createdAt: Date.now()
        })
      }
      if (toRemove.has(page.selectedNodeId) || !page.selectedNodeId) page.selectedNodeId=page.nodes.find(n=>n.kind!=='resource')?.id || ''
      if (toRemove.has(st.selectedNodeId)) {
        st.selectedNodeId = page.nodes.find(n=>n.kind!=='resource')?.id || ''
      }
      return st
    }

    if (op === 'attachInput') {
      const node = page.nodes.find((n) => n.id === payload.nodeId)
      if (!node || !payload.item) throw new Error('未找到挂载目标节点')
      const item = payload.item
      const dup = (node.inputs || []).some((x) => {
        if (item.sourceKey && x.sourceKey) return x.sourceKey === item.sourceKey
        if (item.url && x.url) return x.url === item.url
        if (item.filePath && x.filePath) return x.filePath === item.filePath
        if (!item.sourceKey && !item.url && !item.filePath) return x.title === item.title
        return false
      })
      if (!dup) {
        const previous = node.inputs || []
        node.inputs = [
          ...previous,
          {
            id: uid('in'),
            kind: item.kind || 'feishu',
            title: item.title || '上下文',
            url: item.url || '',
            filePath: item.filePath || '',
            content: item.content || '',
            sourceKey: item.sourceKey || ''
          }
        ]
        // 若该节点已绑定活跃会话，立即同步写入该会话的 ContextVault 以便下一轮对话立刻生效！
        if (node.orcaSessionId) {
          syncNodeInputsToVaultSession(
            root,
            node.orcaSessionId,
            node.title,
            node.workDir || page.workDir,
            taskInputs(page,node),taskInputs(page,node,previous)
          )
        }
      }
      return st
    }

    if (op === 'detachInput') {
      const node = page.nodes.find((n) => n.id === payload.nodeId)
      if (!node) return st
      const previous = node.inputs || []
      node.inputs = previous.filter(x=>x.id !== payload.inputId)
      if (node.orcaSessionId) syncNodeInputsToVaultSession(root,node.orcaSessionId,node.title,node.workDir || page.workDir,taskInputs(page,node),taskInputs(page,node,previous))
      return st
    }

    return st
  })

  return await getMindflowSnapshot(root,{forceCatalog:payload.syncOrca === true})
}
