#!/usr/bin/env node
import {withDeliveryRule} from './prompt-decoder.mjs'
import {catalogEvents,directDevice,orcaPresence,refreshDevice} from './direct-device.mjs'
import {createProjectSync} from './project-sync.mjs'
import {backgroundBrowserReady} from './direct-browser.mjs'
import {workerProjects,nativeProjects,restoreCheckout,captureProject,restoredProject} from './worker-projects.mjs'
import {withWorkerHub} from './direct-worker-mcp.mjs'
import {workerJob,runDirect,runtimeOf,stopDirect} from './direct-worker.mjs'
import {directAgents,directHistory,isDirectSid} from './direct-runtime.mjs'
import {busy,claimSession,sendVerified,verifyDelivery} from './delivery.mjs'
import { isCodexThread, requireManaged, requireCurrentPrompt } from './codex-native.mjs'
/**
 * MindFlow Outbound Compute Worker Connector
 * Zero external npm dependencies (Node.js >= 18).
 */
import { inspectCanvasDoc, saveCanvasFile, saveIncomingImages, saveIncomingFiles, formatPromptWithAttachments, readChatImageDataUrl } from './images.mjs'
import { resolveDroppedFilesLocal, readClipboardFilesLocal, listWorkspaceFilesLocal, readWorkerTaskFile } from './attachments-local.mjs'
import { readOrcaHistory } from './history.mjs'
import {downloadDelivery} from './direct-delivery-files.mjs'
import {workerTransport,answerWorkerQuestion,checkAnswer} from './direct-worker-transport.mjs'
import { buildHandoff } from './handoff.mjs'
import { workerPrompt, collectRunOutputs } from './context.mjs'
import { cleanWorkDirInput, renameOrca } from './labels.mjs'
import { DEFAULT_MODELS, effortOptions, launchWithEffort } from './subagent.mjs'
import { createDispatchRegistry, interruptSession } from './stop.mjs'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))

const nativeOnly=process.env.MINDFLOW_NATIVE_ONLY==='1'
if (nativeOnly) process.env.CONTEXT_DOCK_DISABLE_ORCA_DB='1'
const DEFAULT_ORCA_BIN = nativeOnly ? '' :
  process.env.ORCA_CLI_COMMAND ||
  (fs.existsSync('/Applications/Orca.app/Contents/Resources/bin/orca')
    ? '/Applications/Orca.app/Contents/Resources/bin/orca'
    : 'orca')

function cleanOrcaEnv() {
  const env = { ...process.env }
  delete env.MINDFLOW_TOKEN
  delete env.MINDFLOW_WORKER_PROJECTS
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

function expandLocalHome(p) {
  const s = cleanWorkDirInput(p)
  if (!s) return ''
  if (s === '~') return os.homedir()
  if (s.startsWith('~/')) return path.join(os.homedir(), s.slice(2))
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
    else if (a === '--native-codex') out.nativeCodex = true
    else if (a === '--name' && argv[i + 1]) out.workerName = argv[++i]
    else if (a === '--vault' && argv[i + 1]) out.vaultDir = argv[++i]
    else if (a === '--orca-bin' && argv[i + 1]) out.orcaBin = argv[++i]
  }
  return out
}

function slugifyHost(name) {
  return (
    String(name || 'worker')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'worker'
  )
}

function formatModelLabel(agent, modelId, displayName) {
  const cleanName = String(displayName || modelId || '').trim()
  if (agent === 'codex') {
    return cleanName.toLowerCase().startsWith('codex') ? cleanName : `Codex · ${cleanName}`
  }
  return cleanName
}

// Shared DEFAULT_MODELS imported from ./subagent.mjs

export async function tryLoadColocatedVaultHelpers(dir=path.resolve(__dirname,'../context-dock-plugin/src')) {
  const optional = name => import(pathToFileURL(path.join(dir,name)).href).catch(()=>null)
  const [vault,index,feishu] = await Promise.all([
    optional('vault-core.mjs'), nativeOnly?null:optional('orca-index.mjs'), optional('feishu-sync.mjs')
  ])
  return { vault, indexOrca:index?.indexOrca || null, feishu }
}

export function startMindflowWorkerConnector({
  hubUrl,
  token = '',
  workerId = '',
  workerName = '',
  vaultDir = process.env.CONTEXT_DOCK_VAULT || '',
  orcaBin = DEFAULT_ORCA_BIN,
  nativeCodex = process.env.MINDFLOW_NATIVE_CODEX==='1',
  projectDirs = process.env.MINDFLOW_WORKER_PROJECTS || {},
  heartbeatIntervalMs = 4500,
  onStatusChange = null
}) {
  const cleanHub = String(hubUrl || '').trim().replace(/\/+$/, '')
  if (!cleanHub) throw new Error('Missing hubUrl for MindFlow Worker Connector')

  const defaultLabel = workerName || os.hostname().replace(/\.local$/i, '') || 'Worker'
  const finalWorkerId = workerId || slugifyHost(defaultLabel)

  const projects=workerProjects(projectDirs)
  const projectAccess=nativeProjects(projects,vaultDir || os.tmpdir())
  const native=nativeCodex ? projectAccess : null
  const restoreProject=({projectId,snapshot},requestId,signal)=>restoreCheckout({
    root:projects.get(projectId),projectId,snapshot,requestId,signal
  })

  let stopped = false
  let heartbeatTimer = null
  let pollAbort = null
  let catalogCache = { models: [], projects: [], fetchedAt: 0 }
  let modelsFetchedAt = 0
  let dynamicModels = DEFAULT_MODELS
  let selectionAck = []
  let seededPagesSent = false
  const helpersPromise = nativeCodex ? Promise.resolve({}) : tryLoadColocatedVaultHelpers()

  function authHeaders() {
    const h = { 'Content-Type': 'application/json' }
    if (token) h.Authorization = `Bearer ${token}`
    return h
  }

  const syncStop=new AbortController()
  let advertised=new Map()
  const projectSync=projects.size && token ? createProjectSync({
    workerId:finalWorkerId,projects,
    async readChat({orcaSessionId:sid,workDir}) {
      const agent=advertised.get(sid)
      if (!agent || agent.repoHidden || agent.hidden || agent.private || agent.archived) return
      const local=agent.cwd || agent.workDir || String(agent.worktreeId || '').split('::')[1] || agent.folderPath
      if (!local || !path.isAbsolute(local) || await fs.promises.realpath(local)!==workDir) return
      if (isDirectSid(sid)) {
        const chat=await directHistory(sid)
        return chat.cwd && chat.orcaSessionId===sid ? chat : undefined
      }
      if (native || nativeOnly) return
      const chat=await readOrcaHistory(runOrcaJson,sid)
      if (chat.orcaSessionId===sid) return chat
    },
    async post(route,body) {
      const response=await fetch(cleanHub+route,{
        method:'POST',redirect:'error',headers:authHeaders(),body:JSON.stringify(body),
        signal:AbortSignal.any([syncStop.signal,AbortSignal.timeout(37000)])
      })
      if (response.ok) return response.json()
      await response.body?.cancel()
    }
  }) : null

  async function runOrcaJson(args, { cwd, signal, timeoutMs = 15000 } = {}) {
    if (signal?.aborted) throw Error('已取消派发')
    if (nativeOnly || nativeCodex) throw Object.assign(Error('原生 Worker 不使用 Orca'),{notSent:true})
    const finalArgs = args.includes('--json') ? args : [...args, '--json']
    let stdout = ''
    try {
      const res = await execFileAsync(orcaBin, finalArgs, {
        cwd: cwd && fs.existsSync(cwd) ? cwd : os.homedir(),
        signal, timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        env: cleanOrcaEnv()
      })
      stdout = res.stdout
    } catch (err) {
      if (signal?.aborted) throw Error('已取消派发')
      if (err?.killed && args[0]==='agent' && args[1]==='list') throw Object.assign(Error('Orca 状态查询超时'),{probeTimeout:true})
      if (err && typeof err.stdout === 'string' && err.stdout.trim()) {
        try {
          const errJson = JSON.parse(err.stdout)
          if (errJson?.error?.message || errJson?.error?.code) {
            const error=errJson.error
            throw Object.assign(new Error(error.message || error.code),{
              code:error?.code,orchestrationRequestId:error?.data?.orchestrationRequestId,
              notSent:error?.data?.requestSent===false
            })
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
      const error=parsed?.error
      throw Object.assign(new Error(error?.message || error?.code || 'Orca CLI returned error'),{
        code:error?.code,orchestrationRequestId:error?.data?.orchestrationRequestId,
        notSent:error?.data?.requestSent===false
      })
    }
    return parsed.result ?? parsed
  }

  async function refreshLocalCatalogIfNeeded() {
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
              ...effortOptions(m),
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
              ...effortOptions(m),
              label: formatModelLabel('codex', id, m.label || m.name || id)
            })
          }
        }
        dynamicModels = [...map.values()]
        modelsFetchedAt = now
      } catch {}
    }

    const repoRes = await runOrcaJson(['repo', 'list'], { timeoutMs: 6000 }).catch(() => ({
      repos: []
    }))
    const projects = (repoRes.repos || [])
      .filter((p) => p && !p.isHidden && !p.hidden && !p.hiddenAt && p.path && !p.path.includes('/.mindflow-custom-'))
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

  /**
   * 跨算力机目录自适应解析：
   * 当页面 workDir 来自其他设备时，
   * 依次尝试：原路径 -> 主目录同相对路径 -> 本机同名 Orca 项目 -> 自动挂载 ~/orca/projects/mindflow-workspace 兜底。
   */
  async function resolveExecutableWorkDir(requestedWorkDir) {
    const expanded = expandLocalHome(requestedWorkDir)
    if (nativeOnly && (!path.isAbsolute(expanded) || !fs.existsSync(expanded))) throw Error('请指定执行机已有项目目录')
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
      const cat = await refreshLocalCatalogIfNeeded()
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

  async function collectVaultTelemetry() {
    const helpers = await helpersPromise
    if (!helpers.vault) {
      return { shelf: [], shelfAuthoritative: false, hasFeishuSync: false, outputsBySession: {}, seedPages: null }
    }
    try {
      const targetVault = vaultDir || helpers.vault.getMountedVaultDir()
      if (!targetVault || !fs.existsSync(targetVault)) {
        return { shelf: [], shelfAuthoritative: false, hasFeishuSync: false, outputsBySession: {}, seedPages: null }
      }
      const snap = helpers.vault.getFullSnapshot(targetVault)
      const shelf = []
      const seen = new Set()
      const outputsBySession = {}

      for (const n of snap.nodes || []) {
        if (n.id.startsWith('session/structured-agent-session-')) {
          const sid = n.id.slice('session/structured-agent-session-'.length)
          const outs = collectRunOutputs(n.outputs || [])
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

      return {
        shelf,
        shelfAuthoritative: true,
        hasFeishuSync: Boolean(helpers.feishu),
        outputsBySession,
        seedPages
      }
    } catch {
      return { shelf: [], shelfAuthoritative: false, hasFeishuSync: false, outputsBySession: {}, seedPages: null }
    }
  }

  async function syncInputsIntoLocalVaultIfAvailable(sid,node,dir) {
    const {vault} = await helpersPromise
    if (!vault?.syncSessionInputs || !sid) return false
    vault.syncSessionInputs(vaultDir || vault.getMountedVaultDir(),sid,node.title,dir,node.inputs,node.previousInputs)
    return true
  }

  const dispatches=createDispatchRegistry()
  async function launchAgentInWorkDir(node, fullPrompt, targetWorkDir, signal) {
    const buildArgs = () => {
      const args = ['agent', 'launch', '--agent', node.agent || 'antigravity']
      if (node.model) args.push('--model', node.model)
      if (targetWorkDir) args.push('--worktree', `path:${targetWorkDir}`)
      args.push('--surface', 'chat', '--prompt', fullPrompt)
      return args
    }
    try {
      return await launchWithEffort(runOrcaJson, buildArgs(), { signal, cwd: targetWorkDir, timeoutMs: 25000 },node)
    } catch (err) {
      if (!node.planExecution && targetWorkDir && /No Orca workspace|not found|selector_not_found/i.test(String(err.message || ''))) {
        await runOrcaJson(['repo', 'add', '--path', targetWorkDir, '--kind', 'folder'], {
          cwd: targetWorkDir,
          timeoutMs: 6000
        }).catch(() => {})
        return await launchWithEffort(runOrcaJson, buildArgs(), { signal, cwd: targetWorkDir, timeoutMs: 25000 },node)
      }
      throw err
    }
  }

  const transport=workerTransport({hubUrl:cleanHub,workerId:finalWorkerId,headers:authHeaders,stopped:()=>stopped,execute:executeJob})
  async function executeJob(job) {
    const { jobId, payload = {} } = job
    let type=job.type
    let result = null
    let ok = true
    let error = ''
    let dispatch,release

    try {
      type=workerJob(job)
      // A mixed Worker must keep a transferred thread in its original native
      // sandbox, even if the next request supplies the old machine's path.
      let scoped=native
      if (!scoped && type==='runNode' && isDirectSid(payload.node?.orcaSessionId)) {
        const session=directAgents().find(a=>a.orcaSessionId===payload.node.orcaSessionId)
        if (restoredProject(session?.cwd)) scoped=projectAccess
      }
      if (type!=='verifyDelivery') scoped?.prepare(type,payload,directAgents)
      if (type==='runNode') {
        requireManaged(payload)
        requireManaged(payload.node)
        requireCurrentPrompt(payload.node.prompt)
        if (payload.answerQuestion) checkAnswer(payload)
        release=claimSession(vaultDir,payload.node.orcaSessionId)
        if (!release) throw busy()
        dispatch=dispatches.begin(payload.node)
      }
      if (type==='projectSnapshot') {
        result=await captureProject(projects,payload)
      } else if (type==='verifyDelivery') {
        result=scoped ? scoped.verifyDelivery(payload) : await verifyDelivery(payload)
      } else if (type==='refreshDirectCatalog') {
        result=await withWorkerHub({nativeCodex},refreshDevice)
        if (heartbeatInFlight) await heartbeatInFlight
      } else if (type === 'renameOrca') {
        result = await renameOrca(runOrcaJson, payload)
        catalogCache.fetchedAt = 0
      } else if (type==='stopNode') {
        result=isDirectSid(payload.orcaSessionId) ? await stopDirect(dispatches,payload)
          : await interruptSession(runOrcaJson,dispatches,payload)
        // A heartbeat already on the wire may still contain pre-stop state.
        if (heartbeatInFlight) await heartbeatInFlight
        await sendHeartbeat()
      } else if (type==='runNode' && runtimeOf(payload.node)==='direct') {
        const route={hubUrl:cleanHub,token,workerId:finalWorkerId,workerName:defaultLabel,nativeCodex:!!scoped || !!payload.projectSnapshot}
        result=await withWorkerHub(route,()=>runDirect(payload,{workerId:finalWorkerId,
          sync:route.nativeCodex ? async()=>{} : syncInputsIntoLocalVaultIfAvailable,signal:dispatch.signal,jobId,vaultDir,restoreProject}))
      } else if (type==='runNode' && payload.answerQuestion) {
        result=await answerWorkerQuestion(vaultDir,runOrcaJson,payload,dispatch.signal)
        result.workerId=finalWorkerId
      } else if (type === 'runNode') {
        const { node, modelChanged, forceNewLaunch } = payload
        const history=payload.chatHandoff ? await buildHandoff(node,runOrcaJson) : ''
        const workDir = cleanWorkDirInput(payload.workDir)
        if (payload.workflow && (!workDir || !fs.existsSync(workDir))) throw Error('计划项目目录不可用')
        const text = String(node?.prompt || '').trim()
        const savedImages = saveIncomingImages(payload.images,{vaultDir})
        const savedFiles = saveIncomingFiles(payload.files,{vaultDir})
        const instruction = formatPromptWithAttachments(text,savedImages,savedFiles)
        if (!instruction) throw new Error('Empty instruction')

        const { workDir: execDir, remapped } = await resolveExecutableWorkDir(workDir)

        if (payload.workflow && remapped) throw Error('计划目录发生变化，请核对设备与项目')
        if (node.orcaSessionId && !modelChanged && !forceNewLaunch) {
          if (!payload.questionRelay) await syncInputsIntoLocalVaultIfAvailable(node.orcaSessionId, node, execDir)
          const sendArgs = ['agent', 'send', `orca_session_id:${node.orcaSessionId}`, payload.questionRelay?instruction:withDeliveryRule(instruction)]
          if (payload.steer || payload.workflow) sendArgs.push('--now')
          await sendVerified(runOrcaJson,sendArgs,{signal:dispatch.signal,cwd:execDir,timeoutMs:18000,
            requestId:payload.requestId,forwardRetry:true,retryStamp:payload.retryStamp},payload.sessionReviewed)
          result = {
            orcaSessionId: node.orcaSessionId,
            workerId: finalWorkerId,
            mode: payload.steer ? 'steered' : 'sent', delivery:'confirmed',
            execWorkDir: execDir,
            remappedWorkDir: remapped
          }
        } else {
          const defaultTaskPrompt = savedImages.length && !savedFiles.length ? '请查看附图。' : '请查看并处理所附文件。'
          const fullPrompt = payload.workflow ? instruction : formatPromptWithAttachments(workerPrompt({...node,prompt:text || defaultTaskPrompt}, modelChanged,history),savedImages,savedFiles)
          const launchRes = await launchAgentInWorkDir({...node,planExecution:payload.workflow}, fullPrompt, execDir, dispatch.signal)

          let sid =
            launchRes?.orcaSessionId ||
            launchRes?.sessionId ||
            launchRes?.agent?.orcaSessionId ||
            launchRes?.outcome?.orcaSessionId ||
            launchRes?.outcome?.sessionId ||
            launchRes?.receipt?.orcaSessionId ||
            ''
          if (typeof sid === 'string' && sid.startsWith('orca_session_id:')) {
            sid = sid.slice('orca_session_id:'.length)
          }
          if (history && (!sid || sid===node.orcaSessionId)) throw Error('未确认接力会话，原绑定已保留')
          if (!sid && !payload.workflow) {
            const listRes = await runOrcaJson(['agent', 'list'], { timeoutMs: 6000 }).catch(() => ({
              agents: []
            }))
            const candidates = (listRes.agents || [])
              .filter((a) => a.orcaSessionId && a.agent === (node.agent || 'antigravity'))
              .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
            if (candidates[0]?.orcaSessionId) sid = candidates[0].orcaSessionId
          }
          if (sid) {
            await syncInputsIntoLocalVaultIfAvailable(sid, node, execDir)
          }
          result = {
            orcaSessionId: sid,
            workerId: finalWorkerId,
            mode: 'launched',
            launchedEffort: launchRes?.launchedEffort ?? '',
            execWorkDir: execDir,
            remappedWorkDir: remapped
          }
        }
      } else if (type === 'saveCanvasFile') {
        result = saveCanvasFile(payload.file,{vaultDir})
      } else if (type === 'inspectFeishuResource') {
        result = await inspectCanvasDoc(payload.url,(await helpersPromise).feishu)
      } else if (type === 'resolveDroppedFiles') {
        result=await resolveDroppedFilesLocal(payload)
      } else if (type === 'readClipboardFiles') {
        result = await readClipboardFilesLocal({ hintText: payload.hintText || '' })
      } else if (type === 'listWorkspaceFiles') {
        const { workDir: execDir } = await resolveExecutableWorkDir(payload.workDir || '')
        result = await listWorkspaceFilesLocal({ workDir: execDir })
      } else if (type === 'downloadTaskFile') {
        const root=vaultDir || (await helpersPromise).vault?.getMountedVaultDir()
        result=await downloadDelivery(payload,root,finalWorkerId,token,
          sid=>isDirectSid(sid)?directHistory(sid):readOrcaHistory(runOrcaJson,sid))
      } else if (type === 'readTaskFile') {
        result = await readWorkerTaskFile(payload,sid=>isDirectSid(sid)?directHistory(sid,payload.cursor):readOrcaHistory(runOrcaJson,sid,payload.cursor))
      } else if (type === 'readImage') {
        result = await readChatImageDataUrl(payload.path,{archiveHost:finalWorkerId,vaultDir,orcaSessionId:payload.orcaSessionId,dbPath:isDirectSid(payload.orcaSessionId)?'':undefined})
      } else if (type === 'readChat') {
        const sid = String(payload.orcaSessionId || '').trim()
        result = await (isDirectSid(sid)?directHistory(sid,payload.cursor,vaultDir || os.tmpdir()):readOrcaHistory(runOrcaJson,sid,payload.cursor,'',{archiveHost:finalWorkerId}))
      } else if (type === 'focusNative') {
        requireManaged(payload)
        const expanded = expandLocalHome(payload.workDir)
        let activatedWorkDir = ''
        if (expanded && fs.existsSync(expanded)) {
          await runOrcaJson(['worktree', 'activate', '--worktree', `path:${expanded}`], {
            timeoutMs: 6000
          }).catch(() => {})
          activatedWorkDir = expanded
        }
        result = { ok: true, activatedWorkDir }
      } else if (type === 'bindFeishuUrl') {
        const helpers = await helpersPromise
        if (!helpers.feishu || !helpers.vault) {
          throw new Error('该算力机尚未安装飞书 lark-cli 同步模块')
        }
        const targetVault = vaultDir || helpers.vault.getMountedVaultDir()
        const bindRes = await helpers.feishu.bindFeishuUrlToContext(targetVault, {
          nodeId: '_global',
          url: String(payload.url || ''),
          autoPin: true
        })
        const { shelf } = await collectVaultTelemetry()
        const matched =
          shelf.find(
            (x) =>
              (bindRes?.docToken && x.feishu?.docToken === bindRes.docToken) ||
              (bindRes?.url && x.url === bindRes.url) ||
              (bindRes?.title && x.title === bindRes.title)
          ) || null
        result = { shelfItem: matched }
      } else {
        throw new Error(`Unknown worker job type: ${type}`)
      }
    } catch (err) {
      ok = false
      error = err instanceof Error ? err.message : String(err)
      if (err.notSent || err.sessionBlockReason || err.deliveryProof) result={
        notSent:err.notSent===true,failureKey:err.failureKey,sessionBusy:err.sessionBusy,
        proofFailure:err.proofFailure,deliveryProof:err.deliveryProof,retryStamp:err.retryStamp
      }
    } finally { dispatch?.release(); release?.() }

    await transport.reply(job,{ok,result,error})
    if (!['stopNode','refreshDirectCatalog','verifyDelivery'].includes(type)) void sendHeartbeat()
  }

  const onCatalog=async()=>{
    if (heartbeatInFlight) await heartbeatInFlight
    if (!stopped) void sendHeartbeat()
  }
  catalogEvents.addEventListener('ready',onCatalog,{once:true})
  let heartbeatInFlight
  function sendHeartbeat() {
    heartbeatInFlight ??= pushHeartbeat().finally(()=>{ heartbeatInFlight=null })
    return heartbeatInFlight
  }

  async function pushHeartbeat() {
    if (stopped) return
    try {
      const [cat, agentRes, vaultTel] = await Promise.all([
        nativeOnly || nativeCodex ? {models:[],projects:[]} : refreshLocalCatalogIfNeeded(),
        nativeOnly || nativeCodex ? {agents:[],offline:true} : orcaPresence(runOrcaJson,!seededPagesSent),
        collectVaultTelemetry()
      ])

      const { indexOrca } = await helpersPromise
      const index = indexOrca ? await indexOrca(cat.projects,agentRes.agents || []) : null
      if (stopped) return
      const device=withWorkerHub({nativeCodex},directDevice)
      const agents=(index?.agents || agentRes.agents || [])
        .filter(a=>!JSON.stringify(a).includes('/.mindflow-custom-'))
        .filter(a=>!isCodexThread(a) && !isDirectSid(a.orcaSessionId)).concat(native ? directAgents().filter(native.owns) : directAgents())
      const res = await fetch(`${cleanHub}/api/worker/heartbeat`, {
        method: 'POST',redirect:'error',signal:AbortSignal.timeout(37000),
        headers: authHeaders(),
        body: JSON.stringify({
          workerId: finalWorkerId,
          label: defaultLabel,
          activity:transport.activity(),
          selectionAck,
          capabilities: { directCommands:true, refreshDirect:true, ...device, nativeOnly, nativeCatalog:nativeOnly || nativeCodex, orcaAvailable:!agentRes.offline,
            backgroundBrowser:!!device.directEngines.codex && backgroundBrowserReady(),
            ...(projects.size && {projectSync:!!projectSync,snapshotProjects:[...projects.keys()]}),
            chatHandoff:!nativeOnly && !native, taskHandoff:!native, pasteImages:true, pasteFiles:true, rename:!nativeOnly && !native, managedInputs: Boolean((await helpersPromise).vault?.syncSessionInputs),
            feishuSync: vaultTel.hasFeishuSync
          },
          agents,
          models: cat.models,
          projects: [...projects].map(([id,workDir])=>({
            id,workDir,title:/^mf-[0-9a-f]{24}$/i.test(id) ? path.basename(workDir).normalize('NFC').replace(/^mf-[0-9a-f]{24}$/i,'') : id
          }))
            .concat((index?.projects || cat.projects).filter(p=>!projects.has(p.id))),
          shelf: vaultTel.shelfAuthoritative ? vaultTel.shelf : undefined,
          shelfAuthoritative: vaultTel.shelfAuthoritative,
          outputsBySession: vaultTel.outputsBySession,
          seedPages: !seededPagesSent ? vaultTel.seedPages : undefined
        })
      })

      if (!res.ok) {
        throw new Error(`Hub HTTP ${res.status}`)
      }
      const data = await res.json()
      if (stopped) return
      if (data?.ok===false) throw Error('Hub 未确认心跳')
      if (projectSync) {
        advertised=new Map(agents.map(a=>[a.orcaSessionId,a]))
        void projectSync.observe(data.projectSync)
      }
      seededPagesSent = true
      onStatusChange?.({ connected: true, hubUrl: cleanHub, workerId: finalWorkerId, error: '' })
      transport.flush()
      selectionAck = []
      for (const change of data.selections || []) {
        if (nativeOnly && !isDirectSid(change.sid)) continue
        try {
          await syncInputsIntoLocalVaultIfAvailable(change.sid,change,change.workDir)
          selectionAck.push(change.revision)
        } catch {
          // Leave this revision unacknowledged. Other jobs must still be delivered.
          console.warn('MindFlow 资料未能写入，将在下次心跳重试')
        }
      }
      if (Array.isArray(data.jobs)) {
        for (const job of data.jobs) void transport.accept(job)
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
      let pollTimeout = null
      try {
        pollAbort = new AbortController()
        const ctrl = pollAbort
        pollTimeout = setTimeout(() => ctrl.abort(), 20000)
        pollTimeout.unref?.()
        const res = await fetch(
          `${cleanHub}/api/worker/poll?workerId=${encodeURIComponent(finalWorkerId)}`,
          {
            method: 'GET', redirect:'error',
            headers: {...authHeaders(),...(nativeOnly && {'x-mindflow-native-worker':'1'})},
            signal: ctrl.signal
          }
        )
        if (!res.ok) {
          await new Promise((r) => setTimeout(r, 1200))
          continue
        }
        // The Hub may hold headers for 15s. Give claimed attachments a fresh
        // transfer budget, rather than aborting the body with the idle timer.
        clearTimeout(pollTimeout)
        pollTimeout=setTimeout(()=>ctrl.abort(),30000)
        pollTimeout.unref?.()
        const data = await res.json()
        clearTimeout(pollTimeout)
        if (stopped) break
        if (data?.unregistered) {
          await sendHeartbeat()
          await new Promise((r) => setTimeout(r, 200))
          continue
        }
        transport.flush()
        if (Array.isArray(data.jobs) && data.jobs.length > 0) {
          for (const job of data.jobs) void transport.accept(job)
        }
      } catch {
        if (stopped) break
        await new Promise((r) => setTimeout(r, 600))
      } finally {
        if (pollTimeout) clearTimeout(pollTimeout)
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
    stop({drain=false}={}) {
      catalogEvents.removeEventListener('ready',onCatalog)
      stopped = true
      projectSync?.close()
      syncStop.abort()
      if (drain) transport.drain()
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
  delete process.env.MINDFLOW_TOKEN
  const workerId = args.workerId || process.env.MINDFLOW_WORKER_ID || ''
  const workerName = args.workerName || process.env.MINDFLOW_WORKER_NAME || ''

  const handle = startMindflowWorkerConnector({
    hubUrl,
    token,
    workerId,
    workerName,
    vaultDir: args.vaultDir || process.env.CONTEXT_DOCK_VAULT || '',
    orcaBin: args.orcaBin || DEFAULT_ORCA_BIN,
    nativeCodex: args.nativeCodex,
    onStatusChange(st) {
      if (!st.connected) {
        console.warn(`[MindFlow Worker] Waiting for Hub (${st.hubUrl}): ${st.error}`)
      }
    }
  })

  // Let pending I/O and receipt timers finish naturally; a forced exit here
  // would turn a successful send into an unconfirmed Hub timeout.
  process.once('SIGTERM',()=>handle.stop({drain:true}))
  console.log(
    `[MindFlow Worker] Started "${handle.workerName}" (${handle.workerId}) -> ${handle.hubUrl}`
  )
}
