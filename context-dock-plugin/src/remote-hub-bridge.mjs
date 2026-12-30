import {localQuota,quotaBridgeTimeout} from './direct-quota-rpc.mjs'
import {withDeliveryRule} from './prompt-decoder.mjs'
import {deltaHeader,deltaFormat,packetLimit,InvalidDelta,boundedBody,digest,restoreSnapshot} from './snapshot-delta.mjs'
import {createSnapshotReader} from './ssh-snapshot.mjs'
import {nativeOnly,legacyReadOnly,standaloneInput} from './standalone.mjs'
import {catalogEvents,directDevice,orcaPresence,refreshDevice} from './direct-device.mjs'
import {embeddedProjects} from './embedded-projects.mjs'
import {backgroundBrowserReady} from './direct-browser.mjs'
import {workerJob,runtimeOf,stopDirect} from './direct-worker.mjs'
import {directAgents,directHistory,isDirectSid} from './direct-runtime.mjs'
import {busy,claimSession,sendVerified,verifyDelivery} from './delivery.mjs'
import { isCodexThread, requireManaged, requireCurrentPrompt } from './codex-native.mjs'
import * as canvasFeishu from './feishu-sync.mjs'
import {downloadDelivery} from './direct-delivery-files.mjs'
import { inspectCanvasDoc, saveCanvasFile, saveIncomingImages, saveIncomingFiles, formatPromptWithAttachments, readChatImageDataUrl } from './images.mjs'
import { resolveDroppedFilesLocal, readClipboardFilesLocal, listWorkspaceFilesLocal, readWorkerTaskFile } from './attachments-local.mjs'
import { readOrcaHistory, journalState, querySqliteJson } from './history.mjs'
import {workerLink,heartbeatTelemetry,heartbeatAfterJob} from './direct-worker-link.mjs'
import {workerTransport,answerWorkerQuestion,checkAnswer} from './direct-worker-transport.mjs'
import { buildHandoff } from './handoff.mjs'
import { workerPrompt, collectRunOutputs } from './context.mjs'
import { cleanWorkDirInput, renameOrca } from './labels.mjs'
import { DEFAULT_MODELS, codexCatalog, effortOptions, launchWithEffort } from './subagent.mjs'
import { indexOrca } from './orca-index.mjs'
import { createDispatchRegistry, interruptSession } from './stop.mjs'
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { resolveOrcaBin } from './macos-bridge.mjs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { bindFeishuUrlToContext } from './feishu-sync.mjs'
import {
  compactHome,
  ensureVault,
  expandHome,
  getFullSnapshot,
  getMountedVaultDir,
  syncSessionInputs
} from './vault-core.mjs'

const execFileAsync = promisify(execFile)

const ORCA_BIN = resolveOrcaBin()

function cleanOrcaEnv() {
  const env = { ...process.env }
  delete env.MINDFLOW_WORKER_PROJECTS
  delete env.MINDFLOW_TOKEN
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
  return host || 'Worker'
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
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', {encoding:'utf8',mode:0o600})
  fs.renameSync(tmp, filePath)
}

function formatModelLabel(agent, modelId, displayName) {
  const cleanName = String(displayName || modelId || '').trim()
  if (agent === 'codex') {
    return cleanName.toLowerCase().startsWith('codex') ? cleanName : `Codex · ${cleanName}`
  }
  return cleanName
}

// Shared DEFAULT_MODELS imported from ./subagent.mjs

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
export function hasActiveWorkerJobs() {
  const state=activeConnector?.activity()
  return Boolean(state && (state.executing || state.unacknowledged))
}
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
    tokenConfigured: Boolean(cfg.token),
    workerId: cfg.workerId,
    workerName: cfg.workerName,
    connected: cfg.enabled ? liveBridgeStatus.connected : false,
    localChatPreview:true,
    localChatHistory:true,
    lastError: cfg.enabled ? liveBridgeStatus.error : ''
  }
}

// A Hub can send headers and stall mid-JSON. Aborting fetch alone does not
// reliably settle an already-open body reader, so bound the entire exchange.
async function fetchQuota(url,options) {
  const controller=new AbortController()
  let timer,reader
  const read=async()=>{
    const res=await fetch(url,{...options,signal:controller.signal})
    if (!res.ok || !res.body || controller.signal.aborted) throw Error('额度查询失败')
    reader=res.body.getReader()
    const chunks=[]
    let size=0
    for (;;) {
      const {done,value}=await reader.read()
      if (done) break
      size+=value.byteLength
      if (size>65536) throw Error('额度响应过大')
      chunks.push(value)
    }
    const data=JSON.parse(Buffer.concat(chunks,size).toString('utf8'))
    if (data?.ok!==true) throw Error('额度查询失败')
    return data.output
  }
  const deadline=new Promise((_,reject)=>{
    timer=setTimeout(()=>reject(Error('额度查询超时')),quotaBridgeTimeout)
  })
  try { return await Promise.race([read(),deadline]) }
  finally {
    clearTimeout(timer)
    void reader?.cancel().catch(()=>{})
    controller.abort()
  }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 8000, controller = new AbortController()) {
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...options, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

async function runOrcaJson(args, { cwd, signal, timeoutMs = 15000 } = {}) {
  if (signal?.aborted) throw Error('已取消派发')
  if (nativeOnly) throw Object.assign(Error(legacyReadOnly),{notSent:true})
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
    throw Object.assign(new Error(error?.message || error?.code || 'Orca CLI 返回错误'),{
      code:error?.code,orchestrationRequestId:error?.data?.orchestrationRequestId,
      notSent:error?.data?.requestSent===false
    })
  }
  return parsed.result ?? parsed
}

function connectorKey(cfg,vaultDir) {
  return JSON.stringify([cfg.hubUrl,cfg.token,cfg.workerId,cfg.workerName,vaultDir,process.env.MINDFLOW_WORKER_PROJECTS || ''])
}

function createEmbeddedConnector(cfg, vaultDir) {
  const key=connectorKey(cfg,vaultDir)
  let projects
  let stopped = false
  let selectionAck = []
  let seededPagesSent = false
  const telemetry=heartbeatTelemetry()
  const desktopKey=crypto.randomUUID()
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
              ...effortOptions(m,'antigravity'),
              label: formatModelLabel('antigravity', id, m.label || m.name || id)
            })
          }
        }
        for (const m of codexCatalog(cxRes?.models)) map.set(m.value,m)
        dynamicModels = [...map.values()]
        modelsFetchedAt = now
      } catch {}
    }

    const repoRes = await runOrcaJson(['repo', 'list'], { timeoutMs: 5500 }).catch(() => ({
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

  async function resolveExecutableWorkDir(requestedWorkDir) {
    const expanded = expandHome(cleanWorkDirInput(requestedWorkDir))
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
      // Failure to read the vault is not an authoritative empty shelf.
      return { outputsBySession: {} }
    }
  }

  function syncInputsToVault(sid,node,dir) {
    syncSessionInputs(vaultDir,sid,node.title,dir,node.inputs,node.previousInputs)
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
      return await launchWithEffort(runOrcaJson, buildArgs(), { signal, cwd: targetWorkDir, timeoutMs: 25000 },node,catalogCache.models)
    } catch (err) {
      if (!node.planExecution && targetWorkDir && /No Orca workspace|not found|selector_not_found/i.test(String(err.message || ''))) {
        await runOrcaJson(['repo', 'add', '--path', targetWorkDir, '--kind', 'folder'], {
          cwd: targetWorkDir,
          timeoutMs: 6000
        }).catch(() => {})
        return await launchWithEffort(runOrcaJson, buildArgs(), { signal, cwd: targetWorkDir, timeoutMs: 25000 },node,catalogCache.models)
      }
      throw err
    }
  }

  const transport=workerTransport({hubUrl:cfg.hubUrl,workerId:cfg.workerId,headers:headers,stopped:()=>stopped,execute:executeJob})
  async function executeJob(job) {
    const { jobId, payload = {} } = job
    let type=job.type
    let result = null
    let ok = true
    let error = ''
    let dispatch,release

    try {
      if (type==='getQuota') {
        const result=await localQuota()
        return transport.reply(job,{ok:true,result})
      }
      type=workerJob(job)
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
        result=await projects.capture(payload)
      } else if (type==='verifyDelivery') {
        result=await verifyDelivery(payload)
      } else if (type==='refreshDirectCatalog') {
        result=await refreshDevice()
        if (link.pending) await link.pending
      } else if (type === 'renameOrca') {
        result = await renameOrca(runOrcaJson, payload)
        catalogCache.fetchedAt = 0
      } else if (type==='stopNode') {
        result=isDirectSid(payload.orcaSessionId) ? await stopDirect(dispatches,payload)
          : await interruptSession(runOrcaJson,dispatches,payload)
        // A heartbeat already on the wire may still contain pre-stop state.
        if (link.pending) await link.pending
        await sendHeartbeat()
      } else if (type==='runNode' && runtimeOf(payload.node)==='direct') {
        result=await projects.run(payload,{workerId:cfg.workerId,sync:syncInputsToVault,
          signal:dispatch.signal,jobId,vaultDir})
      } else if (type==='runNode' && payload.answerQuestion) {
        result=await answerWorkerQuestion(vaultDir,runOrcaJson,payload,dispatch.signal)
        result.workerId=cfg.workerId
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

        if (node.workDir && !fs.existsSync(expandHome(workDir))) {
          throw Error('原会话工作目录不可用，请检查工作树或执行设备')
        }
        const { workDir: execDir, remapped } = await resolveExecutableWorkDir(workDir)

        if (payload.workflow && remapped) throw Error('计划目录发生变化，请核对设备与项目')
        if (node.orcaSessionId && !modelChanged && !forceNewLaunch) {
          if (!payload.questionRelay) syncInputsToVault(node.orcaSessionId, node, execDir)
          const sendArgs = ['agent', 'send', `orca_session_id:${node.orcaSessionId}`, payload.questionRelay?instruction:withDeliveryRule(instruction)]
          if (payload.steer || payload.workflow) sendArgs.push('--now')
          await sendVerified(runOrcaJson,sendArgs,{signal:dispatch.signal,cwd:execDir,timeoutMs:18000,
            requestId:payload.requestId,forwardRetry:true,retryStamp:payload.retryStamp},payload.sessionReviewed)
          result = {
            orcaSessionId: node.orcaSessionId,
            workerId: cfg.workerId,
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
          if (sid) syncInputsToVault(sid, node, execDir)
          result = {
            orcaSessionId: sid,
            workerId: cfg.workerId,
            mode: 'launched',
            launchedEffort: launchRes?.launchedEffort ?? '',
            execWorkDir: execDir,
            remappedWorkDir: remapped
          }
        }
      } else if (type === 'saveCanvasFile') {
        result = saveCanvasFile(payload.file,{vaultDir})
      } else if (type === 'inspectFeishuResource') {
        result = await inspectCanvasDoc(payload.url,canvasFeishu)
      } else if (type === 'resolveDroppedFiles') {
        result=await resolveDroppedFilesLocal(payload)
      } else if (type === 'readClipboardFiles') {
        result = await readClipboardFilesLocal({ hintText: payload.hintText || '' })
      } else if (type === 'listWorkspaceFiles') {
        const { workDir: execDir } = await resolveExecutableWorkDir(payload.workDir || '')
        result = await listWorkspaceFilesLocal({ workDir: execDir })
      } else if (type === 'downloadTaskFile') {
        result=await downloadDelivery(payload,vaultDir,cfg.workerId,cfg.token,
          sid=>isDirectSid(sid)?directHistory(sid):readOrcaHistory(runOrcaJson,sid))
      } else if (sessionJobs.has(type)) {
        result = await runSessionJob(type,payload,vaultDir,cfg.workerId)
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
      if (err.notSent || err.sessionBlockReason || err.deliveryProof) result={
        notSent:err.notSent===true,failureKey:err.failureKey,sessionBusy:err.sessionBusy,
        proofFailure:err.proofFailure,deliveryProof:err.deliveryProof,retryStamp:err.retryStamp
      }
    } finally { dispatch?.release(); release?.() }

    await transport.reply(job,{ok,result,error})
    if (heartbeatAfterJob(type) && !['stopNode','refreshDirectCatalog','verifyDelivery'].includes(type)) void sendHeartbeat()
  }

  const onCatalog=async()=>{
    if (link.pending) await link.pending
    if (!stopped) void sendHeartbeat()
  }
  const link=workerLink({
    heartbeat:pushHeartbeat,transport,
    hubUrl:cfg.hubUrl,workerId:cfg.workerId,
    headers:()=>({...headers(),...(nativeOnly && {'x-mindflow-native-worker':'1'})}),
    unregistered(){telemetry.reset()},
    failed(error) {
      telemetry.reset(error)
      if (routes?.key===key && ['HTTP 401','HTTP 403'].includes(error)) routes.at=0
      liveBridgeStatus={connected:false,error}
    }
  })
  function sendHeartbeat() {
    return projects?link.send():initialPromise
  }

  async function pushHeartbeat(receive) {
    if (stopped) return
    const [cat, agentRes] = await Promise.all([
      nativeOnly ? {projects:[],models:[]} : collectCatalog(),
      nativeOnly ? {agents:[],offline:true} : orcaPresence(runOrcaJson,!seededPagesSent)
    ])
    const index = nativeOnly ? {agents:[],projects:[]} : await indexOrca(cat.projects, agentRes.agents || [])
    const vaultTel=seededPagesSent && telemetry.deferred()?{}:collectVaultTelemetry()
    if (stopped) return
    const snapshot=telemetry.sample(vaultTel,seededPagesSent)
    const agents=index.agents.filter(a=>!isCodexThread(a) && !isDirectSid(a.orcaSessionId)).concat(directAgents())
    const device=directDevice()
    const data=await receive({
      method:'POST',
      headers: {...headers(),'x-mindflow-desktop':desktopKey},
      body: JSON.stringify({
        workerId: cfg.workerId,
        label: cfg.workerName,
        activity:transport.activity(),
        selectionAck,
        capabilities: { getQuota:true, directCommands:true, refreshDirect:true, ...device, ...projects.capabilities, nativeOnly,
          backgroundBrowser:!!device.directEngines.codex && backgroundBrowserReady(), orcaAvailable:!agentRes.offline, chatHandoff:!nativeOnly, taskHandoff:true, pasteImages:true, pasteFiles:true,steerAttachments:true, rename: !nativeOnly, managedInputs: true,
          feishuSync: true
        },
        agents,
        models: cat.models,
        projects: projects.catalog(index.projects),
        ...snapshot.fields,
        seedPages: !seededPagesSent ? vaultTel.seedPages : undefined
      })
    })
    if (stopped) return
    projects.observe(data.projectSync,agents)
    snapshot.ack()
    if (vaultTel.shelf) seededPagesSent = true
    liveBridgeStatus = { connected: true, error: '' }
    transport.flush()
    selectionAck = []
    for (const change of data.selections || []) {
      if (nativeOnly && !isDirectSid(change.sid)) continue
      try {
        syncInputsToVault(change.sid,change,change.workDir)
        selectionAck.push(change.revision)
      } catch {
        // Leave this revision unacknowledged. Other jobs must still be delivered.
        console.warn('MindFlow 资料未能写入，将在下次心跳重试')
      }
    }
    if (Array.isArray(data.jobs)) {
      for (const job of data.jobs) void transport.accept(job)
    }
  }

  const initialPromise=embeddedProjects({cfg,headers,runOrcaJson,config:process.env.MINDFLOW_WORKER_PROJECTS})
    .then(async loaded=>{
      if (stopped) return loaded.close()
      projects=loaded
      catalogEvents.addEventListener('ready',onCatalog,{once:true})
      await link.start()
    },()=>{
      if (!stopped) liveBridgeStatus={connected:false,error:'请检查内嵌 Worker 项目配置及安装文件'}
    })

  return {
    key,
    initialPromise,desktopKey,activity:transport.activity,
    triggerHeartbeat: sendHeartbeat,
    stop() {
      catalogEvents.removeEventListener('ready',onCatalog)
      stopped = true
      projects?.close()
      link.stop()
    }
  }
}

export function stopEmbeddedRemoteWorker() {
  privateSnapshots.close()
  invalidateSnapshot()
  if (activeConnector) {
    activeConnector.stop()
    activeConnector = null
  }
  liveBridgeStatus = { connected: false, error: '' }
}

export async function triggerEmbeddedHeartbeat(vaultDir = getMountedVaultDir()) {
  const cfg = readRemoteHubConfig(vaultDir)
  if (!cfg.enabled || !cfg.hubUrl) return
  if (activeConnector?.key!==connectorKey(cfg,vaultDir)) {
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
  const desiredKey = connectorKey(cfg,vaultDir)
  if (activeConnector && activeConnector.key === desiredKey) {
    await activeConnector.initialPromise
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
  // Omission retains the saved credential only at the exact saved endpoint.
  const sameHub = Boolean(hubUrl && hubUrl === prev.hubUrl)
  const token = typeof payload.token === 'string' ? payload.token.trim() : sameHub ? prev.token : ''
  if (!sameHub && token && token === prev.token) throw Error('Hub 地址已改变，请填写新 Hub 的访问密钥')
  const workerName =
    typeof payload.workerName === 'string' && payload.workerName.trim()
      ? payload.workerName.trim()
      : prev.workerName
  const workerId =
    typeof payload.workerId === 'string' && payload.workerId.trim()
      ? slugifyHost(payload.workerId)
      : prev.hubUrl ? prev.workerId : slugifyHost(workerName)
  const enabled =
    typeof payload.enabled === 'boolean' ? Boolean(payload.enabled && hubUrl) : Boolean(hubUrl)

  if (enabled) {
    let url
    try { url = new URL(hubUrl) } catch { throw Error('Hub 地址无效') }
    if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw Error('请单独填写 Hub 地址和访问密钥')
    }
  }
  if (enabled && hubUrl && !payload.skipVerify) {
    let healthRes
    try {
      healthRes = await fetchWithTimeout(`${hubUrl}/api/health`, { method: 'GET', redirect: 'error' }, 6000)
    } catch (err) {
      throw new Error(
        `无法连通远端 Hub (${hubUrl})，请确认服务已启动且端口已放通 (${err instanceof Error ? err.message : err})`
      )
    }
    if (!healthRes.ok) {
      throw new Error(`远端 Hub 响应异常 (HTTP ${healthRes.status})`)
    }
    const headers = { 'Content-Type': 'application/json' }
    if (token) headers.Authorization = `Bearer ${token}`
    const authRes = await fetchWithTimeout(
      `${hubUrl}/api/request`,
      {
        method: 'POST', redirect: 'error',
        headers,
        body: JSON.stringify({ name: 'mindflow.getHubConfig', input: {} })
      },
      6000
    )
    if (authRes.status === 401 || authRes.status === 403) {
      throw new Error('访问密钥 (MINDFLOW_TOKEN) 验证失败，请检查 Token 是否一致')
    }
    if (!authRes.ok) throw Error(`远端 Hub 验证失败 (HTTP ${authRes.status})`)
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

const sessionJobs = new Set(['readChat','readTaskFile','readImage','focusNative'])
async function runSessionJob(type,payload,vaultDir,archiveHost) {
  const {orcaSessionId:sid,cursor}=payload
  const history=id=>isDirectSid(id)?directHistory(id,cursor):readOrcaHistory(runOrcaJson,id,cursor,'',type==='readChat'?{archiveHost}:{})
  if (type==='readChat') return history(sid)
  if (type==='focusNative') { requireManaged(payload); workerJob({type,payload}) }
  if (type==='readImage') return readChatImageDataUrl(payload.path,{archiveHost,vaultDir,orcaSessionId:sid,dbPath:isDirectSid(sid)?'':undefined})
  if (type==='readTaskFile') return readWorkerTaskFile(payload,history)
  const expanded=expandHome(cleanWorkDirInput(payload.workDir))
  if (!expanded || !fs.existsSync(expanded)) return {ok:true,activatedWorkDir:''}
  await runOrcaJson(['worktree','activate','--worktree',`path:${expanded}`],{timeoutMs:6000})
  return {ok:true,activatedWorkDir:expanded}
}

// Only retain routing metadata from a trusted Hub response, never file roots from UI input.
let routes
function rememberRoutes(scope,snapshot,key) {
  const nodes=new Map(), agents=new Map(), bindings=new Set(), conflicts=new Set()
  for (const page of snapshot.pages) for (const node of page.nodes || []) {
    const previous=nodes.get(JSON.stringify([page.id,node.id]))
    if (previous || bindings.has(node.orcaSessionId)) conflicts.add(node.orcaSessionId)
    bindings.add(node.orcaSessionId)
    nodes.set(JSON.stringify([page.id,node.id]),{
      historyConflict:!!(node.kind==='resource' || node.readOnly || node.executionPending ||
        node.launchedAgent && node.launchedAgent!==node.agent),
      blocked:!!(node.executionPending || node.sessionBlocked || node.readOnly || node.messageQueue?.length ||
        node.hasPendingQuestion || node.busy || node.steerTurnId || node.stopTurnId ||
        node.launchedAgent && node.launchedAgent!==node.agent),
      owners:[node.host,node.launchedHost,node.workDirHost,node.workDir?'':page.projectHost],
      state:node.liveState,
      direct:node.runtime==='direct',agent:node.agent,sid:node.orcaSessionId,host:node.sessionHost || node.host,
      workDir:node.workDir || page.workDir || '',plan:!!node.planId
    })
  }
  for (const {orcaSessionId,host,state,updatedAt,agent,runtime,busy,hasPendingQuestion,workDir} of snapshot.orcaSessions || []) {
    if (agents.has(orcaSessionId)) conflicts.add(orcaSessionId)
    agents.set(orcaSessionId,{host,state,updatedAt,agent,runtime,busy,hasPendingQuestion,workDir})
  }
  routes={scope,nodes,agents,conflicts,key,at:Date.now()}
}

// A preview never replaces the Hub read (archive links, approvals and progress).
// The client cannot choose a local SID without both matching Hub bindings.
async function localChatPreview(input,cfg,vaultDir) {
  const miss={preview:false}
  const known=routes, key=connectorKey(cfg,vaultDir)
  const sid=input.expectedSessionId,age=Date.now()-known?.at
  if (!isDirectSid(sid) || known?.key!==key || age<0 || age>15000 ||
      activeConnector?.key!==key || !liveBridgeStatus.connected || input.cursor) return miss
  const route=known.nodes.get(JSON.stringify([input.pageId,input.nodeId]))
  if (!route?.direct || route.plan || route.sid!==sid || route.host!==cfg.workerId ||
      input.sessionHost!==cfg.workerId || known.agents.get(sid)?.host!==cfg.workerId) return miss
  try {
    const chat=await directHistory(sid,undefined,vaultDir,{readOnly:true})
    if (routes!==known || activeConnector?.key!==key || chat.agent!==route.agent) return miss
    const {entries,epoch,updatedAt,orcaSessionId,cursor}=chat
    return {preview:true,entries,epoch,updatedAt,orcaSessionId,cursor}
  } catch { return miss }
}

// Native file operations must stay on the owner recorded by the Hub. A stale
// menu or a caller-supplied local host must not override a remote binding.
export function bridgedFileDirectory(vaultDir,cfg,{pageId,nodeId,expectedSessionId}) {
  const scope=JSON.stringify([vaultDir,cfg.hubUrl,cfg.workerId])
  const route=routes?.scope===scope && routes.nodes.get(JSON.stringify([pageId,nodeId]))
  if (!route || (!route.plan && (route.sid || '')!==(expectedSessionId || ''))) {
    throw Error('任务或会话已切换，请刷新后重新打开文件')
  }
  const agent=routes.agents.get(expectedSessionId)
  if ((route.plan ? agent?.host : route.host)!==cfg.workerId || (agent?.host && agent.host!==cfg.workerId)) {
    throw Error('仅可在文件所属设备打开')
  }
  return route.workDir
}

export function localCodexRoute(vault,cfg,{pageId,nodeId,expectedSessionId:sid,sessionHost}) {
  const key=connectorKey(cfg,vault),age=Date.now()-routes?.at
  if (!cfg.token || routes?.key!==key || age<0 || age>15000 || activeConnector?.key!==key ||
      !liveBridgeStatus.connected || sessionHost!==cfg.workerId || routes.conflicts.has(sid)) return
  const node=routes.nodes.get(JSON.stringify([pageId,nodeId])), live=routes.agents.get(sid)
  if (!node?.direct || node.plan || node.blocked || node.sid!==sid || node.agent!=='codex' ||
      node.host!==sessionHost || node.owners.some(h=>h && h!==sessionHost) ||
      live?.host!==sessionHost || live.agent!=='codex' || live.runtime!=='direct' ||
      live.busy || live.hasPendingQuestion || node.state!==live.state) return
  return {state:node.state,workDir:node.workDir,sessionDir:live.workDir}
}

// This path consumes only the last authenticated route. Reading the disk
// never extends trust, refreshes a connector or recovers an abandoned lease.
async function localChatHistory(input,cfg,vault) {
  const miss={local:false}
  if (!input || typeof input!=='object' || Array.isArray(input) ||
      Object.keys(input).some(k=>!['pageId','nodeId','expectedSessionId','sessionHost','cursor'].includes(k)) ||
      !['pageId','nodeId','sessionHost'].every(k=>typeof input[k]==='string' && input[k].trim() && input[k].length<=256) ||
      !isDirectSid(input.expectedSessionId)) return miss
  const {pageId,nodeId,expectedSessionId:sid,sessionHost,cursor}=input
  if (cursor!=null && (typeof cursor!=='object' || Array.isArray(cursor) || Object.keys(cursor).length!==2 ||
      typeof cursor.epoch!=='string' || !cursor.epoch || !Number.isSafeInteger(cursor.before) || cursor.before<1)) return miss
  const known=routes,key=connectorKey(cfg,vault)
  function current(config) {
    const age=Date.now()-known?.at
    return config.enabled && config.token && config.hubUrl && getMountedVaultDir()===vault &&
      connectorKey(config,vault)===key && activeConnector?.key===key && routes===known &&
      known?.key===key && known.at>0 && age>=0 && age<=(liveBridgeStatus.connected?15000:300000)
  }
  if (!current(cfg) || sessionHost!==cfg.workerId || ['auto','local'].includes(sessionHost) ||
      known.conflicts.has(sid)) return miss
  const route=known.nodes.get(JSON.stringify([pageId,nodeId])),live=known.agents.get(sid)
  if (!route?.direct || route.plan || route.historyConflict || route.sid!==sid ||
      !['codex','antigravity'].includes(route.agent) || route.host!==sessionHost ||
      route.owners.some(h=>h && h!==sessionHost) || live?.host!==sessionHost ||
      live.runtime!=='direct' || live.agent!==route.agent) return miss
  function directory(dir) {
    if (!path.isAbsolute(dir) || !fs.statSync(dir).isDirectory()) throw Error()
    return fs.realpathSync(dir)
  }
  try {
    const cwd=directory(route.workDir)
    if (directory(live.workDir)!==cwd) return miss
    const chat=await directHistory(sid,cursor,vault,{readOnly:true})
    if (!current(readRemoteHubConfig(vault)) || chat.agent!==route.agent ||
        chat.orcaSessionId!==sid || directory(chat.cwd)!==cwd) return miss
    // Keep the native command catalog and model selection on every page.
    // Never spread the runtime summary (approval keys and stop tokens).
    const {entries,epoch,updatedAt,orcaSessionId,agent,state,commands,commandsKnown}=chat
    const label=value=>typeof value==='string' && value.length<=512 && !/[\x00-\x1f\x7f]/.test(value)?value:''
    return {local:true,entries,epoch,updatedAt,orcaSessionId,cursor:chat.cursor,agent,state,
      runtime:'direct',commands,commandsKnown,model:label(chat.model),
      actualModel:label(chat.actualModel),effort:label(chat.effort)}
  } catch { return miss }
}

async function tryLocalSession(type,input,cfg,vaultDir,scope,localDashboard) {
  if (process.env.ORCA_PLUGIN_CHECK || process.env.CONTEXT_DOCK_DISABLE_ORCA_DB==='1') return null
  const known=routes?.scope===scope ? routes : null
  const route=known?.nodes.get(JSON.stringify([input.pageId,input.nodeId]))
  const sid=input.expectedSessionId || input.orcaSessionId || route?.sid
  if (isDirectSid(sid)) return null
  if (isCodexThread({agent:route?.agent,orcaSessionId:route?.sid})) {
    if (type!=='readChat' || !localDashboard || route.host!==cfg.workerId) throw Error('独立 Codex 历史仅限所属本机 Dashboard 只读查看')
    if (sid!==route.sid) throw Error('会话已切换，请刷新')
    if (!sid) return {orcaSessionId:'',entries:[],state:'idle'}
    if (!sid.startsWith('codex-native:')) throw Error('无效的历史绑定')
    return {...await readOrcaHistory(runOrcaJson,sid,input.cursor),agent:route.agent}
  }
  if (typeof sid!=='string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(sid)) return null
  // Plan step membership is checked by the Hub. Never guess after a relay or host change.
  if (route && (route.plan || route.sid!==sid)) return null
  const agent=known?.agents.get(sid)
  const owners=[route?.host,agent?.host,input.sessionHost || input.host].filter(Boolean)
  if (!owners.length || owners.some(host=>host!==cfg.workerId)) return null
  const root=process.env.ORCA_USER_DATA_PATH || path.join(os.homedir(),'Library/Application Support/orca')
  const db=path.join(root,'agent-session-domain.db')
  if (!fs.existsSync(db)) return null
  const needWorkspace=!route && ['focusNative','readTaskFile'].includes(type)
  const column=needWorkspace?'workspace_id':'session_id'
  const [local]=await querySqliteJson(db,`SELECT ${column} FROM journal_chat_state WHERE session_id='${sid}' LIMIT 1`).catch(()=>[])
  if (!local) return null
  const workDir=route?.workDir ?? (local.workspace_id?.split('::')[1] || '')
  const result=await runSessionJob(type,{
    orcaSessionId:sid,workDir,cursor:input.cursor,path:input.path || input.filePath,filePath:input.filePath
  },vaultDir,cfg.workerId)
  if (type==='focusNative') return {...result,workerId:cfg.workerId,workerLabel:cfg.workerName,orcaSessionId:sid}
  if (result.journal && agent) result.state=journalState(agent,result.journal,result.pendingQuestion)
  return result
}

// The Dashboard can lose a receipt after Hub already dispatched a turn.
// Only a TCP connect refusal proves no bytes of this POST reached Hub.
function refusedBeforeSend(cause) {
  if (cause instanceof AggregateError) return cause.errors.length>0 && cause.errors.every(refusedBeforeSend)
  return cause?.code==='ECONNREFUSED' && cause.syscall==='connect'
}

async function postChat(url,options,queued,merge=false) {
  // One deadline includes upload, the 65s Hub job and snapshot download.
  // A refused connection may reconnect once, never reset the original deadline.
  const signal=AbortSignal.timeout(105000)
  const unknown=reason=>merge ? Error(reason+'，合并结果未确认，请刷新待发列表后核对') :
    Error(reason+'，发送结果未确认。请先核对'+(queued?'待发队列和':'')+'原会话，避免重复发送')
  let res
  for (let attempt=0;attempt<2;attempt++) {
    try {
      res=await fetch(url,{...options,signal})
      break
    } catch (error) {
      if (merge || !refusedBeforeSend(error.cause)) {
        throw unknown(signal.aborted || error.name==='AbortError' ? '等待 Hub 回执超时' : '与 Hub 的连接中断')
      }
      if (attempt || signal.aborted) throw Error('Hub 拒绝连接，消息未发送。请确认 Hub 已恢复后再试')
      await new Promise(resolve=>setTimeout(resolve,500))
    }
  }
  const parsed=await res.json().catch(()=>null)
  if (res.status===413) throw Error('Hub 或代理拒绝了过大的请求（HTTP 413），消息未发送，请减小附件后再试')
  if (parsed?.ok===false && parsed.error) throw Error(parsed.error)
  // Gateways may reject before dispatch with a plain text or HTML body.
  // A timeout or upstream failure still cannot establish non-delivery.
  if ([400,401,403,404,405,415,422,429].includes(res.status)) {
    const hint=[401,403].includes(res.status) ? '请检查 Hub 访问权限和密钥' :
      res.status===429 ? '请求过于频繁，请稍后再试' : '请检查 Hub 地址和请求参数'
    throw Error('Hub 或代理拒绝请求（HTTP '+res.status+'），消息未发送。'+hint)
  }
  if (signal.aborted) throw unknown('等待 Hub 回执超时')
  if (!res.ok || parsed?.ok!==true || !Array.isArray((queued?parsed.output?.snapshot:parsed.output)?.pages)) {
    throw unknown('Hub 回执异常（HTTP '+res.status+'）')
  }
  return parsed.output
}

// One in-memory copy of the wire envelope, never a mutable graph or the
// Dashboard decoration. Every hit still requires a new authenticated Hub RPC.
const snapshotHeader='X-MindFlow-Snapshot'
const privateSnapshots=createSnapshotReader()
let snapshotMemo, snapshotEpoch=0
function invalidateSnapshot() {
  if (routes) routes.at=0
  snapshotMemo=undefined
  snapshotEpoch++
}

function beginSnapshot(scope,cfg,workerHub,headers) {
  const key=crypto.createHash('sha256').update(JSON.stringify([scope,cfg.token,Boolean(workerHub)])).digest('hex')
  if (snapshotMemo?.key!==key) snapshotMemo=undefined
  const prior=snapshotMemo
  headers[snapshotHeader]=prior?.version || 'v1'
  const delta=Boolean(cfg.token) && (!prior || prior.bytes.length<=8*1024*1024)
  if (delta) headers[deltaHeader]=deltaFormat
  return {key,prior,delta,epoch:++snapshotEpoch}
}

async function readSnapshotResponse(res,request) {
  const version=res.headers?.get?.(snapshotHeader)
  if (res.status===204) {
    const prior=request.prior
    if (!prior || version!==prior.version || snapshotMemo!==prior) {
      if (request.epoch===snapshotEpoch) invalidateSnapshot()
      throw Error('Hub 快照版本不匹配，请刷新')
    }
    return JSON.parse(prior.bytes)
  }
  const format=res.headers?.get?.(deltaHeader)
  if (!res.ok || (!version && !format && !res.body)) {
    if (request.epoch===snapshotEpoch) snapshotMemo=undefined
    return res.json().catch(()=>null)
  }
  const patch=format!=null
  const data=await boundedBody(res.body,patch?packetLimit:32*1024*1024)
  if (patch && (!request.delta || format!==deltaFormat || !request.prior || snapshotMemo!==request.prior))
    throw new InvalidDelta()
  const bytes=patch?restoreSnapshot(data,request.prior,version):data
  if (!patch && version!=null && digest(bytes)!==version) throw Error('Hub 快照摘要不匹配')
  const parsed=JSON.parse(bytes)
  const valid=parsed?.ok===true && Array.isArray(parsed.output?.pages)
  if (patch && !valid) throw new InvalidDelta()
  if (request.epoch===snapshotEpoch)
    snapshotMemo=version && valid?{key:request.key,version,bytes}:undefined
  return parsed
}

export async function callRemoteHubIfEnabled(vaultDir, actionName, input = {}, {clientOnly=false,localDashboard=false,workerHub}={}) {
  if (actionName==='mindflow.readLocalChat') {
    if (localDashboard!==true || clientOnly || workerHub)
      throw Object.assign(Error('本机历史请求禁止转发'),{statusCode:403})
    return localChatHistory(input,readRemoteHubConfig(vaultDir),vaultDir)
  }
  if (actionName==='mindflow.getLocalQuota')
    throw Object.assign(Error('本机额度请求禁止转发'),{statusCode:403})
  if (actionName==='mindflow.openCodexThread') throw Error('仅限本机 Dashboard 打开 Codex')
  // MCP and mobile clients may also have a pinned Hub route. Only the
  // same-origin desktop handler can request an account quota through it.
  if (actionName==='mindflow.getQuota' && (localDashboard!==true || !clientOnly || !workerHub?.token))
    throw Object.assign(Error('仅限本机 Dashboard 查询额度'),{statusCode:403})
  const cfg = workerHub || readRemoteHubConfig(vaultDir)
  if (actionName==='mindflow.readChat' && input?.localPreview===true) {
    if (!cfg.enabled || !cfg.hubUrl || localDashboard!==true || clientOnly || workerHub) return {preview:false}
    return localChatPreview(input,cfg,vaultDir)
  }
  if (!cfg.enabled || !cfg.hubUrl) return null
  const scope=JSON.stringify([vaultDir,cfg.hubUrl,cfg.workerId])
  if (nativeOnly) {
    input=standaloneInput(actionName,input)
    // A default is a routing preference, never the identity of this connector.
    if (actionName==='mindflow.spawnSubagent' ||
        (actionName==='mindflow.mutate' && ['addPage','addNode'].includes(input.op))) {
      const nested=actionName==='mindflow.mutate' && input.payload
      const args=nested || input
      if (!args.host || ['local','auto'].includes(args.host)) {
        const host=process.env.MINDFLOW_DEFAULT_WORKER || 'macbook-pro'
        input=nested?{...input,payload:{...args,host}}:{...args,host}
      }
    }
  }
  const type=actionName.startsWith('mindflow.') && actionName.slice('mindflow.'.length)
  if (!workerHub && sessionJobs.has(type)) {
    const local=await tryLocalSession(type,input,cfg,vaultDir,scope,localDashboard)
    if (local) return local
  }
  // Starting a Worker here can trigger a heartbeat and drain the edited queue.
  const merge=type==='queue' && input?.op==='merge'
  if (!merge && !clientOnly && !activeConnector) {
    void syncEmbeddedRemoteWorker(vaultDir)
  }

  const headers = { 'Content-Type': 'application/json' }
  if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`
  if (localDashboard && type==='readChat' &&
      activeConnector?.key===connectorKey(cfg,vaultDir)) {
    headers['x-mindflow-desktop']=activeConnector.desktopKey
  }
  const url=cfg.hubUrl+'/api/request'
  // Node fetch otherwise omits Brotli on plain HTTP links to a private Hub.
  if (type==='getSnapshot') headers['Accept-Encoding']='br, gzip'
  const conditional=type==='getSnapshot' && input && !Array.isArray(input) &&
    typeof input==='object' && Object.getPrototypeOf(input)===Object.prototype && !Reflect.ownKeys(input).length
  if (!conditional && type!=='getQuota' && !sessionJobs.has(type)) invalidateSnapshot()
  const request=conditional && beginSnapshot(scope,cfg,workerHub,headers)
  const epoch=snapshotEpoch
  const options={method:'POST',headers,redirect:'error',body:JSON.stringify({name:actionName,input})}
  if (type==='getQuota') return fetchQuota(url,options)
  let out
  if (type==='runNode' || type==='queue') {
    out=await postChat(url,options,type==='queue',merge)
  } else {
    const timeoutMs = type==='replyChildQuestion' ? 90000 : (type==='getSnapshot' && (input.forceCatalog || input.refreshDirect)) || ['mindflow.sendBotNotification','mindflow.testBotTarget','mindflow.inspectFeishuResource','mindflow.createCanvasFileNode','mindflow.stopNode','mindflow.spawnSubagent'].includes(actionName) ? 35000 : 12000
    // The header timer ends as soon as fetch resolves. A stalled snapshot
    // body must also stop before the Dashboard's 16s refresh deadline.
    const controller=new AbortController()
    const timer=type==='getSnapshot' && setTimeout(()=>controller.abort(),Math.max(15000,timeoutMs))
    let res,parsed
    try {
      try {
        if (request && localDashboard===true && !clientOnly && !workerHub)
          res=await privateSnapshots.read(cfg,headers[snapshotHeader],request.delta)
        res??=await fetchWithTimeout(url,options,timeoutMs,controller)
        parsed=request ? await readSnapshotResponse(res,request) : await res.json().catch(()=>null)
      } catch (error) {
        // Never replay a mutation, denial, stale scope, or invalid 204.
        if (!request?.delta || controller.signal.aborted || request.epoch!==snapshotEpoch ||
            (!(error instanceof InvalidDelta) && res?.status!==200)) throw error
        snapshotMemo=undefined
        const full={...headers,[snapshotHeader]:'v1'}
        delete full[deltaHeader]
        res=await fetchWithTimeout(url,{...options,headers:full},timeoutMs,controller)
        parsed=await readSnapshotResponse(res,{...request,delta:false,prior:undefined})
      }
      if (controller.signal.aborted) throw Error('Hub 快照响应超时')
    } finally {
      if (timer) clearTimeout(timer)
    }
    if (!workerHub && (res.status===401 || res.status===403) && routes?.key===connectorKey(cfg,vaultDir))
      routes.at=0
    if (!res.ok || !parsed || parsed.ok===false) throw Error(parsed?.error || 'Hub 请求失败 (HTTP '+res.status+')')
    out=parsed.output
    if (type==='getSnapshot' && !Array.isArray(out?.pages)) throw Error('Hub 快照不完整')
  }
  // Null means local mode to the router, never a safe retry after a remote launch.
  if (actionName==='mindflow.spawnSubagent' && (out?.ok===false || typeof out?.childNodeId!=='string' || !out.childNodeId.trim())) {
    throw Error('远端子代理派发结果未确认，请先核对画布，避免重复派发')
  }
  if ((actionName==='mindflow.replyChildQuestion' && (!out || out.questionId!==input.questionId || out.orcaSessionId!==input.expectedSessionId)) ||
      (actionName==='mindflow.runNode' && input.answerQuestion && !Array.isArray(out?.pages))) {
    throw Error('远端答复结果未知，请核对原会话，避免重复发送')
  }
  if (actionName==='mindflow.sendBotNotification' && out?.status!=='sent') {
    throw Error('远端发送结果未知，请先查看群消息，避免重复发送')
  }
  if (workerHub) return out
  const snapshot=out?.snapshot || out
  if (epoch===snapshotEpoch && Array.isArray(snapshot?.pages)) rememberRoutes(scope,snapshot,connectorKey(cfg,vaultDir))
  if (out?.snapshot?.pages) Object.assign(out.snapshot,{hubMode:'remote-bridged',hubConfig:getHubConfig(vaultDir)})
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
