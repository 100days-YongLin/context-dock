import { renameOrca } from './labels.mjs'
import { indexOrca } from './orca-index.mjs'
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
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
  return host || 'MacBook Pro'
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
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, filePath)
}

function formatModelLabel(agent, modelId, displayName) {
  const cleanName = String(displayName || modelId || '').trim()
  if (agent === 'codex') {
    return cleanName.toLowerCase().startsWith('codex') ? cleanName : `Codex · ${cleanName}`
  }
  return cleanName
}

const DEFAULT_MODELS = [
  { value: 'antigravity::gemini-4-neon', agent: 'antigravity', model: 'gemini-4-neon', label: 'Gemini 4 Neon' },
  { value: 'antigravity::gemini-4-carbon', agent: 'antigravity', model: 'gemini-4-carbon', label: 'Gemini 4 Carbon' },
  { value: 'antigravity::gemini-4-hydrogen', agent: 'antigravity', model: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' },
  { value: 'antigravity::claude-opus-5-5', agent: 'antigravity', model: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
  { value: 'antigravity::claude-sonnet-5-5', agent: 'antigravity', model: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
  { value: 'codex::gpt-6.2-sol', agent: 'codex', model: 'gpt-6.2-sol', label: 'Codex · GPT-6.2-Sol' },
  { value: 'codex::gpt-6-sol', agent: 'codex', model: 'gpt-6-sol', label: 'Codex · GPT-6-Sol' },
  { value: 'codex::gpt-6-luna', agent: 'codex', model: 'gpt-6-luna', label: 'Codex · GPT-6-Luna' }
]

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
    tokenConfigured: Boolean(cfg.token),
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
  let stdout = ''
  try {
    const res = await execFileAsync(ORCA_BIN, finalArgs, {
      cwd: cwd && fs.existsSync(cwd) ? cwd : os.homedir(),
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      env: cleanOrcaEnv()
    })
    stdout = res.stdout
  } catch (err) {
    if (err && typeof err.stdout === 'string' && err.stdout.trim()) {
      try {
        const errJson = JSON.parse(err.stdout)
        if (errJson?.error?.message) {
          throw new Error(errJson.error.message)
        }
      } catch (parseErr) {
        if (parseErr instanceof Error && !parseErr.message.includes('JSON')) {
          throw parseErr
        }
      }
    }
    throw new Error(
      `Orca 命令执行失败 (${args.slice(0, 2).join(' ')}): ${err?.stderr?.trim() || err?.message || err}`
    )
  }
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
  let modelsFetchedAt = 0
  let dynamicModels = DEFAULT_MODELS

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

    if (now - modelsFetchedAt > 300000) {
      try {
        const [agRes, cxRes] = await Promise.all([
          runOrcaJson(['agent', 'models', '--agent', 'antigravity'], { timeoutMs: 5000 }).catch(() => null),
          runOrcaJson(['agent', 'models', '--agent', 'codex'], { timeoutMs: 5000 }).catch(() => null)
        ])
        const map = new Map(DEFAULT_MODELS.map((m) => [m.value, m]))
        for (const m of agRes?.models || []) {
          const id = m.id || m.model
          if (id) {
            map.set(`antigravity::${id}`, {
              value: `antigravity::${id}`,
              agent: 'antigravity',
              model: id,
              label: formatModelLabel('antigravity', id, m.label || m.name || id)
            })
          }
        }
        for (const m of cxRes?.models || []) {
          const id = m.id || m.model
          if (id) {
            map.set(`codex::${id}`, {
              value: `codex::${id}`,
              agent: 'codex',
              model: id,
              label: formatModelLabel('codex', id, m.label || m.name || id)
            })
          }
        }
        dynamicModels = [...map.values()]
        modelsFetchedAt = now
      } catch {}
    }

    const repoRes = await runOrcaJson(['repo', 'list'], { timeoutMs: 5500 }).catch(() => ({
      repos: []
    }))
    const projects = (repoRes.repos || [])
      .filter((p) => p && !p.isHidden && !p.hidden && p.path)
      .map((p) => ({
        id: p.id,
        title: shortTitle(p.displayName || p.name || path.basename(p.path)),
        fullName: p.displayName || p.name || path.basename(p.path),
        workDir: p.path,
        displayWorkDir: compactHome(p.path)
      }))
    catalogCache = { models: dynamicModels, projects, fetchedAt: now }
    return catalogCache
  }

  async function resolveExecutableWorkDir(requestedWorkDir) {
    const expanded = expandHome(requestedWorkDir || '')
    if (expanded && fs.existsSync(expanded)) {
      return { workDir: expanded, remapped: false }
    }
    if (expanded) {
      const relFromUsers = expanded.replace(/^\/Users\/[^/]+\//, '').replace(/^\/home\/[^/]+\//, '')
      if (relFromUsers && relFromUsers !== expanded) {
        const homeCandidate = path.join(os.homedir(), relFromUsers)
        if (fs.existsSync(homeCandidate)) {
          return { workDir: homeCandidate, remapped: true }
        }
      }
      const baseName = path.basename(expanded)
      const cat = await collectCatalog()
      const sameNameProj = (cat.projects || []).find(
        (p) => path.basename(p.workDir) === baseName || p.title === baseName
      )
      if (sameNameProj && fs.existsSync(sameNameProj.workDir)) {
        return { workDir: sameNameProj.workDir, remapped: true }
      }
    }
    const fallbackDir = path.join(os.homedir(), 'orca', 'projects', 'mindflow-workspace')
    fs.mkdirSync(fallbackDir, { recursive: true })
    await runOrcaJson(['repo', 'add', '--path', fallbackDir, '--kind', 'folder'], {
      cwd: fallbackDir,
      timeoutMs: 6000
    }).catch(() => {})
    return { workDir: fallbackDir, remapped: true }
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
        const localFile = inp.filePath ? expandHome(inp.filePath) : ''
        if (inp.content) {
          lines.push(`### ${inp.title}${inp.url ? ` (${inp.url})` : ''}\n${String(inp.content).trim()}`, '')
        } else if (localFile && fs.existsSync(localFile)) {
          lines.push(`- 必读文件「${inp.title}」: \`${localFile}\`${inp.url ? ` (飞书链接: ${inp.url})` : ''}`)
        } else if (inp.url) {
          lines.push(`- 关联飞书文档「${inp.title}」: ${inp.url}`)
        } else if (inp.filePath) {
          lines.push(`- 参考文件路径「${inp.title}」: \`${inp.filePath}\``)
        }
      }
      lines.push('')
    }
    const header = lines.length > 0 ? lines.join('\n') + '\n' : ''
    return `${header}【当前节点任务：${node.title}】\n${node.prompt}\n\n（注：可调用 context_dock MCP 的 get_active_context；完成后请调用 record_task_output 归档核心结论与产出文件。）`
  }

  async function launchAgentInWorkDir(node, fullPrompt, targetWorkDir) {
    const buildArgs = () => {
      const args = ['agent', 'launch', '--agent', node.agent || 'antigravity']
      if (node.model) args.push('--model', node.model)
      if (targetWorkDir) args.push('--worktree', `path:${targetWorkDir}`)
      args.push('--surface', 'chat', '--prompt', fullPrompt)
      return args
    }
    try {
      return await runOrcaJson(buildArgs(), { cwd: targetWorkDir, timeoutMs: 25000 })
    } catch (err) {
      if (targetWorkDir && /No Orca workspace|not found|selector_not_found/i.test(String(err.message || ''))) {
        await runOrcaJson(['repo', 'add', '--path', targetWorkDir, '--kind', 'folder'], {
          cwd: targetWorkDir,
          timeoutMs: 6000
        }).catch(() => {})
        return await runOrcaJson(buildArgs(), { cwd: targetWorkDir, timeoutMs: 25000 })
      }
      throw err
    }
  }

  async function executeJob(job) {
    const { jobId, type, payload = {} } = job
    let result = null
    let ok = true
    let error = ''

    try {
      if (type === 'renameOrca') {
        result = await renameOrca(runOrcaJson, payload)
        catalogCache.fetchedAt = 0
      } else if (type === 'runNode') {
        const { workDir, node, modelChanged, forceNewLaunch } = payload
        const instruction = String(node?.prompt || '').trim()
        if (!instruction) throw new Error('Empty instruction')

        if (node.workDir && !fs.existsSync(expandHome(workDir))) {
          throw Error('原会话工作目录不可用，请检查工作树或执行设备')
        }
        const { workDir: execDir, remapped } = await resolveExecutableWorkDir(workDir)

        if (node.orcaSessionId && !modelChanged && !forceNewLaunch) {
          syncInputsToVault(node.orcaSessionId, node, execDir)
          await runOrcaJson(
            ['agent', 'send', `orca_session_id:${node.orcaSessionId}`, instruction, '--now'],
            { cwd: execDir, timeoutMs: 18000 }
          )
          result = {
            orcaSessionId: node.orcaSessionId,
            workerId: cfg.workerId,
            mode: 'steered',
            execWorkDir: execDir,
            remappedWorkDir: remapped
          }
        } else {
          const fullPrompt = buildFullPrompt(node, modelChanged)
          const launchRes = await launchAgentInWorkDir(node, fullPrompt, execDir)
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
          if (sid) syncInputsToVault(sid, node, execDir)
          result = {
            orcaSessionId: sid,
            workerId: cfg.workerId,
            mode: 'launched',
            execWorkDir: execDir,
            remappedWorkDir: remapped
          }
        }
      } else if (type === 'readChat') {
        const sid = String(payload.orcaSessionId || '').trim()
        if (!sid) {
          result = { orcaSessionId: '', state: 'idle', entries: [] }
        } else {
          const data = await runOrcaJson(
            ['agent', 'read', `orca_session_id:${sid}`, '--limit', '100'],
            { timeoutMs: 9000 }
          )
          result = {
            orcaSessionId: sid,
            agent: data.agent || 'antigravity',
            state: data.state || 'done',
            entries: data.entries || []
          }
        }
      } else if (type === 'focusNative') {
        const expanded = expandHome(payload.workDir || '')
        let activatedWorkDir = ''
        if (expanded && fs.existsSync(expanded)) {
          await runOrcaJson(['worktree', 'activate', '--worktree', `path:${expanded}`], {
            timeoutMs: 6000
          }).catch(() => {})
          activatedWorkDir = expanded
        }
        result = { ok: true, activatedWorkDir }
      } else if (type === 'bindFeishuUrl') {
        const bindRes = await bindFeishuUrlToContext(vaultDir, {
          nodeId: '_global',
          url: String(payload.url || ''),
          autoPin: true
        })
        const { shelf } = collectVaultTelemetry()
        const matched =
          shelf.find(
            (x) =>
              (bindRes?.docToken && x.feishu?.docToken === bindRes.docToken) ||
              (bindRes?.url && x.url === bindRes.url) ||
              (bindRes?.title && x.title === bindRes.title)
          ) || null
        result = { shelfItem: matched }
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
      const index = await indexOrca(cat.projects, agentRes.agents || [])
      const vaultTel = collectVaultTelemetry()

      const res = await fetchWithTimeout(
        `${cfg.hubUrl}/api/worker/heartbeat`,
        {
          method: 'POST',
          headers: headers(),
          body: JSON.stringify({
            workerId: cfg.workerId,
            label: cfg.workerName,
            capabilities: { rename: true,
              feishuSync: true
            },
            agents: index.agents,
            models: cat.models,
            projects: index.projects,
            shelf: vaultTel.shelf,
            shelfAuthoritative: true,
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
    triggerHeartbeat: sendHeartbeat,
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

export async function triggerEmbeddedHeartbeat(vaultDir = getMountedVaultDir()) {
  const cfg = readRemoteHubConfig(vaultDir)
  if (!cfg.enabled || !cfg.hubUrl) return
  if (!activeConnector) {
    await syncEmbeddedRemoteWorker(vaultDir)
    return
  }
  await activeConnector.triggerHeartbeat()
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
  // 任何返回快照结构的动作 (getSnapshot / mutate / runNode / feishu.addUrl) 统一保留 remote-bridged 标记与 hubConfig
  if (out && typeof out === 'object' && Array.isArray(out.pages)) {
    return {
      ...out,
      hubMode: 'remote-bridged',
      hubConfig: getHubConfig(vaultDir)
    }
  }
  return out
}
