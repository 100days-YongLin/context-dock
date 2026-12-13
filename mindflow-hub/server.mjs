#!/usr/bin/env node
/**
 * MindFlow Standalone Hub Server (24/7 Ubuntu / Cloud / Home Server)
 * Zero external npm dependencies — runs on any standard Node.js >= 18 on Ubuntu/macOS.
 *
 * Architecture:
 * - Stores workspace mindmap pages, workflow nodes, and cached Feishu PromptRules cards in DATA_DIR.
 * - Accepts outbound HTTP heartbeat + long-poll job connections from compute workers
 *   (e.g. 24/7 Mac Mini running `orca serve`, MacBook Pro when lid is open, or other servers).
 * - Serves the dual-theme (Obsidian Dark + Apple Paper Light) desktop & mobile web canvas.
 */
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
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`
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

export function createStandaloneHub({
  dataDir = process.env.MINDFLOW_DATA_DIR || path.join(__dirname, 'data'),
  authToken = process.env.MINDFLOW_TOKEN || '',
  htmlPath = fs.existsSync(BUNDLED_HTML_PATH) ? BUNDLED_HTML_PATH : DEFAULT_HTML_PATH
} = {}) {
  fs.mkdirSync(dataDir, { recursive: true })
  const stateFile = path.join(dataDir, 'hub-state.json')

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
      pages: [
        {
          id: 'page_default',
          title: '主力工作区',
          workDir: '',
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
              createdAt: Date.now()
            }
          ]
        }
      ],
      knownWorkers: {},
      updatedAt: Date.now()
    }
    const loaded = readJsonSafe(stateFile, null)
    return loaded && Array.isArray(loaded.pages) ? { ...fallback, ...loaded } : fallback
  }

  function saveState(updater) {
    const cur = readState()
    const next = typeof updater === 'function' ? updater(cur) : { ...cur, ...updater }
    next.updatedAt = Date.now()
    writeJsonAtomic(stateFile, next)
    return next
  }

  // Live worker registry in memory: workerId -> { id, label, lastSeenAt, agents, models, projects, queue, pollRes }
  const workers = new Map()
  // Pending RPC promises: jobId -> { resolve, reject, timer }
  const pendingJobs = new Map()
  const browserSseClients = new Set()

  const WORKER_ONLINE_TTL_MS = 15000

  function isWorkerOnline(w) {
    return Boolean(w && Date.now() - w.lastSeenAt < WORKER_ONLINE_TTL_MS)
  }

  function dispatchJobToWorker(workerId, type, payload, timeoutMs = 28000) {
    // Resolve 'auto' to first online worker (preferring Mac Mini / non-ephemeral if multiple)
    let target = workers.get(workerId)
    if ((!target || !isWorkerOnline(target)) && workerId === 'auto') {
      for (const candidate of workers.values()) {
        if (isWorkerOnline(candidate)) {
          target = candidate
          break
        }
      }
    }
    if (!target || !isWorkerOnline(target)) {
      return Promise.reject(
        new Error(
          `目标算力机器「${target?.label || workerId}」当前离线，请确认该机器已开机或切换至其他在线机器`
        )
      )
    }

    const jobId = `job_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`
    const job = { jobId, type, payload }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingJobs.delete(jobId)
        reject(new Error(`算力机器「${target.label}」执行超时 (${Math.round(timeoutMs / 1000)}s)`))
      }, timeoutMs)

      pendingJobs.set(jobId, { resolve, reject, timer })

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

  function buildSnapshot() {
    const raw = readState()
    const hosts = []
    const allProjects = []
    const seenProj = new Set()
    const modelMap = new Map([
      ['antigravity::gemini-4-neon', { value: 'antigravity::gemini-4-neon', agent: 'antigravity', model: 'gemini-4-neon', label: 'Gemini 4 Neon' }],
      ['antigravity::gemini-4-carbon', { value: 'antigravity::gemini-4-carbon', agent: 'antigravity', model: 'gemini-4-carbon', label: 'Gemini 4 Carbon' }],
      ['antigravity::claude-opus-5-5', { value: 'antigravity::claude-opus-5-5', agent: 'antigravity', model: 'claude-opus-5-5', label: 'Claude Opus 5.5' }],
      ['antigravity::claude-sonnet-5-5', { value: 'antigravity::claude-sonnet-5-5', agent: 'antigravity', model: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' }],
      ['codex::gpt-6.2-sol', { value: 'codex::gpt-6.2-sol', agent: 'codex', model: 'gpt-6.2-sol', label: 'Codex · GPT-6.2-Sol' }],
      ['codex::gpt-6-sol', { value: 'codex::gpt-6-sol', agent: 'codex', model: 'gpt-6-sol', label: 'Codex · GPT-6-Sol' }],
      ['codex::gpt-6-luna', { value: 'codex::gpt-6-luna', agent: 'codex', model: 'gpt-6-luna', label: 'Codex · GPT-6-Luna' }]
    ])

    const liveSessionMap = new Map()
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
        kind: 'worker'
      })

      if (live) {
        for (const m of live.models || []) {
          if (m?.value) modelMap.set(m.value, m)
        }
        for (const p of live.projects || []) {
          const pk = `${wid}::${p.workDir}`
          if (p?.workDir && !seenProj.has(pk)) {
            seenProj.add(pk)
            allProjects.push({ ...p, hostId: wid, hostLabel: label })
          }
        }
        for (const a of live.agents || []) {
          if (a?.orcaSessionId) {
            liveSessionMap.set(a.orcaSessionId, { ...a, _workerId: wid })
          }
        }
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

    let totalRunning = 0
    const pages = raw.pages.map((p) => {
      let pageRunning = 0
      const nodes = (p.nodes || []).map((n) => {
        const live = n.orcaSessionId ? liveSessionMap.get(n.orcaSessionId) : null
        const liveState = live?.state || (n.orcaSessionId ? 'done' : 'idle')
        if (liveState === 'working' || liveState === 'blocked' || liveState === 'waiting') {
          pageRunning++
          totalRunning++
        }
        const effectiveHost =
          n.host && n.host !== 'auto' && hosts.some((h) => h.id === n.host)
            ? n.host
            : hosts.find((h) => h.online)?.id || hosts[0]?.id || 'auto'
        return {
          ...n,
          host: effectiveHost,
          liveState,
          lastAssistantMessage: live?.lastAssistantMessage || n.lastAssistantMessage || ''
        }
      })
      return {
        ...p,
        displayWorkDir: p.workDir || '',
        runningCount: pageRunning,
        nodes
      }
    })

    const boundIds = new Set()
    for (const p of pages) {
      for (const n of p.nodes) if (n.orcaSessionId) boundIds.add(n.orcaSessionId)
    }
    const unboundLiveSessions = [...liveSessionMap.values()]
      .filter((a) => a.orcaSessionId && !boundIds.has(a.orcaSessionId))
      .slice(0, 25)
      .map((a) => ({
        orcaSessionId: a.orcaSessionId,
        title: a.title || a.workspace || '未命名会话',
        agent: a.agent || 'antigravity',
        state: a.state || 'done',
        repo: a.repo || '',
        host: a._workerId
      }))

    return {
      hubMode: 'standalone',
      activePageId: raw.activePageId || pages[0]?.id || '',
      selectedNodeId: raw.selectedNodeId || '',
      totalRunning,
      feishuRootFolder: raw.feishuRootFolder,
      catalog: {
        hosts,
        models: [...modelMap.values()],
        projects: allProjects
      },
      shelf: raw.shelf || [],
      unboundLiveSessions,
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
    saveState((st) => {
      if (op === 'selectPage') {
        st.activePageId = payload.pageId
        const p = st.pages.find((x) => x.id === payload.pageId)
        if (p && (!st.selectedNodeId || !p.nodes.some((n) => n.id === st.selectedNodeId))) {
          st.selectedNodeId = p.nodes[0]?.id || ''
        }
        return st
      }
      if (op === 'addPage') {
        const id = `page_${Date.now().toString(36)}`
        const rootId = `node_${Date.now().toString(36)}_r`
        const title = shortTitle(payload.title || '新工作区')
        st.pages.push({
          id,
          title,
          workDir: payload.workDir || '',
          nodes: [
            {
              id: rootId,
              parentId: null,
              title: `${title} 主控事项`,
              agent: 'antigravity',
              model: 'gemini-4-neon',
              host: payload.host || 'auto',
              prompt: '',
              inputs: [],
              outputs: [],
              orcaSessionId: '',
              launchedAgent: '',
              launchedModel: '',
              launchedHost: '',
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
        st.pages = st.pages.filter((p) => p.id !== payload.pageId)
        if (st.activePageId === payload.pageId) {
          st.activePageId = st.pages[0]?.id || ''
          st.selectedNodeId = st.pages[0]?.nodes?.[0]?.id || ''
        }
        return st
      }

      const page = st.pages.find((p) => p.id === (payload.pageId || st.activePageId))
      if (!page) return st

      if (op === 'addNode') {
        const parent = payload.parentId
          ? page.nodes.find((n) => n.id === payload.parentId)
          : null
        const newId = `node_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`
        const inherited = (parent?.outputs || []).map((o) => ({
          id: `in_${Math.random().toString(36).slice(2, 8)}`,
          kind: 'output',
          title: o.title,
          filePath: o.filePath || ''
        }))
        page.nodes.push({
          id: newId,
          parentId: parent ? parent.id : null,
          title: payload.title || (parent ? '子分支任务' : '新主事项'),
          agent: payload.agent || parent?.agent || 'antigravity',
          model: payload.model || parent?.model || 'gemini-4-neon',
          host: payload.host || parent?.host || 'auto',
          prompt: payload.prompt || '',
          inputs: inherited,
          outputs: [],
          orcaSessionId: '',
          launchedAgent: '',
          launchedModel: '',
          launchedHost: '',
          createdAt: Date.now()
        })
        st.selectedNodeId = newId
        return st
      }

      if (op === 'importSession') {
        const newId = `node_${Date.now().toString(36)}`
        page.nodes.push({
          id: newId,
          parentId: payload.parentId || null,
          title: shortTitle(payload.title || '导入会话'),
          agent: payload.agent || 'antigravity',
          model: payload.agent === 'codex' ? 'gpt-6.2-sol' : 'gemini-4-neon',
          host: payload.host || 'auto',
          prompt: '',
          inputs: [],
          outputs: [],
          orcaSessionId: payload.orcaSessionId || '',
          launchedAgent: payload.agent || 'antigravity',
          launchedModel: '',
          launchedHost: payload.host || 'auto',
          createdAt: Date.now()
        })
        st.selectedNodeId = newId
        return st
      }

      if (op === 'updateNode') {
        const node = page.nodes.find((n) => n.id === payload.nodeId)
        if (!node) return st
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
        page.nodes = page.nodes.filter((n) => !rm.has(n.id))
        if (rm.has(st.selectedNodeId)) st.selectedNodeId = page.nodes[0]?.id || ''
        return st
      }

      if (op === 'attachInput') {
        const node = page.nodes.find((n) => n.id === payload.nodeId)
        const item = payload.item
        if (!node || !item) return st
        const dup = (node.inputs || []).some(
          (x) =>
            (item.sourceKey && x.sourceKey === item.sourceKey) ||
            (item.filePath && x.filePath === item.filePath) ||
            x.title === item.title
        )
        if (!dup) {
          node.inputs = [
            ...(node.inputs || []),
            {
              id: `in_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
              kind: item.kind || 'feishu',
              title: item.title || '上下文',
              url: item.url || '',
              filePath: item.filePath || '',
              content: item.content || '',
              sourceKey: item.sourceKey || ''
            }
          ]
        }
        return st
      }

      if (op === 'detachInput') {
        const node = page.nodes.find((n) => n.id === payload.nodeId)
        if (node) node.inputs = (node.inputs || []).filter((x) => x.id !== payload.inputId)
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
    const cookie = String(req.headers.cookie || '')
    if (cookie.includes(`mf_token=${encodeURIComponent(authToken)}`)) return true
    return false
  }

  async function readJsonBody(req) {
    const chunks = []
    for await (const c of req) chunks.push(c)
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  }

  const server = http.createServer(async (req, res) => {
    // Allow cross-origin embeds from local Orca frame when Hub runs on remote Ubuntu
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    const urlObj = new URL(req.url || '/', 'http://127.0.0.1')

    if (urlObj.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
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
      return
    }

    if (!checkAuthorized(req, urlObj)) {
      if (req.method === 'GET' && (urlObj.pathname === '/' || urlObj.pathname === '/index.html')) {
        res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(`<!DOCTYPE html><html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="background:#0b0c0f;color:#f4f4f6;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><form onsubmit="event.preventDefault();document.cookie='mf_token='+encodeURIComponent(this.t.value)+';path=/;max-age=31536000';location.reload()" style="background:#16181f;padding:24px;border-radius:14px;border:1px solid #282c3a;display:flex;flex-direction:column;gap:12px;width:300px"><strong>MindFlow Hub 访问验证</strong><input name="t" type="password" placeholder="输入 MINDFLOW_TOKEN" style="padding:9px;border-radius:8px;border:1px solid #2c3140;background:#0b0c0f;color:#fff"/><button style="padding:9px;border-radius:8px;border:none;background:#3b82f6;color:#fff;font-weight:600;cursor:pointer">进入总控画布</button></form></body></html>`)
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
          `mf_token=${encodeURIComponent(authToken)}; Path=/; Max-Age=31536000; SameSite=Lax`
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
        // 检测是否有会话运行状态变化，以便实时推送到浏览器/手机端
        const prevStatesSig = JSON.stringify(
          (prev?.agents || []).map((a) => `${a.orcaSessionId}:${a.state}:${(a.lastAssistantMessage || '').slice(0, 40)}`)
        )
        const entry = prev || { id: wid, queue: [], pollRes: null }
        entry.label = body.label || wid
        entry.lastSeenAt = Date.now()
        entry.agents = Array.isArray(body.agents) ? body.agents : entry.agents || []
        entry.models = Array.isArray(body.models) ? body.models : entry.models || []
        entry.projects = Array.isArray(body.projects) ? body.projects : entry.projects || []
        workers.set(wid, entry)
        const nextStatesSig = JSON.stringify(
          (entry.agents || []).map((a) => `${a.orcaSessionId}:${a.state}:${(a.lastAssistantMessage || '').slice(0, 40)}`)
        )

        // 同步算力节点带回来的飞书 PromptRules 素材架与会话产出
        saveState((st) => {
          st.knownWorkers = st.knownWorkers || {}
          st.knownWorkers[wid] = { label: entry.label, lastSeenAt: entry.lastSeenAt }
          if (Array.isArray(body.shelf) && body.shelf.length > 0) {
            const byKey = new Map((st.shelf || []).map((s) => [s.key, s]))
            for (const item of body.shelf) {
              if (item?.key) byKey.set(item.key, item)
            }
            st.shelf = [...byKey.values()]
          }
          if (body.outputsBySession && typeof body.outputsBySession === 'object') {
            for (const p of st.pages) {
              for (const n of p.nodes) {
                if (n.orcaSessionId && Array.isArray(body.outputsBySession[n.orcaSessionId])) {
                  n.outputs = body.outputsBySession[n.orcaSessionId]
                }
              }
            }
          }
          // 如果首次接入带上了本地初始化画布页面，且 Hub 仍为空模板，直接无缝迁移上云
          if (
            st.pages.length === 1 &&
            st.pages[0].id === 'page_default' &&
            !st.pages[0].workDir
          ) {
            if (Array.isArray(body.seedPages) && body.seedPages.length > 0) {
              st.pages = body.seedPages.map((p) => ({
                ...p,
                nodes: (p.nodes || []).map((n) => ({
                  ...n,
                  host: !n.host || n.host === 'local' ? wid : n.host
                }))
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

        if (!wasOnline || prevStatesSig !== nextStatesSig) broadcastChanged()

        const immediateJobs = entry.queue.splice(0, entry.queue.length)
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: true, jobs: immediateJobs }))
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: String(err.message || err) }))
      }
      return
    }

    // Long-poll 领任务（零延迟响应手机/网页端点击，穿透一切反向代理！）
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
          if (body.ok === false) pending.reject(new Error(body.error || '算力节点执行失败'))
          else pending.resolve(body.result)
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: true }))
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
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
        } else if (name === 'mindflow.mutate') {
          output = mutateGraph(input.op, input.payload || input)
        } else if (name === 'mindflow.runNode') {
          const st = readState()
          const page = st.pages.find((p) => p.id === input.pageId)
          const node = page?.nodes?.find((n) => n.id === input.nodeId)
          if (!page || !node) throw new Error('未找到目标节点')
          const instruction = String(input.promptOverride || node.prompt || '').trim()
          if (!instruction) throw new Error('请填写任务指令')

          const modelChanged =
            Boolean(node.orcaSessionId) &&
            ((node.launchedAgent && node.launchedAgent !== node.agent) ||
              (node.launchedHost && node.launchedHost !== node.host) ||
              (node.launchedModel && node.model && node.launchedModel !== node.model))

          const execRes = await dispatchJobToWorker(node.host || 'auto', 'runNode', {
            workDir: page.workDir,
            node: { ...node, prompt: instruction },
            modelChanged,
            forceNewLaunch: Boolean(input.forceNewLaunch)
          })

          saveState((s) => {
            const p = s.pages.find((x) => x.id === input.pageId)
            const n = p?.nodes?.find((x) => x.id === input.nodeId)
            if (n) {
              n.prompt = instruction
              if (execRes?.orcaSessionId) n.orcaSessionId = execRes.orcaSessionId
              if (execRes?.workerId) n.host = execRes.workerId
              n.launchedAgent = n.agent
              n.launchedModel = n.model
              n.launchedHost = n.host
            }
            s.selectedNodeId = node.id
            return s
          })
          broadcastChanged()
          output = buildSnapshot()
        } else if (name === 'mindflow.readChat') {
          const st = readState()
          const page = st.pages.find((p) => p.id === input.pageId)
          const node = page?.nodes?.find((n) => n.id === input.nodeId)
          if (!node || !node.orcaSessionId) {
            output = { orcaSessionId: '', state: 'idle', entries: [] }
          } else {
            output = await dispatchJobToWorker(
              node.host || 'auto',
              'readChat',
              { orcaSessionId: node.orcaSessionId },
              12000
            )
          }
        } else if (name === 'mindflow.focusNative') {
          const st = readState()
          const page = st.pages.find((p) => p.id === input.pageId)
          const node = page?.nodes?.find((n) => n.id === input.nodeId)
          if (page && node) {
            await dispatchJobToWorker(node.host || 'auto', 'focusNative', {
              workDir: page.workDir,
              orcaSessionId: node.orcaSessionId
            }).catch(() => {})
          }
          output = { ok: true }
        } else if (name === 'feishu.addUrl') {
          // 委托给任一在线且配置了 lark-cli 的算力机拉取飞书文档并同步回 Hub 素材架
          const fetched = await dispatchJobToWorker('auto', 'bindFeishuUrl', {
            url: input.url
          })
          if (fetched?.shelfItem) {
            saveState((s) => {
              s.shelf = [
                fetched.shelfItem,
                ...(s.shelf || []).filter((x) => x.key !== fetched.shelfItem.key)
              ]
              return s
            })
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
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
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
