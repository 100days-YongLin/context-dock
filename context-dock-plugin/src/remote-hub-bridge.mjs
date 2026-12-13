import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { bindFeishuUrlToContext } from './feishu-sync.mjs'
import {
  addFileContext,
  compactHome,
  ensureSessionNode,
  ensureVault,
  expandHome,
  getFullSnapshot,
  getMountedVaultDir,
  upsertMarkdownContext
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

function shortTitle(raw) {
  const s = String(raw || '').trim()
  const idx = s.indexOf(' - ')
  if (idx > 0 && /[\u4e00-\u9fa5]/.test(s.slice(0, idx))) {
    return s.slice(0, idx).trim()
  }
  return s
}

function defaultWorkerName() {
  const host = os.hostname().replace(/\.local$/i, '').trim()
  if (!host) return 'MacBook Pro'
  return host
}

function slugifyHost(name) {
  return (
    String(name || 'macbook-pro')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'macbook-pro'
  )
}

function normalizeHubUrl(raw) {
  let u = String(raw || '').trim().replace(/\/+$/, '')
  if (!u) return ''
  if (!/^https?:\/\//i.test(u)) {
    u = `http://${u}`
  }
  return u
}

function remoteHubFilePath(vaultDir) {
  return path.join(ensureVault(vaultDir), 'remote-hub.json')
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, filePath)
}

export function readRemoteHubConfig(vaultDir = getMountedVaultDir()) {
  const wName = defaultWorkerName()
  const fallback = {
    enabled: false,
    hubUrl: '',
    token: '',
    workerName: wName,
    workerId: slugifyHost(wName)
  }
  try {
    const fp = remoteHubFilePath(vaultDir)
    if (!fs.existsSync(fp)) return fallback
    const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'))
    const workerName = String(parsed.workerName || wName).trim() || wName
    return {
      enabled: Boolean(parsed.enabled && parsed.hubUrl),
      hubUrl: normalizeHubUrl(parsed.hubUrl),
      token: String(parsed.token || '').trim(),
      workerName,
      workerId: String(parsed.workerId || slugifyHost(workerName)).trim() || slugifyHost(workerName)
    }
  } catch {
    return fallback
  }
}

let activeConnector = null
let liveBridgeStatus = {
  connected: false,
  error: ''
}

export function getHubConfig(vaultDir = getMountedVaultDir()) {
  const cfg = readRemoteHubConfig(vaultDir)
  return {
    mode: cfg.enabled && cfg.hubUrl ? 'remote-bridged' : 'local',
    enabled: cfg.enabled,
    hubUrl: cfg.hubUrl,
    token: cfg.token,
    workerId: cfg.workerId,
    workerName: cfg.workerName,
    connected: cfg.enabled ? liveBridgeStatus.connected : false,
    lastError: cfg.enabled ? liveBridgeStatus.error : ''
  }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...options, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

async function runOrcaJson(args, { cwd, timeoutMs = 15000 } = {}) {
  if (!fs.existsSync(ORCA_BIN)) {
    throw new Error(`未找到 Orca CLI: ${ORCA_BIN}`)
  }
  const finalArgs = args.includes('--json') ? args : [...args, '--json']
  const { stdout } = await execFileAsync(ORCA_BIN, finalArgs, {
    cwd: cwd && fs.existsSync(cwd) ? cwd : undefined,
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    env: cleanOrcaEnv()
  })
  const parsed = JSON.parse(stdout)
  if (!parsed || parsed.ok === false) {
    throw new Error(parsed?.error?.message || 'Orca CLI 返回错误')
  }
  return parsed.result ?? parsed
}

function createEmbeddedConnector(cfg, vaultDir) {
  let stopped = false
  let heartbeatTimer = null
  let pollAbort = null
  let seededPagesSent = false
  let catalogCache = { models: [], projects: [], fetchedAt: 0 }

  function headers() {
    const h = { 'Content-Type': 'application/json' }
    if (cfg.token) h.Authorization = `Bearer ${cfg.token}`
    return h
  }

  async function collectCatalog() {
    const now = Date.now()
    if (now - catalogCache.fetchedAt < 40000 && catalogCache.models.length > 0) {
      return catalogCache
    }
    const repoRes = await runOrcaJson(['repo', 'list'], { timeoutMs: 5500 }).catch(() => ({
      repos: []
    }))
    const homeDir = os.homedir()
    const projects = (repoRes.repos || [])
      .filter((p) => p && !p.isHidden && !p.hidden && p.path && p.path !== homeDir)
      .map((p) => ({
        id: p.id,
        title: shortTitle(p.displayName || p.name || path.basename(p.path)),
        fullName: p.displayName || p.name || path.basename(p.path),
        workDir: p.path,
        displayWorkDir: compactHome(p.path)
      }))
    const models = [
      { value: 'antigravity::gemini-4-neon', agent: 'antigravity', model: 'gemini-4-neon', label: 'Gemini 4 Neon' },
      { value: 'antigravity::gemini-4-carbon', agent: 'antigravity', model: 'gemini-4-carbon', label: 'Gemini 4 Carbon' },
      { value: 'antigravity::gemini-4-hydrogen', agent: 'antigravity', model: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' },
      { value: 'antigravity::claude-opus-5-5', agent: 'antigravity', model: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
      { value: 'antigravity::claude-sonnet-5-5', agent: 'antigravity', model: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
      { value: 'codex::gpt-6.2-sol', agent: 'codex', model: 'gpt-6.2-sol', label: 'Codex · GPT-6.2-Sol' },
      { value: 'codex::gpt-6-sol', agent: 'codex', model: 'gpt-6-sol', label: 'Codex · GPT-6-Sol' },
      { value: 'codex::gpt-6-luna', agent: 'codex', model: 'gpt-6-luna', label: 'Codex · GPT-6-Luna' }
    ]
    catalogCache = { models, projects, fetchedAt: now }
    return catalogCache
  }

  function collectVaultTelemetry() {
    try {
      const root = ensureVault(vaultDir)
      const snap = getFullSnapshot(root)
      const shelf = []
      const seen = new Set()
      const outputsBySession = {}

      for (const n of snap.nodes || []) {
        if (n.id.startsWith('session/structured-agent-session-')) {
          const sid = n.id.slice('session/structured-agent-session-'.length)
          const outs = []
          for (const run of n.outputs || []) {
            if (run.files && run.files.length > 0) {
              for (const f of run.files) {
                outs.push({
                  id: f.key,
                  title: f.name,
                  filePath: f.filePath,
                  summary: run.summary || run.title
                })
              }
            } else {
              outs.push({
                id: run.id,
                title: run.title,
                filePath: run.resultMdPath || '',
                summary: run.summary || ''
              })
            }
          }
          if (outs.length > 0) outputsBySession[sid] = outs
        }

        for (const it of n.items || []) {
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
            content: typeof it.content === 'string' ? it.content.slice(0, 16000) : '',
            feishu: it.feishu || null
          })
        }
      }

      let seedPages = null
      if (!seededPagesSent) {
        const mfPath = path.join(root, 'mindflow.json')
        if (fs.existsSync(mfPath)) {
          try {
            const rawMf = JSON.parse(fs.readFileSync(mfPath, 'utf8'))
            if (Array.isArray(rawMf?.pages) && rawMf.pages.length > 0) {
              seedPages = rawMf.pages
            }
          } catch {}
        }
      }

      return { shelf, outputsBySession, seedPages }
    } catch {
      return { shelf: [], outputsBySession: {}, seedPages: null }
    }
  }

  function syncInputsToVault(orcaSessionId, node, workDir) {
    if (!orcaSessionId) return
    try {
      const root = ensureVault(vaultDir)
      const sessionNodeId = ensureSessionNode(root, {
        tabId: `structured-agent-session-${orcaSessionId}`,
        title: node.title || '任务会话',
        workDir: workDir || ''
      })
      for (const inp of node.inputs || []) {
        if (inp.content) {
          upsertMarkdownContext(root, {
            nodeId: sessionNodeId,
            title: inp.title || '上下文规则',
            content: inp.content,
            checked: true
          })
        } else if (inp.filePath && fs.existsSync(expandHome(inp.filePath))) {
          addFileContext(root, {
            nodeId: sessionNodeId,
            filePath: inp.filePath,
            label: inp.title || path.basename(inp.filePath),
            checked: true
          })
        }
      }
    } catch {}
  }

  function buildFullPrompt(node, modelChanged) {
    const lines = []
    if (node.orcaSessionId && modelChanged) {
      lines.push(
        '【上游/前序节点接力背景】',
        `本节点前序阶段在 [${node.launchedAgent || node.agent}/${node.launchedModel || '默认'}] 上的结论：${node.lastAssistantMessage || '请结合当前工作区最新状态继续推进'}`,
        ''
      )
    }
    if (Array.isArray(node.inputs) && node.inputs.length > 0) {
      lines.push('【本节点挂载的输入上下文】')
      for (const inp of node.inputs) {
        if (inp.content) {
          lines.push(`### ${inp.title}${inp.url ? ` (${inp.url})` : ''}\n${String(inp.content).trim()}`, '')
        } else if (inp.filePath) {
          lines.push(`- 必读文件「${inp.title}」: \`${inp.filePath}\``)
        } else if (inp.url) {
          lines.push(`- 关联飞书文档「${inp.title}」: ${inp.url}`)
        }
      }
      lines.push('')
    }
    const header = lines.length > 0 ? lines.join('\n') + '\n' : ''
    return `${header}【当前节点任务：${node.title}】\n${node.prompt}\n\n（注：可调用 context_dock MCP 的 get_active_context；完成后请调用 record_task_output 归档核心结论与产出文件。）`
  }

  async function executeJob(job) {
    const { jobId, type, payload = {} } = job
    let result = null
    let ok = true
    let error = ''

    try {
      if (type === 'runNode') {
        const { workDir, node, modelChanged, forceNewLaunch } = payload
        const instruction = String(node?.prompt || '').trim()
        if (!instruction) throw new Error('Empty instruction')

        if (node.orcaSessionId && !modelChanged && !forceNewLaunch) {
          syncInputsToVault(node.orcaSessionId, node, workDir)
          await runOrcaJson(
            ['agent', 'send', `orca_session_id:${node.orcaSessionId}`, instruction, '--now'],
            { cwd: workDir && fs.existsSync(workDir) ? workDir : undefined, timeoutMs: 18000 }
          )
          result = { orcaSessionId: node.orcaSessionId, workerId: cfg.workerId, mode: 'steered' }
        } else {
          const fullPrompt = buildFullPrompt(node, modelChanged)
          const launchArgs = ['agent', 'launch', '--agent', node.agent || 'antigravity']
          if (node.model) launchArgs.push('--model', node.model)
          if (workDir && fs.existsSync(workDir)) {
            launchArgs.push('--worktree', `path:${workDir}`)
          }
          launchArgs.push('--surface', 'chat', '--prompt', fullPrompt)

          const launchRes = await runOrcaJson(launchArgs, {
            cwd: workDir && fs.existsSync(workDir) ? workDir : undefined,
            timeoutMs: 25000
          })
          let sid =
            launchRes?.orcaSessionId ||
            launchRes?.sessionId ||
            launchRes?.agent?.orcaSessionId ||
            launchRes?.receipt?.orcaSessionId ||
            ''
          if (typeof sid === 'string' && sid.startsWith('orca_session_id:')) {
            sid = sid.slice('orca_session_id:'.length)
          }
          if (!sid) {
            const listRes = await runOrcaJson(['agent', 'list'], { timeoutMs: 6000 }).catch(() => ({
              agents: []
            }))
            const candidates = (listRes.agents || [])
              .filter((a) => a.orcaSessionId && a.agent === (node.agent || 'antigravity'))
              .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
            if (candidates[0]?.orcaSessionId) sid = candidates[0].orcaSessionId
          }
          if (sid) syncInputsToVault(sid, node, workDir)
          result = { orcaSessionId: sid, workerId: cfg.workerId, mode: 'launched' }
        }
      } else if (type === 'readChat') {
        const sid = String(payload.orcaSessionId || '').trim()
        if (!sid) {
          result = { orcaSessionId: '', state: 'idle', entries: [] }
        } else {
          const data = await runOrcaJson(['agent', 'read', `orca_session_id:${sid}`], {
            timeoutMs: 9000
          })
          result = {
            orcaSessionId: sid,
            agent: data.agent || 'antigravity',
            state: data.state || 'done',
            entries: (data.entries || []).slice(-45)
          }
        }
      } else if (type === 'focusNative') {
        if (payload.workDir && fs.existsSync(payload.workDir)) {
          await runOrcaJson(['worktree', 'activate', '--worktree', `path:${payload.workDir}`], {
            timeoutMs: 6000
          }).catch(() => {})
        }
        result = { ok: true }
      } else if (type === 'bindFeishuUrl') {
        await bindFeishuUrlToContext(vaultDir, {
          nodeId: '_global',
          url: String(payload.url || ''),
          autoPin: false
        })
        const { shelf } = collectVaultTelemetry()
        result = { shelfItem: shelf[0] || null }
      } else {
        throw new Error(`Unknown job type: ${type}`)
      }
    } catch (err) {
      ok = false
      error = err instanceof Error ? err.message : String(err)
    }

    await fetchWithTimeout(
      `${cfg.hubUrl}/api/worker/result`,
      {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ jobId, workerId: cfg.workerId, ok, result, error })
      },
      8000
    ).catch(() => {})

    void sendHeartbeat()
  }

  async function sendHeartbeat() {
    if (stopped) return
    try {
      const [cat, agentRes] = await Promise.all([
        collectCatalog(),
        runOrcaJson(['agent', 'list'], { timeoutMs: 5000 }).catch(() => ({ agents: [] }))
      ])
      const vaultTel = collectVaultTelemetry()

      const res = await fetchWithTimeout(
        `${cfg.hubUrl}/api/worker/heartbeat`,
        {
          method: 'POST',
          headers: headers(),
          body: JSON.stringify({
            workerId: cfg.workerId,
            label: cfg.workerName,
            agents: agentRes.agents || [],
            models: cat.models,
            projects: cat.projects,
            shelf: vaultTel.shelf,
            outputsBySession: vaultTel.outputsBySession,
            seedPages: !seededPagesSent ? vaultTel.seedPages : undefined
          })
        },
        7000
      )
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      seededPagesSent = true
      liveBridgeStatus = { connected: true, error: '' }
      const data = await res.json()
      if (Array.isArray(data.jobs)) {
        for (const job of data.jobs) void executeJob(job)
      }
    } catch (err) {
      liveBridgeStatus = {
        connected: false,
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }

  async function longPollLoop() {
    while (!stopped) {
      try {
        pollAbort = new AbortController()
        const res = await fetch(
          `${cfg.hubUrl}/api/worker/poll?workerId=${encodeURIComponent(cfg.workerId)}`,
          {
            method: 'GET',
            headers: headers(),
            signal: pollAbort.signal
          }
        )
        if (!res.ok) {
          await new Promise((r) => setTimeout(r, 3000))
          continue
        }
        const data = await res.json()
        if (Array.isArray(data.jobs) && data.jobs.length > 0) {
          for (const job of data.jobs) void executeJob(job)
        }
      } catch {
        if (stopped) break
        await new Promise((r) => setTimeout(r, 3000))
      }
    }
  }

  const initialPromise = sendHeartbeat().then(() => {
    if (!stopped) void longPollLoop()
  })
  heartbeatTimer = setInterval(() => {
    void sendHeartbeat()
  }, 4500)
  heartbeatTimer.unref?.()

  return {
    key: `${cfg.hubUrl}|${cfg.token}|${cfg.workerId}|${cfg.workerName}`,
    initialPromise,
    stop() {
      stopped = true
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer)
        heartbeatTimer = null
      }
      try {
        pollAbort?.abort()
      } catch {}
    }
  }
}

export function stopEmbeddedRemoteWorker() {
  if (activeConnector) {
    activeConnector.stop()
    activeConnector = null
  }
  liveBridgeStatus = { connected: false, error: '' }
}

export async function syncEmbeddedRemoteWorker(vaultDir = getMountedVaultDir()) {
  const cfg = readRemoteHubConfig(vaultDir)
  if (!cfg.enabled || !cfg.hubUrl) {
    stopEmbeddedRemoteWorker()
    return getHubConfig(vaultDir)
  }
  const desiredKey = `${cfg.hubUrl}|${cfg.token}|${cfg.workerId}|${cfg.workerName}`
  if (activeConnector && activeConnector.key === desiredKey) {
    return getHubConfig(vaultDir)
  }
  stopEmbeddedRemoteWorker()
  activeConnector = createEmbeddedConnector(cfg, vaultDir)
  await activeConnector.initialPromise
  return getHubConfig(vaultDir)
}

export async function setHubConfig(vaultDir = getMountedVaultDir(), payload = {}) {
  const prev = readRemoteHubConfig(vaultDir)
  const hubUrl =
    typeof payload.hubUrl === 'string' ? normalizeHubUrl(payload.hubUrl) : prev.hubUrl
  const token = typeof payload.token === 'string' ? payload.token.trim() : prev.token
  const workerName =
    typeof payload.workerName === 'string' && payload.workerName.trim()
      ? payload.workerName.trim()
      : prev.workerName
  const workerId =
    typeof payload.workerId === 'string' && payload.workerId.trim()
      ? slugifyHost(payload.workerId)
      : slugifyHost(workerName)
  const enabled =
    typeof payload.enabled === 'boolean' ? Boolean(payload.enabled && hubUrl) : Boolean(hubUrl)

  if (enabled && hubUrl && !payload.skipVerify) {
    let healthRes
    try {
      healthRes = await fetchWithTimeout(`${hubUrl}/api/health`, { method: 'GET' }, 6000)
    } catch (err) {
      throw new Error(
        `无法连通远端 Ubuntu Hub (${hubUrl})，请确认服务已启动且端口已放通 (${err instanceof Error ? err.message : err})`
      )
    }
    if (!healthRes.ok) {
      throw new Error(`远端 Ubuntu Hub 响应异常 (HTTP ${healthRes.status})`)
    }
    const headers = { 'Content-Type': 'application/json' }
    if (token) headers.Authorization = `Bearer ${token}`
    const authRes = await fetchWithTimeout(
      `${hubUrl}/api/request`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'mindflow.getHubConfig', input: {} })
      },
      6000
    )
    if (authRes.status === 401) {
      throw new Error('访问密钥 (MINDFLOW_TOKEN) 验证失败，请检查 Token 是否一致')
    }
  }

  writeJsonAtomic(remoteHubFilePath(vaultDir), {
    enabled,
    hubUrl,
    token,
    workerName,
    workerId
  })

  return await syncEmbeddedRemoteWorker(vaultDir)
}

export async function callRemoteHubIfEnabled(vaultDir, actionName, input = {}) {
  const cfg = readRemoteHubConfig(vaultDir)
  if (!cfg.enabled || !cfg.hubUrl) return null
  if (!activeConnector) {
    void syncEmbeddedRemoteWorker(vaultDir)
  }

  const headers = { 'Content-Type': 'application/json' }
  if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`
  const timeoutMs = actionName === 'mindflow.runNode' ? 30000 : 12000

  const res = await fetchWithTimeout(
    `${cfg.hubUrl}/api/request`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: actionName, input })
    },
    timeoutMs
  )
  const parsed = await res.json().catch(() => null)
  if (!res.ok || !parsed || parsed.ok === false) {
    throw new Error(parsed?.error || `Ubuntu Hub 请求失败 (HTTP ${res.status})`)
  }
  const out = parsed.output
  if (out && typeof out === 'object' && actionName === 'mindflow.getSnapshot') {
    return {
      ...out,
      hubMode: 'remote-bridged',
      hubConfig: getHubConfig(vaultDir)
    }
  }
  return out
}
