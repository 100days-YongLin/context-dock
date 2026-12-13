#!/usr/bin/env node
/**
 * MindFlow Outbound Compute Worker Connector
 * Zero external npm dependencies (Node.js >= 18).
 *
 * Usage:
 * 1) Standalone on 24/7 Mac Mini (running headless `orca serve --supervise`):
 *    node mindflow-hub/worker-agent.mjs \
 *      --hub https://mindflow.your-domain.com \
 *      --token <MINDFLOW_TOKEN> \
 *      --id mac-mini \
 *      --name "Mac Mini"
 *
 * 2) Embedded inside Orca's ContextDock plugin on MacBook Pro:
 *    import { startMindflowWorkerConnector } from '../../mindflow-hub/worker-agent.mjs'
 *    Automatically comes online when MacBook Pro opens Orca, and goes offline when lid closes.
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))

const DEFAULT_ORCA_BIN =
  process.env.ORCA_CLI_COMMAND ||
  (fs.existsSync('/Applications/Orca.app/Contents/Resources/bin/orca')
    ? '/Applications/Orca.app/Contents/Resources/bin/orca'
    : 'orca')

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

function compactHome(p) {
  const home = os.homedir()
  return p && p.startsWith(home) ? `~${p.slice(home.length)}` : p
}

function parseCliArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--hub' && argv[i + 1]) out.hubUrl = argv[++i]
    else if (a === '--token' && argv[i + 1]) out.token = argv[++i]
    else if (a === '--id' && argv[i + 1]) out.workerId = argv[++i]
    else if (a === '--name' && argv[i + 1]) out.workerName = argv[++i]
    else if (a === '--vault' && argv[i + 1]) out.vaultDir = argv[++i]
    else if (a === '--orca-bin' && argv[i + 1]) out.orcaBin = argv[++i]
  }
  return out
}

function slugifyHost(name) {
  return (
    String(name || 'mac-worker')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'mac-worker'
  )
}

async function tryLoadColocatedVaultHelpers() {
  const vaultCorePath = path.resolve(__dirname, '../context-dock-plugin/src/vault-core.mjs')
  const feishuSyncPath = path.resolve(__dirname, '../context-dock-plugin/src/feishu-sync.mjs')
  const mindflowCorePath = path.resolve(__dirname, '../context-dock-plugin/src/mindflow-core.mjs')
  const helpers = { vault: null, feishu: null, mindflow: null }
  try {
    if (fs.existsSync(vaultCorePath)) {
      helpers.vault = await import(pathToFileURL(vaultCorePath).href)
    }
    if (fs.existsSync(feishuSyncPath)) {
      helpers.feishu = await import(pathToFileURL(feishuSyncPath).href)
    }
    if (fs.existsSync(mindflowCorePath)) {
      helpers.mindflow = await import(pathToFileURL(mindflowCorePath).href)
    }
  } catch {
    // Standalone Mac Mini deployment without plugin folder still runs cleanly
  }
  return helpers
}

export function startMindflowWorkerConnector({
  hubUrl,
  token = '',
  workerId = '',
  workerName = '',
  vaultDir = process.env.CONTEXT_DOCK_VAULT || '',
  orcaBin = DEFAULT_ORCA_BIN,
  heartbeatIntervalMs = 4500,
  onStatusChange = null
}) {
  const cleanHub = String(hubUrl || '').trim().replace(/\/+$/, '')
  if (!cleanHub) throw new Error('Missing hubUrl for MindFlow Worker Connector')

  const defaultLabel = workerName || os.hostname().replace(/\.local$/i, '') || 'Mac Worker'
  const finalWorkerId = workerId || slugifyHost(defaultLabel)

  let stopped = false
  let heartbeatTimer = null
  let pollAbort = null
  let catalogCache = { models: [], projects: [], fetchedAt: 0 }
  let seededPagesSent = false
  let helpersPromise = tryLoadColocatedVaultHelpers()

  function authHeaders() {
    const h = { 'Content-Type': 'application/json' }
    if (token) h.Authorization = `Bearer ${token}`
    return h
  }

  async function runOrcaJson(args, { cwd, timeoutMs = 15000 } = {}) {
    const finalArgs = args.includes('--json') ? args : [...args, '--json']
    const { stdout } = await execFileAsync(orcaBin, finalArgs, {
      cwd: cwd && fs.existsSync(cwd) ? cwd : undefined,
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      env: cleanOrcaEnv()
    })
    const parsed = JSON.parse(stdout)
    if (!parsed || parsed.ok === false) {
      throw new Error(parsed?.error?.message || 'Orca CLI returned error')
    }
    return parsed.result ?? parsed
  }

  async function refreshLocalCatalogIfNeeded() {
    const now = Date.now()
    if (now - catalogCache.fetchedAt < 40000 && catalogCache.models.length > 0) {
      return catalogCache
    }
    const repoRes = await runOrcaJson(['repo', 'list'], { timeoutMs: 6000 }).catch(() => ({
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

  async function collectVaultTelemetry() {
    const helpers = await helpersPromise
    if (!helpers.vault) return { shelf: [], outputsBySession: {}, seedPages: null }
    try {
      const targetVault = vaultDir || helpers.vault.getMountedVaultDir()
      if (!targetVault || !fs.existsSync(targetVault)) {
        return { shelf: [], outputsBySession: {}, seedPages: null }
      }
      const snap = helpers.vault.getFullSnapshot(targetVault)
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
        const mfPath = path.join(targetVault, 'mindflow.json')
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

  function buildPromptFromNodeInputs(node, modelChanged) {
    const lines = []
    if (node.orcaSessionId && modelChanged) {
      lines.push(
        `【上游/前序节点接力背景】`,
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
    return `${header}【当前节点任务：${node.title}】\n${node.prompt}\n\n（注：若本地挂载了 context_dock MCP 可调用 get_active_context；完成后可调用 record_task_output 归档结论与产出文件。）`
  }

  async function syncInputsIntoLocalVaultIfAvailable(orcaSessionId, node, workDir) {
    const helpers = await helpersPromise
    if (!helpers.vault || !orcaSessionId) return
    try {
      const targetVault = vaultDir || helpers.vault.getMountedVaultDir()
      if (!targetVault) return
      const sessionNodeId = helpers.vault.ensureSessionNode(targetVault, {
        tabId: `structured-agent-session-${orcaSessionId}`,
        title: node.title || '任务会话',
        workDir: workDir || ''
      })
      for (const inp of node.inputs || []) {
        if (inp.content) {
          helpers.vault.upsertMarkdownContext(targetVault, {
            nodeId: sessionNodeId,
            title: inp.title || '上下文规则',
            content: inp.content,
            checked: true
          })
        } else if (inp.filePath && fs.existsSync(helpers.vault.expandHome(inp.filePath))) {
          helpers.vault.addFileContext(targetVault, {
            nodeId: sessionNodeId,
            filePath: inp.filePath,
            label: inp.title || path.basename(inp.filePath),
            checked: true
          })
        }
      }
    } catch {}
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
          await syncInputsIntoLocalVaultIfAvailable(node.orcaSessionId, node, workDir)
          await runOrcaJson(
            ['agent', 'send', `orca_session_id:${node.orcaSessionId}`, instruction, '--now'],
            { cwd: workDir && fs.existsSync(workDir) ? workDir : undefined, timeoutMs: 18000 }
          )
          result = { orcaSessionId: node.orcaSessionId, workerId: finalWorkerId, mode: 'steered' }
        } else {
          const fullPrompt = buildPromptFromNodeInputs(node, modelChanged)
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
          if (sid) {
            await syncInputsIntoLocalVaultIfAvailable(sid, node, workDir)
          }
          result = { orcaSessionId: sid, workerId: finalWorkerId, mode: 'launched' }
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
        const helpers = await helpersPromise
        if (!helpers.feishu || !helpers.vault) {
          throw new Error('该算力机尚未安装飞书 lark-cli 同步模块')
        }
        const targetVault = vaultDir || helpers.vault.getMountedVaultDir()
        await helpers.feishu.bindFeishuUrlToContext(targetVault, {
          nodeId: '_global',
          url: String(payload.url || ''),
          autoPin: false
        })
        const { shelf } = await collectVaultTelemetry()
        result = { shelfItem: shelf[0] || null }
      } else {
        throw new Error(`Unknown worker job type: ${type}`)
      }
    } catch (err) {
      ok = false
      error = err instanceof Error ? err.message : String(err)
    }

    await fetch(`${cleanHub}/api/worker/result`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ jobId, workerId: finalWorkerId, ok, result, error })
    }).catch(() => {})

    // 任务执行后立即补发一次心跳以便前端立刻拿到最新会话状态
    void sendHeartbeat()
  }

  async function sendHeartbeat() {
    if (stopped) return
    try {
      const [cat, agentRes, vaultTel] = await Promise.all([
        refreshLocalCatalogIfNeeded(),
        runOrcaJson(['agent', 'list'], { timeoutMs: 5000 }).catch(() => ({ agents: [] })),
        collectVaultTelemetry()
      ])

      const res = await fetch(`${cleanHub}/api/worker/heartbeat`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          workerId: finalWorkerId,
          label: defaultLabel,
          agents: agentRes.agents || [],
          models: cat.models,
          projects: cat.projects,
          shelf: vaultTel.shelf,
          outputsBySession: vaultTel.outputsBySession,
          seedPages: !seededPagesSent ? vaultTel.seedPages : undefined
        })
      })

      if (!res.ok) {
        throw new Error(`Hub HTTP ${res.status}`)
      }
      seededPagesSent = true
      onStatusChange?.({ connected: true, hubUrl: cleanHub, workerId: finalWorkerId, error: '' })
      const data = await res.json()
      if (Array.isArray(data.jobs)) {
        for (const job of data.jobs) void executeJob(job)
      }
    } catch (err) {
      onStatusChange?.({
        connected: false,
        hubUrl: cleanHub,
        workerId: finalWorkerId,
        error: err instanceof Error ? err.message : String(err)
      })
    }
  }

  async function longPollLoop() {
    while (!stopped) {
      try {
        pollAbort = new AbortController()
        const res = await fetch(
          `${cleanHub}/api/worker/poll?workerId=${encodeURIComponent(finalWorkerId)}`,
          {
            method: 'GET',
            headers: authHeaders(),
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

  void sendHeartbeat().then(() => {
    if (!stopped) void longPollLoop()
  })
  heartbeatTimer = setInterval(() => {
    void sendHeartbeat()
  }, heartbeatIntervalMs)
  heartbeatTimer.unref?.()

  return {
    workerId: finalWorkerId,
    workerName: defaultLabel,
    hubUrl: cleanHub,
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

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseCliArgs(process.argv.slice(2))
  const hubUrl = args.hubUrl || process.env.MINDFLOW_HUB_URL || 'http://127.0.0.1:18960'
  const token = args.token || process.env.MINDFLOW_TOKEN || ''
  const workerId = args.workerId || process.env.MINDFLOW_WORKER_ID || ''
  const workerName = args.workerName || process.env.MINDFLOW_WORKER_NAME || ''

  const handle = startMindflowWorkerConnector({
    hubUrl,
    token,
    workerId,
    workerName,
    vaultDir: args.vaultDir || process.env.CONTEXT_DOCK_VAULT || '',
    orcaBin: args.orcaBin || DEFAULT_ORCA_BIN,
    onStatusChange(st) {
      if (!st.connected) {
        console.warn(`[MindFlow Worker] Waiting for Hub (${st.hubUrl}): ${st.error}`)
      }
    }
  })

  console.log(
    `[MindFlow Worker] Started "${handle.workerName}" (${handle.workerId}) -> ${handle.hubUrl}`
  )
}
