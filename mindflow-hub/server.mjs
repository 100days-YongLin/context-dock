#!/usr/bin/env node
import { validateIncomingImages } from './images.mjs'
import { workflows,planTree } from './workflows.mjs'
import { compactInputs } from './context.mjs'
/**
 * MindFlow Standalone Hub Server (24/7 Ubuntu / Cloud / Home Server)
 * Zero external npm dependencies — runs on any standard Node.js >= 18 on Ubuntu/macOS.
 */
import { setDeskFlag, setTabLabel, renameTarget } from './labels.mjs'
import { applyLayout } from './layout.mjs'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_HTML_PATH = path.resolve(
  __dirname,
  '../context-dock-plugin/src/editor.html'
)
const BUNDLED_HTML_PATH = path.join(__dirname, 'public', 'index.html')
const MAX_BODY_BYTES = 16 * 1024 * 1024

function uid(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`
}

function parseCliArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--port' && argv[i + 1]) out.port = Number(argv[++i])
    else if (a === '--bind' && argv[i + 1]) out.bind = argv[++i]
    else if (a === '--token' && argv[i + 1]) out.token = argv[++i]
    else if (a === '--data-dir' && argv[i + 1]) out.dataDir = argv[++i]
  }
  return out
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

function compactRemoteHome(p) {
  const s = String(p || '').trim()
  if (!s) return ''
  return s.replace(/^\/Users\/[^/]+/, '~').replace(/^\/home\/[^/]+/, '~')
}

function parseCookies(cookieHeader) {
  const map = Object.create(null)
  const raw = String(cookieHeader || '')
  if (!raw) return map
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const k = part.slice(0, idx).trim()
    const v = part.slice(idx + 1).trim()
    if (!k) continue
    try {
      map[k] = decodeURIComponent(v)
    } catch {
      map[k] = v
    }
  }
  return map
}

function rebuildMergedShelf(st) {
  const seen = new Set()
  const out = []
  const byWorker = st.shelfByWorker && typeof st.shelfByWorker === 'object' ? st.shelfByWorker : {}
  for (const wid of Object.keys(byWorker)) {
    for (const item of byWorker[wid] || []) {
      if (!item) continue
      const dk = item.feishu?.docToken || item.url || item.filePath || item.key
      if (!dk || seen.has(dk)) continue
      seen.add(dk)
      out.push(item)
    }
  }
  for (const item of [...(st.manualShelf || []), ...(st.legacyShelf || [])]) {
    if (!item) continue
    const dk = item.feishu?.docToken || item.url || item.filePath || item.key
    if (!dk || seen.has(dk)) continue
    seen.add(dk)
    out.push(item)
  }
  if (out.length === 0 && Array.isArray(st.shelf) && Object.keys(byWorker).length === 0) {
    return st.shelf
  }
  return out
}

export function createStandaloneHub({
  dataDir = process.env.MINDFLOW_DATA_DIR || path.join(__dirname, 'data'),
  authToken = process.env.MINDFLOW_TOKEN || '',
  htmlPath = fs.existsSync(BUNDLED_HTML_PATH) ? BUNDLED_HTML_PATH : DEFAULT_HTML_PATH
} = {}) {
  fs.mkdirSync(dataDir, { recursive: true })
  const stateFile = path.join(dataDir, 'hub-state.json')

  function normalizeLoadedState(st) {
    let dirty = false
    for (const p of st.pages || []) {
      for (const n of p.nodes || []) {
        if (n.orcaSessionId) {
          // 修复历史迁移造成的 launchedHost === 'local'/'auto' 失配误触发「切模型接力」
          if (
            (!n.launchedHost || n.launchedHost === 'local' || n.launchedHost === 'auto') &&
            n.host &&
            n.host !== 'auto' &&
            n.host !== 'local'
          ) {
            n.launchedHost = n.host
            dirty = true
          }
          // 修复初始种子节点未手动改过模型但 model 与 launchedModel 不一致的旧数据
          if (
            !n.prompt &&
            n.launchedModel === 'gemini-4-carbon' &&
            n.model === 'gemini-4-neon' &&
            (n.id === 'node_phd_root' || n.id === 'node_cd_root')
          ) {
            n.model = n.launchedModel
            dirty = true
          }
        }
      }
      if (!p.selectedNodeId || !(p.nodes || []).some((n) => n.id === p.selectedNodeId)) {
        p.selectedNodeId = p.nodes?.[0]?.id || ''
      }
    }
    const activePage = (st.pages || []).find((p) => p.id === st.activePageId) || st.pages?.[0]
    if (activePage) {
      if (st.activePageId !== activePage.id) {
        st.activePageId = activePage.id
        dirty = true
      }
      if (!st.selectedNodeId || !(activePage.nodes || []).some((n) => n.id === st.selectedNodeId)) {
        st.selectedNodeId = activePage.selectedNodeId || activePage.nodes?.[0]?.id || ''
        dirty = true
      }
    }
    if (dirty) {
      try {
        writeJsonAtomic(stateFile, st)
      } catch {}
    }
    return st
  }

  function readState() {
    const fallback = {
      version: 2,
      activePageId: 'page_default',
      selectedNodeId: 'node_root_1',
      feishuRootFolder: {
        type: 'wiki',
        spaceId: '7717925595329547265',
        token: '7717925595329547265',
        title: 'PromptRules',
        url: 'https://fcnupfi7uk2l.feishu.cn/wiki/MnmGwB2TCi71ylkjXU3cYvbgnRh'
      },
      shelf: [],
      shelfByWorker: {},
      manualShelf: [],
      pages: [
        {
          id: 'page_default',
          title: '主力工作区',
          workDir: '',
          selectedNodeId: 'node_root_1',
          nodes: [
            {
              id: 'node_root_1',
              parentId: null,
              title: '主控任务节点',
              agent: 'antigravity',
              model: 'gemini-4-neon',
              host: 'auto',
              prompt: '',
              inputs: [],
              outputs: [],
              orcaSessionId: '',
              launchedAgent: '',
              launchedModel: '',
              launchedHost: '',
              lastAssistantMessage: '',
              createdAt: Date.now()
            }
          ]
        }
      ],
      knownWorkers: {},
      updatedAt: Date.now()
    }
    const loaded = readJsonSafe(stateFile, null)
    const merged =
      loaded && Array.isArray(loaded.pages) ? { ...fallback, ...loaded } : fallback
    // Older deployments stored manual and worker cards in one array. Keep
    // unmatched cards until a worker claims them in an authoritative heartbeat.
    if (loaded && !loaded.shelfByWorker && Array.isArray(loaded.shelf)) {
      merged.legacyShelf = loaded.shelf
    }
    return normalizeLoadedState(merged)
  }

  function saveState(updater) {
    const cur = readState()
    const next = typeof updater === 'function' ? updater(cur) : { ...cur, ...updater }
    next.shelf = rebuildMergedShelf(next)
    next.updatedAt = Date.now()
    writeJsonAtomic(stateFile, next)
    return next
  }

  // Live worker registry: workerId -> { id, label, lastSeenAt, hasFeishuSync, agents, models, projects, queue, pollRes }
  const workers = new Map()
  const pendingJobs = new Map()
  const runningNodeLocks = new Set()
  const browserSseClients = new Set()

  const WORKER_ONLINE_TTL_MS = 15000

  function isWorkerOnline(w) {
    return Boolean(w && Date.now() - w.lastSeenAt < WORKER_ONLINE_TTL_MS)
  }

  function pickAutoWorker({ preferFeishu = false } = {}) {
    const onlineList = [...workers.values()].filter(isWorkerOnline)
    if (onlineList.length === 0) return null
    if (preferFeishu) {
      const feishuCapable = onlineList.find((w) => w.hasFeishuSync)
      if (feishuCapable) return feishuCapable
    }
    return onlineList[0]
  }

  function dispatchJobToWorker(workerId, type, payload, timeoutMs = 28000) {
    let target = workerId && workerId !== 'auto' ? workers.get(workerId) : null
    if (!target && (!workerId || workerId === 'auto')) {
      target = pickAutoWorker({ preferFeishu: type === 'bindFeishuUrl' })
    }
    if (!target || !isWorkerOnline(target)) {
      const knownLabel = readState().knownWorkers?.[workerId]?.label || target?.label || workerId
      return Promise.reject(
        new Error(
          `目标算力机器「${knownLabel}」当前离线，请确认该机器已开机或切换至其他在线机器`
        )
      )
    }

    const jobId = uid('job')
    const job = { jobId, type, payload }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingJobs.delete(jobId)
        // An unclaimed job must never run after the caller has seen a timeout.
        const index = target.queue.findIndex((queued) => queued.jobId === jobId)
        if (index >= 0) target.queue.splice(index, 1)
        else {
          reject(new Error(`「${target.label}」已领取任务，结果尚未确认。请先检查会话，避免重复派发。`))
          return
        }
        reject(new Error(`算力机器「${target.label}」响应超时 (${Math.round(timeoutMs / 1000)}s)`))
      }, timeoutMs)

      pendingJobs.set(jobId, { resolve, reject, timer, label:target.label, type })

      if (target.pollRes) {
        const res = target.pollRes
        target.pollRes = null
        try {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: true, jobs: [job] }))
          return
        } catch {
          // fall back to queue
        }
      }
      target.queue.push(job)
    })
  }

  function collectLiveSessionMap() {
    const liveSessionMap = new Map()
    for (const [wid, live] of workers.entries()) {
      if (!isWorkerOnline(live)) continue
      for (const a of live.agents || []) {
        if (a?.orcaSessionId) {
          liveSessionMap.set(a.orcaSessionId, { ...a, _workerId: wid })
        }
      }
    }
    return liveSessionMap
  }

  function resolveSessionOwnerHost(node, liveSessionMap) {
    if (node.orcaSessionId && liveSessionMap.has(node.orcaSessionId)) {
      return liveSessionMap.get(node.orcaSessionId)._workerId
    }
    if (node.launchedHost && node.launchedHost !== 'auto' && node.launchedHost !== 'local') {
      return node.launchedHost
    }
    return node.host || 'auto'
  }

  // Only launches need a matching model and project. Existing sessions stay on their owner.
  function launchOptions(page,node,owner,target) {
    if (!isWorkerOnline(target)) return {}
    const source = node.orcaSessionId ? owner : node.workDirHost || page.projectHost
    const crossHost = source && !['auto','local',target.id].includes(source)
    const needsProject = !!(crossHost && (node.workDir || page.workDir))
    const models = target.models || []
    const modelMissing = !!(node.model && models.length && !models.some(m=>m.value === node.agent+'::'+node.model))
    return {needsProject,modelMissing}
  }

  const plans=workflows({onPlanSync:planTree(saveState,runningNodeLocks),dataDir,write:writeJsonAtomic,dispatch:dispatchJobToWorker,
    worker:id=>isWorkerOnline(workers.get(id)) ? workers.get(id) : null,
    pages:()=>readState().pages,changed:()=>queueMicrotask(broadcastChanged)})
  function buildSnapshot() {
    const raw = readState()
    const hosts = []
    const allProjects = []
    const seenProj = new Set()
    const modelMap = new Map([
      ['antigravity::gemini-4-neon', { value: 'antigravity::gemini-4-neon', agent: 'antigravity', model: 'gemini-4-neon', label: 'Gemini 4 Neon' }],
      ['antigravity::gemini-4-carbon', { value: 'antigravity::gemini-4-carbon', agent: 'antigravity', model: 'gemini-4-carbon', label: 'Gemini 4 Carbon' }],
      ['antigravity::gemini-4-hydrogen', { value: 'antigravity::gemini-4-hydrogen', agent: 'antigravity', model: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' }],
      ['antigravity::claude-opus-5-5', { value: 'antigravity::claude-opus-5-5', agent: 'antigravity', model: 'claude-opus-5-5', label: 'Claude Opus 5.5' }],
      ['antigravity::claude-sonnet-5-5', { value: 'antigravity::claude-sonnet-5-5', agent: 'antigravity', model: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' }],
      ['codex::gpt-6.2-sol', { value: 'codex::gpt-6.2-sol', agent: 'codex', model: 'gpt-6.2-sol', label: 'Codex · GPT-6.2-Sol' }],
      ['codex::gpt-6-sol', { value: 'codex::gpt-6-sol', agent: 'codex', model: 'gpt-6-sol', label: 'Codex · GPT-6-Sol' }],
      ['codex::gpt-6-luna', { value: 'codex::gpt-6-luna', agent: 'codex', model: 'gpt-6-luna', label: 'Codex · GPT-6-Luna' }]
    ])

    const liveSessionMap = new Map()
    const sessionsByWorker = new Map()
    const knownMeta = raw.knownWorkers || {}
    const allWorkerIds = new Set([...Object.keys(knownMeta), ...workers.keys()])

    for (const wid of allWorkerIds) {
      const live = workers.get(wid)
      const online = isWorkerOnline(live)
      const label = live?.label || knownMeta[wid]?.label || wid
      hosts.push({
        id: wid,
        label,
        online,
        managedInputs: online && Boolean(live?.managedInputs),
        canRename: online && Boolean(live?.canRename),
        modelKeys: (live?.models || []).map(m=>m?.value).filter(Boolean),
        kind: 'worker'
      })

      if (live || knownMeta[wid]?.projects) {
        for (const m of live?.models || []) {
          if (m?.value) modelMap.set(m.value, m)
        }
        for (const p of live?.projects?.length ? live.projects : knownMeta[wid]?.projects || []) {
          const pk = `${wid}::${p.workDir}`
          if (p?.workDir && !seenProj.has(pk)) {
            seenProj.add(pk)
            allProjects.push({
              ...p,
              displayWorkDir: p.displayWorkDir || compactRemoteHome(p.workDir),
              hostId: wid,
              hostLabel: label,
              hostOnline: online
            })
          }
        }
      }
      // 仅在线机器的实时会话才计入活跃运行态，杜绝笔记本合盖后残留僵尸 working 状态
      if (live && online) {
        const wSessions = []
        for (const a of live.agents || []) {
          if (a?.orcaSessionId) {
            const enriched = { ...a, _workerId: wid, _workerLabel: label }
            liveSessionMap.set(a.orcaSessionId, enriched)
            wSessions.push(enriched)
          }
        }
        sessionsByWorker.set(wid, wSessions)
      }
    }

    if (hosts.length === 0) {
      hosts.push({
        id: 'auto',
        label: '等待算力机器接入…',
        online: false,
        kind: 'placeholder'
      })
    }

    const firstOnlineHostId = hosts.find((h) => h.online)?.id || hosts[0]?.id || 'auto'

    const summaries=plans.list()
    const planStates=new Map(summaries.map(p=>[p.id,p.state]))
    let totalRunning = 0
    const pages = raw.pages.map((p) => {
      let pageRunning = 0
      const nodes = (p.nodes || []).map((n) => {
        const ownerHost = resolveSessionOwnerHost(n, liveSessionMap)
        const ownerHostEntry = hosts.find((h) => h.id === ownerHost)
        const live = n.orcaSessionId ? liveSessionMap.get(n.orcaSessionId) : null

        const state=planStates.get(n.planId)
        let liveState = state==='running'?'working':state==='done'?'done':'idle'
        if (n.orcaSessionId) {
          if (live?.state) {
            liveState = live.state
          } else if (ownerHostEntry && !ownerHostEntry.online) {
            liveState = 'offline'
          } else {
            liveState = 'done'
          }
        }

        if (liveState === 'working' || liveState === 'blocked' || liveState === 'waiting') {
          pageRunning++
          totalRunning++
        }

        // 已绑定会话的节点保留其真实指定机器，未绑定且为 auto 的新节点才默认指向首台在线机器
        let effectiveHost = n.host
        if (!effectiveHost || effectiveHost === 'auto' || effectiveHost === 'local') {
          effectiveHost =
            n.orcaSessionId && ownerHost && ownerHost !== 'auto' && ownerHost !== 'local'
              ? ownerHost
              : firstOnlineHostId
        }

        return {
          planId:'',...n,
          launchOptions: launchOptions(p,n,ownerHost,workers.get(effectiveHost)),
          host: effectiveHost,
          sessionHost: n.orcaSessionId ? ownerHost : effectiveHost,
          liveState,
          lastAssistantMessage: live?.lastAssistantMessage || n.lastAssistantMessage || ''
        }
      })
      return {
        ...p,
        displayWorkDir: compactRemoteHome(p.workDir || ''),
        runningCount: pageRunning,
        nodes
      }
    })

    const boundIds = new Set()
    for (const p of pages) {
      for (const n of p.nodes) if (n.orcaSessionId) boundIds.add(n.orcaSessionId)
    }

    // Filter by workspace on the client before limiting any visible list.
    const orcaSessions = [...sessionsByWorker.values()].flat()
      .filter(a => a.orcaSessionId)
      .sort((a,b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .map(a => ({
        messageVersion: a.lastAssistantMessage ? crypto.createHash('sha256').update(a.lastAssistantMessage).digest('hex').slice(0,16) : '',
        kind: a.kind,
        worktreeId: a.worktreeId || '',
        workDir: String(a.worktreeId || '').split('::')[1] || a.folderPath || '',
        workspace: a.workspace || '',
        updatedAt: a.updatedAt || 0,
        orcaSessionId: a.orcaSessionId,
        title: a.title || a.workspace || '未命名会话',
        agent: a.agent || 'antigravity',
        model: a.model || '',
        state: a.state || 'done',
        repo: a.repo || '',
        host: a._workerId,
        hostLabel: a._workerLabel
      }))

    return {
      hubMode: 'standalone',
      plans:summaries,
      desk: raw.desk || {},
      tabLabels: raw.tabLabels || {},
      activePageId: raw.activePageId || pages[0]?.id || '',
      selectedNodeId: raw.selectedNodeId || '',
      totalRunning,
      feishuRootFolder: raw.feishuRootFolder,
      catalog: {
        hosts,
        models: [...modelMap.values()],
        projects: allProjects
      },
      shelf: rebuildMergedShelf(raw),
      orcaSessions,
      unboundLiveSessions: orcaSessions.filter(a => !boundIds.has(a.orcaSessionId)).slice(0,25),
      pages
    }
  }

  function broadcastChanged() {
    if (browserSseClients.size === 0) return
    const snap = buildSnapshot()
    const frame = `event: mindflow.changed\ndata: ${JSON.stringify(snap)}\n\n`
    for (const res of browserSseClients) {
      try {
        res.write(frame)
      } catch {
        browserSseClients.delete(res)
      }
    }
  }

  function mutateGraph(op, payload = {}) {
    const SUPPORTED_OPS = new Set([
      'setDeskFlag',
      'setTabLabel',
      'selectPage',
      'selectNode',
      'layout',
      'addPage',
      'removePage',
      'addNode',
      'importSession',
      'updateNode',
      'deleteNode',
      'attachInput',
      'detachInput'
    ])
    if (!SUPPORTED_OPS.has(op)) {
      throw new Error(`不支持的画布操作: ${op}`)
    }

    saveState((st) => {
      if (op === 'setDeskFlag') return setDeskFlag(st,payload)
      if (op === 'setTabLabel') return setTabLabel(st, payload)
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
        if (payload.reuseProject && payload.workDir) {
          const existing = st.pages.find(p => p.workDir === payload.workDir &&
            (p.projectHost || p.nodes?.[0]?.host || 'local') === (payload.host || 'local'))
          if (existing) {
            st.activePageId = existing.id
            st.selectedNodeId = existing.selectedNodeId || existing.nodes[0]?.id || ''
            return st
          }
        }
        const id = uid('page')
        const rootId = uid('node')
        const title = shortTitle(payload.title || '新工作区')
        const defaultHost =
          payload.host && payload.host !== 'local'
            ? payload.host
            : pickAutoWorker()?.id || 'auto'
        st.pages.push({
          id,
          title,
          workDir: payload.workDir || '',
          projectHost: defaultHost,
          selectedNodeId: rootId,
          nodes: [
            {
              id: rootId,
              parentId: null,
              title: `${title} 主控事项`,
              agent: 'antigravity',
              model: 'gemini-4-neon',
              host: defaultHost,
              prompt: '',
              inputs: [],
              outputs: [],
              orcaSessionId: '',
              launchedAgent: '',
              launchedModel: '',
              launchedHost: '',
              lastAssistantMessage: '',
              createdAt: Date.now()
            }
          ]
        })
        st.activePageId = id
        st.selectedNodeId = rootId
        return st
      }

      if (op === 'removePage') {
        if (st.pages.length <= 1) return st
        plans.cancelNodes(st.pages.find(p=>p.id===payload.pageId)?.nodes || [])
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

      if (op === 'layout') {
        applyLayout(page, payload)
        return st
      }

      if (op === 'selectNode') {
        const hit = page.nodes.find((n) => n.id === payload.nodeId)
        if (!hit) throw new Error('未找到目标节点')
        page.selectedNodeId = hit.id
        if (st.activePageId === page.id) {
          st.selectedNodeId = hit.id
        }
        return st
      }

      if (op === 'addNode') {
        let parent = null
        if (payload.parentId) {
          parent = page.nodes.find((n) => n.id === payload.parentId)
          if (!parent) throw new Error(`未找到父节点: ${payload.parentId}`)
        }
        const newId = uid('node')
        const inherited = (parent?.outputs || []).map((o) => ({
          id: uid('in'),
          kind: 'output',
          title: o.title,
          filePath: o.filePath || '',
          content: o.summary || ''
        }))
        page.nodes.push({
          id: newId,
          parentId: parent ? parent.id : null,
          workDir: parent?.workDir || '',
          workDirHost: parent?.workDirHost || parent?.launchedHost || page.projectHost,
          title: payload.title || (parent ? '子分支任务' : '新主事项'),
          agent: payload.agent || parent?.agent || 'antigravity',
          model: payload.model || parent?.model || 'gemini-4-neon',
          host: payload.host || parent?.host || pickAutoWorker()?.id || 'auto',
          prompt: payload.prompt || '',
          inputs: inherited,
          outputs: [],
          orcaSessionId: '',
          launchedAgent: '',
          launchedModel: '',
          launchedHost: '',
          lastAssistantMessage: '',
          createdAt: Date.now()
        })
        page.selectedNodeId = newId
        if (st.activePageId === page.id) st.selectedNodeId = newId
        return st
      }

      if (op === 'importSession') {
        if (!payload.orcaSessionId) throw Error('请选择有效的 Orca 会话')
        const existing = page.nodes.find(n => n.orcaSessionId === payload.orcaSessionId)
        if (existing) {
          if (payload.editLabel) throw Error('会话已关联，请在任务列表中编辑')
          page.selectedNodeId = existing.id
          if (st.activePageId === page.id) st.selectedNodeId = existing.id
          return st
        }
        const newId = uid('node')
        const agent = payload.agent || 'antigravity'
        const model =
          payload.model || ''
        const liveMap = collectLiveSessionMap()
        const liveHit = payload.orcaSessionId ? liveMap.get(payload.orcaSessionId) : null
        const resolvedHost =
          (payload.host && payload.host !== 'auto' && payload.host !== 'local'
            ? payload.host
            : '') ||
          liveHit?._workerId ||
          pickAutoWorker()?.id ||
          'auto'

        page.nodes.push({
          id: newId,
          parentId: payload.parentId || null,
          workDir: String(liveHit?.worktreeId || '').split('::')[1] || liveHit?.folderPath || '',
          note: typeof payload.note === 'string' ? payload.note.trim().slice(0,500) : '',
          title: payload.editLabel && payload.title?.trim() || shortTitle(payload.title || '导入会话'),
          agent,
          model,
          host: resolvedHost,
          prompt: '',
          inputs: [],
          outputs: [],
          orcaSessionId: payload.orcaSessionId || '',
          launchedAgent: agent,
          launchedModel: model,
          launchedHost: resolvedHost,
          lastAssistantMessage: liveHit?.lastAssistantMessage || '',
          createdAt: Date.now()
        })
        page.selectedNodeId = newId
        if (st.activePageId === page.id) st.selectedNodeId = newId
        return st
      }

      if (op === 'updateNode') {
        const node = page.nodes.find((n) => n.id === payload.nodeId)
        if (!node) throw new Error('未找到目标节点')
        if (typeof payload.note === 'string') node.note = payload.note.trim().slice(0,500)
        if (typeof payload.title==='string' && payload.title!==node.title) {
          if (!node.orcaSessionId) node.titleEdited=true
          if (node.planId) node.usePlanTitle=false
        }
        for (const k of ['title', 'agent', 'model', 'host', 'prompt']) {
          if (typeof payload[k] === 'string') node[k] = payload[k]
        }
        return st
      }

      if (op === 'deleteNode') {
        const rm = new Set([payload.nodeId])
        let loop = true
        while (loop) {
          loop = false
          for (const n of page.nodes) {
            if (n.parentId && rm.has(n.parentId) && !rm.has(n.id)) {
              rm.add(n.id)
              loop = true
            }
          }
        }
        plans.cancelNodes(page.nodes.filter(n=>rm.has(n.id)))
        page.nodes = page.nodes.filter((n) => !rm.has(n.id))
        if (page.nodes.length === 0) {
          page.nodes.push({
            id: uid('node'),
            parentId: null,
            title: `${page.title || '工作区'} 主控事项`,
            agent: 'antigravity',
            model: 'gemini-4-neon',
            host: page.projectHost || pickAutoWorker()?.id || 'auto',
            prompt: '',
            inputs: [],
            outputs: [],
            orcaSessionId: '',
            launchedAgent: '',
            launchedModel: '',
            launchedHost: '',
            lastAssistantMessage: '',
            createdAt: Date.now()
          })
        }
        if (rm.has(page.selectedNodeId) || !page.selectedNodeId) page.selectedNodeId = page.nodes[0]?.id || ''
        if (rm.has(st.selectedNodeId) && st.activePageId === page.id) {
          st.selectedNodeId = page.selectedNodeId
        }
        return st
      }

      function queueSelection(node,previous) {
        if (!node.orcaSessionId) return
        const host = resolveSessionOwnerHost(node,collectLiveSessionMap())
        const updates = st.contextUpdates ??= {}
        const key = JSON.stringify([host,node.orcaSessionId])
        updates[key] = {host,revision:uid('ctx'),sid:node.orcaSessionId,title:node.title,
          workDir:node.workDir || page.workDir,inputs:node.inputs,
          previousInputs:updates[key]?.previousInputs ?? previous}
      }
      if (op === 'attachInput') {
        const node = page.nodes.find((n) => n.id === payload.nodeId)
        const item = payload.item
        if (!node) throw new Error('未找到挂载目标节点')
        if (!item) throw new Error('缺少挂载内容')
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
          queueSelection(node,previous)
        }
        return st
      }

      if (op === 'detachInput') {
        const node = page.nodes.find((n) => n.id === payload.nodeId)
        if (!node) throw new Error('未找到目标节点')
        const previous = node.inputs || []
        node.inputs = previous.filter(x=>x.id !== payload.inputId)
        if (previous.length !== node.inputs.length) queueSelection(node,previous)
        return st
      }
      return st
    })

    broadcastChanged()
    return buildSnapshot()
  }

  function checkAuthorized(req, urlObj) {
    if (!authToken) return true
    const header = String(req.headers.authorization || '')
    if (header === `Bearer ${authToken}`) return true
    if (urlObj.searchParams.get('token') === authToken) return true
    const cookies = parseCookies(req.headers.cookie)
    if (cookies.mf_token === authToken) return true
    return false
  }

  async function readJsonBody(req) {
    const chunks = []
    let total = 0
    for await (const c of req) {
      total += c.length
      if (total > MAX_BODY_BYTES) {
        const err = new Error('Request body exceeds 8MB limit')
        err.statusCode = 413
        throw err
      }
      chunks.push(c)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    const urlObj = new URL(req.url || '/', 'http://127.0.0.1')
    const isAuthed = checkAuthorized(req, urlObj)

    if (urlObj.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      if (isAuthed) {
        res.end(
          JSON.stringify({
            ok: true,
            service: 'mindflow-hub',
            hostname: os.hostname(),
            onlineWorkers: [...workers.values()].filter(isWorkerOnline).map((w) => ({
              id: w.id,
              label: w.label
            }))
          })
        )
      } else {
        res.end(JSON.stringify({ ok: true, service: 'mindflow-hub' }))
      }
      return
    }

    if (req.method === 'POST' && urlObj.pathname === '/api/auth') {
      try {
        const body = await readJsonBody(req)
        const candidate = String(body.token || '').trim()
        if (!authToken || candidate === authToken) {
          if (authToken) {
            res.setHeader(
              'Set-Cookie',
              `mf_token=${encodeURIComponent(authToken)}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax`
            )
          }
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: true }))
        } else {
          res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: '访问密钥 (MINDFLOW_TOKEN) 不正确，请检查后重试' }))
        }
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: String(err.message || err) }))
      }
      return
    }

    if (!isAuthed) {
      if (req.method === 'GET' && (urlObj.pathname === '/' || urlObj.pathname === '/index.html')) {
        const hadWrongQueryToken = Boolean(urlObj.searchParams.get('token'))
        res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(`<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MindFlow Hub 访问验证</title></head><body style="background:#090a0e;color:#f3f5f9;font-family:-apple-system,BlinkMacSystemFont,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><form id="f" style="background:#14161e;padding:24px;border-radius:16px;border:1px solid rgba(255,255,255,0.1);display:flex;flex-direction:column;gap:12px;width:320px;box-shadow:0 20px 48px rgba(0,0,0,0.6)"><strong style="font-size:15px">MindFlow Hub 访问验证</strong><div id="err" style="font-size:12px;color:#f87171;display:${hadWrongQueryToken ? 'block' : 'none'}">${hadWrongQueryToken ? 'URL 中的访问密钥不正确，请重新输入' : ''}</div><input id="t" name="t" type="password" placeholder="输入 MINDFLOW_TOKEN" autofocus style="padding:10px 12px;border-radius:9px;border:1px solid rgba(255,255,255,0.14);background:#090a0e;color:#fff;outline:none"/><button id="b" type="submit" style="padding:10px;border-radius:9px;border:none;background:#3b82f6;color:#fff;font-weight:600;cursor:pointer">进入总控画布</button></form><script>document.getElementById('f').onsubmit=async(e)=>{e.preventDefault();const err=document.getElementById('err');const btn=document.getElementById('b');btn.disabled=true;err.style.display='none';try{const r=await fetch('/api/auth',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:document.getElementById('t').value})});const d=await r.json();if(!r.ok||!d.ok){err.textContent=d.error||'访问密钥错误';err.style.display='block';btn.disabled=false;return;}location.replace('/');}catch(ex){err.textContent='网络请求失败';err.style.display='block';btn.disabled=false;}};</script></body></html>`)
        return
      }
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized: invalid MINDFLOW_TOKEN' }))
      return
    }

    if (req.method === 'GET' && (urlObj.pathname === '/' || urlObj.pathname === '/index.html')) {
      if (urlObj.searchParams.get('token') && authToken) {
        res.setHeader(
          'Set-Cookie',
          `mf_token=${encodeURIComponent(authToken)}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax`
        )
      }
      const html = fs.readFileSync(htmlPath, 'utf8')
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(html)
      return
    }

    if (req.method === 'GET' && urlObj.pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive'
      })
      res.write(': connected\n\n')
      browserSseClients.add(res)
      req.on('close', () => browserSseClients.delete(res))
      return
    }

    // ================= 算力机器反向报到 / 心跳 / 领任务接口 =================
    if (req.method === 'POST' && urlObj.pathname === '/api/worker/heartbeat') {
      try {
        const body = await readJsonBody(req)
        const wid = String(body.workerId || '').trim()
        if (!wid) throw new Error('Missing workerId')
        const prev = workers.get(wid)
        const wasOnline = isWorkerOnline(prev)
        const prevStatesSig = JSON.stringify(
          (prev?.agents || []).map((a) => `${a.orcaSessionId}:${a.state}:${(a.lastAssistantMessage || '').slice(0, 40)}`)
        )
        const entry = prev || { id: wid, queue: [], pollRes: null }
        entry.label = body.label || wid
        entry.lastSeenAt = Date.now()
        entry.pasteImages = body.capabilities?.pasteImages === true
        entry.managedInputs = body.capabilities?.managedInputs === true
        entry.canRename = body.capabilities?.rename === true
        entry.hasFeishuSync = Boolean(body.capabilities?.feishuSync)
        entry.agents = Array.isArray(body.agents) ? body.agents : entry.agents || []
        entry.models = Array.isArray(body.models) ? body.models : entry.models || []
        entry.projects = Array.isArray(body.projects) ? body.projects : entry.projects || []
        workers.set(wid, entry)
        const nextStatesSig = JSON.stringify(
          (entry.agents || []).map((a) => `${a.orcaSessionId}:${a.state}:${(a.lastAssistantMessage || '').slice(0, 40)}`)
        )

        const agentMsgBySid = new Map()
        for (const a of entry.agents) {
          if (a?.orcaSessionId && a?.lastAssistantMessage) {
            agentMsgBySid.set(a.orcaSessionId, a.lastAssistantMessage)
          }
        }

        const selections = []
        let shelfChanged = false
        saveState((st) => {
          if (entry.managedInputs) {
            const ack = new Set(Array.isArray(body.selectionAck) ? body.selectionAck : [])
            for (const [key,change] of Object.entries(st.contextUpdates || {})) {
              if (change.host !== wid) continue
              if (ack.has(change.revision)) delete st.contextUpdates[key]
              else selections.push(change)
            }
          }
          st.knownWorkers = st.knownWorkers || {}
          const previous = st.knownWorkers[wid]
          const projects = entry.projects.length ? entry.projects : previous?.projects || []
          st.knownWorkers[wid] = { label: entry.label, lastSeenAt: entry.lastSeenAt, projects }

          if (Array.isArray(body.shelf) && (body.shelfAuthoritative || body.shelf.length > 0)) {
            st.shelfByWorker = st.shelfByWorker || {}
            const prevShelfSig = JSON.stringify((st.shelfByWorker[wid] || []).map((x) => `${x.key}:${x.title}`))
            const nextShelfSig = JSON.stringify(body.shelf.map((x) => `${x.key}:${x.title}`))
            if (prevShelfSig !== nextShelfSig) shelfChanged = true
            st.shelfByWorker[wid] = body.shelf
            if (st.legacyShelf?.length) {
              const claimed = new Set(body.shelf.map(item => item.key).filter(Boolean))
              st.legacyShelf = st.legacyShelf.filter(item => !claimed.has(item.key))
            }
          }

          for (const p of st.pages) {
            for (const n of p.nodes) {
              if (n.orcaSessionId) {
                if (
                  body.outputsBySession &&
                  Array.isArray(body.outputsBySession[n.orcaSessionId])
                ) {
                  n.outputs = body.outputsBySession[n.orcaSessionId]
                }
                // 持续同步最新回复摘要，确保切模型接力时始终能带上上一轮真实结论
                if (agentMsgBySid.has(n.orcaSessionId)) {
                  n.lastAssistantMessage = agentMsgBySid.get(n.orcaSessionId)
                }
              }
            }
          }

          if (
            st.pages.length === 1 &&
            st.pages[0].id === 'page_default' &&
            !st.pages[0].workDir && !st.pages[0].nodes.some(n=>n.planId)
          ) {
            if (Array.isArray(body.seedPages) && body.seedPages.length > 0) {
              st.pages = body.seedPages.map((p) => ({
                ...p,
                selectedNodeId: p.selectedNodeId || p.nodes?.[0]?.id || '',
                nodes: (p.nodes || []).map((n) => {
                  const mappedHost = !n.host || n.host === 'local' ? wid : n.host
                  const mappedLaunchedHost =
                    n.orcaSessionId && (!n.launchedHost || n.launchedHost === 'local' || n.launchedHost === 'auto')
                      ? mappedHost
                      : n.launchedHost
                  return {
                    ...n,
                    host: mappedHost,
                    launchedHost: mappedLaunchedHost
                  }
                })
              }))
              st.activePageId = st.pages[0]?.id || 'page_default'
              st.selectedNodeId = st.pages[0]?.nodes?.[0]?.id || ''
            } else if (entry.projects.length > 0) {
              const firstProj = entry.projects[0]
              st.pages[0].title = firstProj.title
              st.pages[0].workDir = firstProj.workDir
              st.pages[0].nodes[0].host = wid
            }
          }
          return st
        })

        if (!wasOnline || prevStatesSig !== nextStatesSig || shelfChanged) broadcastChanged()

        const immediateJobs = entry.queue.splice(0, entry.queue.length)
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: true, selections, jobs: immediateJobs }))
      } catch (err) {
        const status = err && typeof err.statusCode === 'number' ? err.statusCode : 400
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: String(err.message || err) }))
      }
      return
    }

    if (req.method === 'GET' && urlObj.pathname === '/api/worker/poll') {
      const wid = String(urlObj.searchParams.get('workerId') || '').trim()
      const entry = workers.get(wid)
      if (!entry) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: true, jobs: [] }))
        return
      }
      entry.lastSeenAt = Date.now()
      if (entry.queue.length > 0) {
        const jobs = entry.queue.splice(0, entry.queue.length)
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: true, jobs }))
        return
      }
      if (entry.pollRes) {
        try {
          entry.pollRes.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
          entry.pollRes.end(JSON.stringify({ ok: true, jobs: [] }))
        } catch {}
      }
      entry.pollRes = res
      const holdTimer = setTimeout(() => {
        if (entry.pollRes === res) {
          entry.pollRes = null
          try {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ ok: true, jobs: [] }))
          } catch {}
        }
      }, 22000)
      req.on('close', () => {
        clearTimeout(holdTimer)
        if (entry.pollRes === res) entry.pollRes = null
      })
      return
    }

    if (req.method === 'POST' && urlObj.pathname === '/api/worker/result') {
      try {
        const body = await readJsonBody(req)
        const pending = pendingJobs.get(body.jobId)
        if (pending) {
          clearTimeout(pending.timer)
          pendingJobs.delete(body.jobId)
          if (body.ok === false) {
            const err = String(body.error || '算力节点执行失败')
            // Older workers return Node's execFile error, including the complete prompt.
            const unsafe = /command failed|--prompt|orca agent|orca_session_id:|【当前节点任务/i.test(err)
            const message = unsafe ? 'Orca 命令失败，请核对目标设备的模型和项目目录，检查会话后再重试' : err.slice(0,220)
            pending.reject(new Error('「'+pending.label+'」'+message))
          }
          else pending.resolve(body.result)
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: true }))
      } catch (err) {
        const status = err && typeof err.statusCode === 'number' ? err.statusCode : 400
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: String(err.message || err) }))
      }
      return
    }

    // ================= 网页 / 手机 / Orca 内嵌统一动作接口 =================
    if (req.method === 'POST' && urlObj.pathname === '/api/request') {
      try {
        const body = await readJsonBody(req)
        const name = body.name
        const input = body.input || {}
        let output = null

        if (name === 'mindflow.getSnapshot') {
          output = buildSnapshot()
        } else if (name === 'mindflow.plan') {
          output = await plans.action(input)
        } else if (name === 'mindflow.mutate') {
          const payload = input.payload || input
          if (payload.syncOrca === true) {
            const target = renameTarget(buildSnapshot(), input.op, payload)
            const {host, kind, id, label} = target
            const result = await dispatchJobToWorker(host, 'renameOrca', {kind,id,label}, 12000)
            if (!result?.renamed) throw Error('Orca 未确认改名，请刷新后检查')
            const worker = workers.get(host)
            if (kind === 'project') {
              const project = worker?.projects.find(p => p.id === id)
              if (project) Object.assign(project,{title:label,fullName:label})
              payload.label = '' // Drop the local alias so future Orca changes stay visible.
            } else {
              const chat = worker?.agents.find(a => a.orcaSessionId === id)
              if (chat) chat.title = label
            }
          }
          output = mutateGraph(input.op, payload)
        } else if (name === 'mindflow.runNode') {
          const st = readState()
          const page = st.pages.find((p) => p.id === input.pageId)
          const node = page?.nodes?.find((n) => n.id === input.nodeId)
          if (!page || !node) throw new Error('未找到目标节点')
          if (node.planId) throw Error('请在派活步骤中操作')
          const attached = validateIncomingImages(input.images).length > 0
          const instruction = String(input.promptOverride || (attached ? '' : node.prompt) || '').trim()
          if (!instruction && !attached) throw new Error('请填写任务指令')

          const lockKey = `${page.id}::${node.id}`
          if (runningNodeLocks.has(lockKey)) {
            throw new Error('该节点正在派发执行中，请勿重复点击')
          }
          runningNodeLocks.add(lockKey)

          try {
            const liveMap = collectLiveSessionMap()
            const latestLiveMsg =
              (node.orcaSessionId && liveMap.get(node.orcaSessionId)?.lastAssistantMessage) ||
              node.lastAssistantMessage ||
              ''

            const owner = resolveSessionOwnerHost(node, liveMap)
            const automatic = !node.host || ['local', 'auto'].includes(node.host)
            const targetHost = automatic
              ? (node.orcaSessionId && owner !== 'local' ? owner : 'auto')
              : node.host
            const modelChanged =
              Boolean(node.orcaSessionId) &&
              ((node.launchedAgent && node.launchedAgent !== node.agent) ||
                (owner && owner !== 'auto' && owner !== 'local' &&
                  targetHost !== 'auto' && owner !== targetHost) ||
                (node.launchedModel !== undefined && node.model && node.launchedModel !== node.model))

            const target = targetHost === 'auto' ? pickAutoWorker() : workers.get(targetHost)
            if (attached && isWorkerOnline(target) && target.pasteImages !== true) {
              throw Error('「'+target.label+'」尚未升级图片接收能力，请先更新该设备 worker 或切换其他设备')
            }
            let workDir = node.workDir || page.workDir
            const launching = !node.orcaSessionId || modelChanged || input.forceNewLaunch
            const {needsProject,modelMissing} = launchOptions(page,node,owner,target)
            if (launching && modelMissing) {
              throw Error('「'+target.label+'」未列出模型 '+node.model+'，请重新选择模型')
            }
            if (launching && needsProject) {
              const match = target.projects?.find(p=>p.workDir && p.workDir===input.targetWorkDir)
              if (!match) throw Error('请先选择「'+target.label+'」上的 Orca 项目，跨设备不会同步本地文件')
              workDir = match.workDir
            }
            const execRes = await dispatchJobToWorker(target?.id || targetHost, 'runNode', {
              workDir,
              pageTitle: page.title,
              images:input.images,
              node: {
                ...node,
                inputs:target?.managedInputs ? node.inputs : compactInputs(node.inputs),
                previousInputs:st.contextUpdates?.[JSON.stringify([target?.id,node.orcaSessionId])]?.previousInputs,
                prompt: instruction,
                lastAssistantMessage: latestLiveMsg
              },
              modelChanged,
              forceNewLaunch: Boolean(input.forceNewLaunch)
            })

            saveState((s) => {
              const p = s.pages.find((x) => x.id === input.pageId)
              const n = p?.nodes?.find((x) => x.id === input.nodeId)
              if (n) {
                n.prompt = instruction || '［附图］'
                if (latestLiveMsg) n.lastAssistantMessage = latestLiveMsg
                if (execRes?.orcaSessionId) n.orcaSessionId = execRes.orcaSessionId
                if (execRes?.workerId) n.host = execRes.workerId
                if (launching && needsProject) {
                  n.workDir = execRes?.execWorkDir || workDir
                  n.workDirHost = target.id
                }
                n.launchedAgent = node.agent
                n.launchedModel = node.model
                n.launchedHost = n.host
              }
              if (p) p.selectedNodeId = node.id
              // 仅当当前激活标签仍是发起运行的页面时才更新全局 selectedNodeId，避免等待期间切页被拉回
              if (s.activePageId === input.pageId) {
                s.selectedNodeId = node.id
              }
              return s
            })
            broadcastChanged()
            output = buildSnapshot()
          } finally {
            runningNodeLocks.delete(lockKey)
          }
        } else if (name === 'mindflow.readImage') {
          const page=readState().pages.find(p=>p.id===input.pageId)
          const node=page?.nodes.find(n=>n.id===input.nodeId)
          if (!node) throw Error('找不到任务')
          let sid=node.orcaSessionId, host=resolveSessionOwnerHost(node,collectLiveSessionMap())
          if (node.planId) {
            const plan=await plans.action({op:'get',id:node.planId})
            const step=plan.steps.find(s=>s.sid && s.sid===input.expectedSessionId)
            sid=step?.sid
            host=step?.host
          }
          if (!sid || (input.expectedSessionId && input.expectedSessionId!==sid)) throw Error('会话已切换')
          output=await dispatchJobToWorker(host,'readImage',{orcaSessionId:sid,path:input.path || input.filePath})
        } else if (name === 'mindflow.readChat') {
          const st = readState()
          const page = st.pages.find((p) => p.id === input.pageId)
          const node = page?.nodes?.find((n) => n.id === input.nodeId)
          if (!node || !node.orcaSessionId) {
            output = { orcaSessionId: '', state: 'idle', entries: [] }
          } else {
            if (input.expectedSessionId && input.expectedSessionId!==node.orcaSessionId) throw Error('会话已切换，请刷新')
            const liveMap = collectLiveSessionMap()
            const sessionHost = resolveSessionOwnerHost(node, liveMap)
            const hostWorker = sessionHost !== 'auto' ? workers.get(sessionHost) : pickAutoWorker()
            if (!hostWorker || !isWorkerOnline(hostWorker)) {
              const offlineLabel =
                st.knownWorkers?.[sessionHost]?.label || hostWorker?.label || sessionHost
              output = {
                orcaSessionId: node.orcaSessionId,
                state: 'offline',
                offlineHostLabel: offlineLabel,
                entries: []
              }
            } else {
              output = await dispatchJobToWorker(
                hostWorker.id,
                'readChat',
                { orcaSessionId: node.orcaSessionId, cursor:input.cursor },
                12000
              )
            }
          }
        } else if (name === 'mindflow.focusNative') {
          const st = readState()
          const page = st.pages.find((p) => p.id === input.pageId)
          const node = page?.nodes?.find((n) => n.id === input.nodeId)
          if (!page || !node) throw new Error('未找到目标节点')
          const liveMap = collectLiveSessionMap()
          const sessionHost = node.orcaSessionId
            ? resolveSessionOwnerHost(node, liveMap)
            : node.host || 'auto'
          const hostWorker = sessionHost !== 'auto' ? workers.get(sessionHost) : pickAutoWorker()
          if (!hostWorker || !isWorkerOnline(hostWorker)) {
            const offlineLabel =
              st.knownWorkers?.[sessionHost]?.label || hostWorker?.label || sessionHost
            throw new Error(`该会话所在的算力机「${offlineLabel}」当前离线`)
          }
          const focusRes = await dispatchJobToWorker(hostWorker.id, 'focusNative', {
            workDir: node.workDir || page.workDir,
            orcaSessionId: node.orcaSessionId
          })
          output = {
            ok: true,
            workerId: hostWorker.id,
            workerLabel: hostWorker.label,
            orcaSessionId: node.orcaSessionId || '',
            activatedWorkDir: focusRes?.activatedWorkDir || ''
          }
        } else if (name === 'feishu.addUrl') {
          const fetched = await dispatchJobToWorker('auto', 'bindFeishuUrl', {
            url: input.url
          })
          if (fetched?.shelfItem) {
            saveState((s) => {
              s.manualShelf = [
                fetched.shelfItem,
                ...(s.manualShelf || []).filter((x) => x.key !== fetched.shelfItem.key)
              ]
              return s
            })
            broadcastChanged()
          }
          output = buildSnapshot()
        } else if (name === 'mindflow.getHubConfig') {
          output = {
            mode: 'standalone',
            hubUrl: '',
            tokenConfigured: Boolean(authToken),
            hostname: os.hostname(),
            onlineWorkers: [...workers.values()].filter(isWorkerOnline).map((w) => ({
              id: w.id,
              label: w.label
            }))
          }
        } else {
          throw new Error(`Hub action not supported: ${name}`)
        }

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: true, output }))
      } catch (err) {
        const status = err && typeof err.statusCode === 'number' ? err.statusCode : 400
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(
          JSON.stringify({
            ok: false,
            error: err instanceof Error ? err.message : String(err)
          })
        )
      }
      return
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Not found')
  })

  const planTimer=setInterval(plans.tick,2000)
  planTimer.unref()
  server.once('close',()=>clearInterval(planTimer))
  return { server, buildSnapshot }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseCliArgs(process.argv.slice(2))
  const port = args.port || Number(process.env.MINDFLOW_PORT) || 18960
  const bind = args.bind || process.env.MINDFLOW_BIND || '0.0.0.0'
  const token = args.token || process.env.MINDFLOW_TOKEN || ''
  const dataDir = args.dataDir || process.env.MINDFLOW_DATA_DIR || path.join(__dirname, 'data')

  const { server } = createStandaloneHub({ dataDir, authToken: token })
  server.listen(port, bind, () => {
    console.log(`[MindFlow Hub] 24/7 Standalone Backend running on http://${bind}:${port}`)
    console.log(`[MindFlow Hub] Data directory: ${dataDir}`)
    console.log(`[MindFlow Hub] Token protection: ${token ? 'ENABLED' : 'DISABLED (open)'}`)
  })
}
