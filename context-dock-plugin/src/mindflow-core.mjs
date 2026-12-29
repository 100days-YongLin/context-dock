import {withDeliveryRule} from './prompt-decoder.mjs'
import {localTurn,localSteer,localQueueTurn,localResumeLive} from './local-steer.mjs'
import {checkSpawnParent,spawnInputs} from './direct-spawn.mjs'
import {directSelection,modelCatalog,validateDirectModel} from './direct-models.mjs'
import {directDevice,deviceForChoice,refreshDevice} from './direct-device.mjs'
import {nativeOnly,legacyReadOnly} from './standalone.mjs'
import {runtimeOf,spawnSettings,stopDirect,updateRuntime,userCommand} from './direct-worker.mjs'
import {directAgents,directHistory,isDirectSid} from './direct-runtime.mjs'
import {localNativeCard,answerDirect,configureLocalNode,directDirectory,directNode,newRuntime,sendDirect,validateDirect} from './local-engines.mjs'
import {assertAvailable,claimSession,busy,observeSession,recordDispatchError,sendVerified,recheckSessions} from './delivery.mjs'
import {claimDispatch,graphTransaction} from './mindflow-lock.mjs'
import {serveDelivery,downloadDelivery} from './direct-delivery-files.mjs'
import { isCodexThread, requireManaged, requireCurrentPrompt } from './codex-native.mjs'
import {planDevice} from './local-plan-device.mjs'
import {localReference,checkFirstTurn,localTaskHistory} from './local-handoff.mjs'
import {answerLocalOrca} from './local-question-answer.mjs'
import { handoffBusy, launchPolicy, questionReply, buildHandoff } from './handoff.mjs'
import {createQuestionRelay} from './question-relay.mjs'
import { createBotService, publicBots } from './feishu-bot.mjs'
import { workflows,planTree,taskExecution } from './workflows.mjs'
import { formatPromptWithAttachments, saveIncomingImages, saveIncomingFiles, readChatImageDataUrl } from './images.mjs'
import { readOrcaHistory } from './history.mjs'
import { webReference, contextHeader, nodeIdentityHint, collectRunOutputs } from './context.mjs'
import {mutateParents,detachSubtree,hasParent,dispatchSource,recordSender,shouldQueue,enqueueDispatch} from './parents.mjs'
import {mergePage, mergedDestination, openWorkspace, visibleProjects} from './merge-page.mjs'
import { indexOrca } from './orca-index.mjs'
import { wouldCreateCycle,guardMutation, deployOps, mutateDeployTargets, mutateResources, taskInputs, resolveNodeTeam, teamPromptPrefix, syncLiveModel, fallbackParent, hasLaunchingChild, bindLaunchedSession } from './team.mjs'
import { normalizeDuty, setDeskFlag, tabMutations, addWorkspacePage, clearPageTabs, normalizePagePaths, cleanWorkDirInput, renameTarget, renameOrca } from './labels.mjs'
import { createMessageQueue } from './queue.mjs'
import { applyLayout } from './layout.mjs'
import { DEFAULT_MODELS, configureNewTask, updateEffort, codexCatalog, effortOptions, launchWithEffort } from './subagent.mjs'
import { bindStop, createDispatchRegistry, interruptSession, stopTarget, stopPlan } from './stop.mjs'
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { resolveOrcaBin } from './macos-bridge.mjs'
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

const ORCA_BIN = resolveOrcaBin()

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
  if (args.some(arg=>typeof arg==='string' && isDirectSid(arg.replace(/^orca_session_id:/,'')))) throw Error('直连会话不能通过 Orca 调用')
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
    throw Object.assign(new Error(error?.message || error?.code || 'Orca CLI 调用返回错误'),{
      code:error?.code,orchestrationRequestId:error?.data?.orchestrationRequestId,
      notSent:error?.data?.requestSent===false
    })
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
    Object.assign(cachedCatalog.hosts[0],directDevice())
    return cachedCatalog
  }

  const localHostName = os.hostname().replace(/\.local$/i, '').trim() || '本地 Mac'
  const hosts = [
    {
      id: 'local',
      label: localHostName,
      kind: 'local',
      ...directDevice(),
      orcaAvailable:!nativeOnly && fs.existsSync(ORCA_BIN),
      canRename: !nativeOnly,
      online: true,
      environmentSelector: ''
    }
  ]

  if (nativeOnly) return {hosts,models:[],projects:[]}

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
      if (!nativeOnly && h.kind === 'environment' && seenEnvNames.has(h.name)) continue
      if (!nativeOnly && h.kind === 'environment') {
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
    for (const m of agModelsRes?.models || []) {
      const id = m.id || m.model
      if (!id) continue
      const label = String(m.label || m.name || id).trim()
      modelMap.set(`antigravity::${id}`, { value: `antigravity::${id}`, agent:'antigravity', model:id, label,
        ...effortOptions(m,'antigravity') })
    }
    for (const m of codexCatalog(cxModelsRes?.models)) modelMap.set(m.value,m)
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

    for (const host of hosts.slice(1)) Object.assign(host,modelCatalog())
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

export function readMindflowRaw(vaultDir = getMountedVaultDir()) {
  const root = ensureVault(vaultDir)
  return graphTransaction(root,()=>readGraph(root))
}

function readGraph(root) {
  const file = mindflowFilePath(root)
  const existing = readJsonSafe(file, null)
  if (existing && Array.isArray(existing.pages)) {
    if (normalizePagePaths(existing)) writeJsonAtomic(file, existing)
    return existing
  }
  const seeded = addWorkspacePage(
    { version: 1, pages: [], updatedAt: Date.now() },
    { workDir: '' },
    { uid, title: '默认工作区', host: 'local' }
  )
  configureLocalNode(seeded.pages[0].nodes[0])
  writeJsonAtomic(file, seeded)
  return seeded
}

export function saveMindflowRaw(vaultDir, updater) {
  const root = ensureVault(vaultDir)
  return graphTransaction(root,()=>{
    const cur = readGraph(root)
    const next = typeof updater === 'function' ? updater(cur) : { ...cur, ...updater }
    next.updatedAt = Date.now()
    writeJsonAtomic(mindflowFilePath(root), next)
    return next
  })
}

async function fetchLiveAgentsByHost(hosts) {
  const map = new Map()
  const queries = nativeOnly ? [] : [
    runOrcaJson(['agent', 'list'], { timeoutMs: 4500 })
      .then((r) => ({ hostKey: 'local', agents: r.agents || [] }))
      .catch(() => ({ hostKey: 'local', agents: [] }))
  ]

  for (const h of hosts) {
    if (!nativeOnly && h.kind === 'environment' && h.environmentSelector) {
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
      if (a && a.orcaSessionId && !isCodexThread(a)) {
        map.set(a.orcaSessionId, { ...a, _hostKey: hostKey })
      }
    }
  }
  for (const a of directAgents()) {
    if (isDirectSid(a.orcaSessionId)) map.set(a.orcaSessionId,{...a,runtime:'direct',kind:'chat',_hostKey:'local'})
  }
  return map
}

function requireNativeTask(node) {
  if (nativeOnly && (!node || node.executionTarget || runtimeOf(node)!=='direct')) throw Object.assign(Error(legacyReadOnly),{notSent:true})
}

function readLocalHistory(run,sid,cursor,environment) {
  return isDirectSid(sid) ? directHistory(sid,cursor) : readOrcaHistory(run,sid,cursor,environment,{archiveHost:'local'})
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
async function withLocalSession(root,node,fn) {
  requireNativeTask(node)
  const sid=node.orcaSessionId
  const release=claimSession(root,sid)
  if (!release) throw busy()
  try {
    const state=readMindflowRaw(root)
    assertAvailable(state,sid)
    return await fn()
  } catch (error) {
    recordDispatchError(fn=>saveMindflowRaw(root,fn),sid,error)
    throw error
  } finally { release() }
}

function localQuestions(root) {
  const environment=host=>host?.startsWith('env:')?host.slice(4):''
  if (!questionServices.has(root)) questionServices.set(root,createQuestionRelay({
    dir:path.join(root,'.mindflow-questions'),read:()=>readMindflowRaw(root),
    dispatching:(pageId,nodeId)=>{
      const release=claimDispatch(root,pageId,nodeId)
      release?.()
      return !release
    },
    history:(host,sid)=>readLocalHistory(runOrcaJson,sid,undefined,environment(host)),
    send:(host,page,node,text,steer,questionId)=>withLocalSession(root,node,()=>directNode(node)
      ? (questionId ? answerDirect(node.orcaSessionId,text,questionId) : sendDirect(node,node.workDir || page.workDir,text,{vaultDir:root}))
      : questionId
      ? answerLocalOrca({root,run:runOrcaJson,node,expectedSessionId:node.orcaSessionId,text,questionId,relay:true,
        environment:environment(host) || 'local',read:sid=>readLocalHistory(runOrcaJson,sid,undefined,environment(host))})
      : sendVerified(runOrcaJson,['agent','send','orca_session_id:'+node.orcaSessionId,text,
      ...(steer?['--now']:[]),...(environment(host)?['--environment',environment(host)]:[])],{timeoutMs:18000},node.sessionReviewed))
  }))
  return questionServices.get(root)
}

export async function pollLocalDashboard(root) {
  const raw=readJsonSafe(mindflowFilePath(root),null)
  const pages=raw?.pages || []
  // Without a tab or bot there are no snapshot requests to drive the queue.
  // Use the same guarded scheduler, including fresh owner and session checks.
  if (raw?.deliveryChecks || pages.some(p=>p.nodes.some(n=>!n.planId && !isCodexThread(n) &&
      (!nativeOnly || isDirectSid(n.orcaSessionId)) && !n.queuePaused && !n.sessionBlocked && n.messageQueue?.length &&
      (!n.messageQueue[0].sendError || n.messageQueue.some(q=>q.dispatchedBy && q.deliveryState==='notSent'))))) {
    await getMindflowSnapshot(root)
    return
  }
  return pollLocalQuestions(root,undefined,pages)
}

export async function pollLocalQuestions(root,reply,pages=readJsonSafe(mindflowFilePath(root),null)?.pages || []) {
  const bound=pages.flatMap(page=>page.nodes.filter(n=>n.orcaSessionId && !isCodexThread(n)))
  if (!reply && !bound.some(n=>n.parentId)) return
  const catalog=await discoverOrcaCatalog(false)
  const agents=await fetchLiveAgentsByHost(catalog.hosts)
  const index=await indexOrca(catalog.projects || [],[...agents.values()].filter(a=>a._hostKey==='local'))
  for (const a of index.agents) agents.set(a.orcaSessionId,{...a,_hostKey:'local'})
  const relay=localQuestions(root)
  return reply ? relay.reply(reply,agents) : relay.observe(pages,agents)
}

export async function getMindflowSnapshot(vaultDir = getMountedVaultDir(), { forceCatalog = false,refreshDirect=false,host,notifyBots=true,passive=false } = {}) {
  const root = ensureVault(vaultDir)
  const [vaultSnap, catalog] = await Promise.all([
    Promise.resolve(getFullSnapshot(root)),
    discoverOrcaCatalog(forceCatalog)
  ])
  const catalogOnly=refreshDirect || forceCatalog
  if (catalogOnly && (!host || host==='auto' || host==='local')) Object.assign(catalog.hosts[0],await refreshDevice())
  const liveAgentMap = await fetchLiveAgentsByHost(catalog.hosts)

  const local = [...liveAgentMap.values()].filter(a => a._hostKey === 'local')
  const index = await indexOrca(catalog.projects || [], local)
  for (const agent of index.agents) liveAgentMap.set(agent.orcaSessionId, {...agent,_hostKey:'local'})
  if (catalogOnly || passive) {
    const raw=readJsonSafe(mindflowFilePath(root),null) || {pages:[]}
    return buildLocalSnapshot(root,raw,vaultSnap,catalog,index,liveAgentMap,schedulers.get(root)?.list() || [],false)
  }
  const localPlans=localScheduler(root)
  localPlans.update(catalog,index)
  const raw=saveMindflowRaw(root, (st) => {
    for (const [sid,a] of liveAgentMap) observeSession(st,sid,a)
    for (const p of st.pages || []) {
      for (const n of p.nodes || []) {
        if (!n.orcaSessionId || isCodexThread(n)) continue
        const liveA = liveAgentMap.get(n.orcaSessionId)
        if (!directNode(n)) syncLiveModel(n,liveA?.model,liveA?.effort)
        else if (!n.workDir && liveA?._hostKey==='local' && liveA.cwd) n.workDir=liveA.cwd
        if (liveA?.parentSessionId && !n.parentId && !n.manualRoot && !n.manualParent) {
          const parentNode = p.nodes.find((x) => x.orcaSessionId === liveA.parentSessionId)
          if (parentNode && !wouldCreateCycle(p.nodes, n.id, parentNode.id)) {
            n.parentId = parentNode.id
            n.subagent = true
            delete n.offset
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
      }
    }
    return st
  })
  lastLive.set(root,liveAgentMap)
  if (raw.deliveryChecks) void recheckSessions({read:()=>readMindflowRaw(root),
    save:fn=>saveMindflowRaw(root,fn),agents:liveAgentMap})
  if (notifyBots) void localQuestions(root).observe(raw.pages,liveAgentMap)
  queueMicrotask(() => { void drainLocalMessageQueues(root, liveAgentMap) })
  return buildLocalSnapshot(root,raw,vaultSnap,catalog,index,liveAgentMap,localPlans.list(),notifyBots)
}

function buildLocalSnapshot(root,raw,vaultSnap,catalog,index,liveAgentMap,summaries,notifyBots) {
  const planStates=new Map(summaries.map(p=>[p.id,p.state]))
  let totalRunning = 0

  const enrichedPages = raw.pages.map((page) => {
    let pageRunning = 0
    const enrichedNodes = (page.nodes || []).map((node) => {
      if (node.kind==='resource') return node
      node=localNativeCard(node)
      const live = node.orcaSessionId ? liveAgentMap.get(node.orcaSessionId) : null
      const owner=live?._hostKey || node.sessionHost || node.launchedHost || node.host
      const online=directNode(node) ? !!live : !nativeOnly && catalog.hosts.find(h=>h.id===owner)?.online
      const execution=taskExecution(node,live,planStates,online,localRunningLocks.has(page.id+'::'+node.id))
      const {liveState}=execution
      if (liveState === 'working' || liveState === 'blocked' || liveState === 'waiting') {
        pageRunning++
        totalRunning++
      }

      const steerTurnId=localTurn(node,live)
      return {
        planId:'',...node,steerTurnId,stopTurnId:live?.stopTurnId,
        steerImages:steerTurnId && node.agent==='antigravity' && live.steerImages===true || undefined,
        ...(directNode(node) && {runtime:'direct'}),
        ...(nativeOnly && !directNode(node) && {readOnly:true}),
        sessionHost: node.orcaSessionId ? owner : node.host,
        ...execution,
        pendingQuestionTitle:live?.pendingQuestionTitle || live?.pendingQuestion?.questions?.[0]?.title,hasPendingQuestion:!!live?.hasPendingQuestion,pendingQuestionKey:live?.pendingQuestionKey || '',
        lastAssistantMessage: live?.lastAssistantMessage || node.lastAssistantMessage || '',
        outputs: isCodexThread(node)?node.outputs:collectNodeOutputs(node, vaultSnap)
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
      runtime:isDirectSid(a.orcaSessionId)?'direct':'orca',
      parentSessionId: a.parentSessionId || '',
      orcaSessionId: a.orcaSessionId,
      title: a.title || a.workspace || '未命名对话',
      lastPreview: a.lastAssistantMessage ? String(a.lastAssistantMessage).replace(/\s+/g, ' ').trim().slice(0, 96) : '',
      agent: a.agent || 'antigravity',
      state: a.state || 'done', lastError:a.lastError, failureKey:a.failureKey,
      ...(a.lastErrorCode==='DIRECT_LOCATION_UNSUPPORTED' && {lastErrorCode:a.lastErrorCode}),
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
    catalog: {...catalog,projects:visibleProjects(raw,index.projects).map(p=>({...p,hostId:p.hostId || 'local'}))},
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
export function localDispatchBusy(pageId,node) {
  return localRunningLocks.has(pageId+'::'+node.id) || recentlySent(node)
}
const localDispatches=createDispatchRegistry()

export async function stopMindflowNode(vaultDir,input) {
  const root=ensureVault(vaultDir)
  const node=stopTarget(readMindflowRaw(root),input)
  if (!node.planId) requireNativeTask(node)
  else if (nativeOnly) {
    const plan=readJsonSafe(path.join(root,'plans.json'),null)?.plans?.find(p=>p.id===node.planId)
    if (!plan || plan.steps.some(s=>s.kind!=='human' && s.runtime!=='direct')) throw Error(legacyReadOnly)
  }
  const current=sid=>isDirectSid(sid) && directAgents().find(a=>a.orcaSessionId===sid)
  const fields=bindStop(input,current(node.orcaSessionId))
  localQueue(root).setPaused(input,true)
  localBots(root).suppressTurn(input)
  const interrupt=async(host,payload)=>{
    if (isDirectSid(payload.orcaSessionId)) return stopDirect(localDispatches,{...payload,
      ...(node.planId?bindStop({stopSource:'plan'},current(payload.orcaSessionId)):fields)})
    return interruptSession(runOrcaJson,localDispatches,{
      ...payload,environment:host?.startsWith('env:') ? host.slice(4) : ''
    })
  }
  const result=node.planId ? await stopPlan(localScheduler(root),node.planId,interrupt)
    : await interrupt(node.launchedHost || node.host,{nodeId:node.id,orcaSessionId:node.orcaSessionId})
  return {mode:result.mode,snapshot:await getMindflowSnapshot(root)}
}

const schedulers=new Map()

async function dispatchLocalPlan(root,host,type,payload) {
  if (host!=='local') throw Error('请在本机项目执行派活')
  if (type==='readChat') return readLocalHistory(runOrcaJson,payload.orcaSessionId,payload.cursor)
  const {node,workDir}=payload
  requireNativeTask(node)
  requireManaged(node)
  requireCurrentPrompt(node.prompt)
  if (!fs.existsSync(workDir)) throw Error('计划项目目录不可用')
  const dispatch=localDispatches.begin(node)
  try { return await withLocalSession(root,node,()=>runPlanStep(root,node,workDir,dispatch.signal,payload.requestId)) }
  finally { dispatch.release() }
}

async function runPlanStep(root,node,workDir,signal,requestId) {
  if (runtimeOf(node)==='direct') {
    validateDirectModel(await deviceForChoice(node),node)
    return {...await sendDirect(node,workDir,node.prompt,{signal,requestId,vaultDir:root}),execWorkDir:workDir}
  }
  const options={cwd:workDir,timeoutMs:25000,signal}
  if (node.orcaSessionId) {
    await sendVerified(runOrcaJson,['agent','send','orca_session_id:'+node.orcaSessionId,withDeliveryRule(node.prompt),'--now'],options,node.sessionReviewed)
    return {orcaSessionId:node.orcaSessionId,execWorkDir:workDir}
  }
  const result=await launchWithEffort(runOrcaJson,['agent','launch','--agent',node.agent,'--model',node.model,
    '--worktree','path:'+workDir,'--surface','chat','--prompt',node.prompt],options,node,cachedCatalog?.models)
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
  const engine=workflows({nativeOnly,dataDir:root,write:writeJsonAtomic,dispatch:dispatchLocalPlan.bind(null,root),
    pages:()=>readMindflowRaw(root).pages,worker:id=>id==='local'?target:null,
    onPlanSync:planTree(fn=>saveMindflowRaw(root,fn),localRunningLocks,n=>collectNodeOutputs(n,getFullSnapshot(root))),
    changed:()=>queueMicrotask(schedule)})
  function update(catalog,index) {
    const projects=index.projects.filter(p=>!p.hostId || p.hostId==='local')
    target={...catalog.hosts[0],models:catalog.models,agents:index.agents,projects}
  }
  async function refresh(input) {
    if (!refreshing) refreshing=(async()=>{
      const catalog=await discoverOrcaCatalog()
      const live=await fetchLiveAgentsByHost([])
      update(catalog,await indexOrca(catalog.projects,[...live.values()]))
    })().finally(()=>{refreshing=null})
    await refreshing
    const device=await planDevice(engine,target,input)
    if (device) Object.assign(target,device)
  }
  const scheduler={...engine,update,refresh}
  schedulers.set(root,scheduler)
  schedule()
  return scheduler
}

export async function runLocalMindflowPlan(vaultDir,input) {
  if (nativeOnly && ['save','generate'].includes(input.op) && Array.isArray(input.plan?.steps)) {
    if (input.implementRuntime && input.implementRuntime!=='direct') throw Error(legacyReadOnly)
    const steps=input.plan.steps.map(step=>{
      if (step.kind==='human') return step
      if (step.runtime && step.runtime!=='direct') throw Error(legacyReadOnly)
      return {...step,runtime:'direct',model:step.model || 'codex::default'}
    })
    input={...input,plan:{...input.plan,steps}}
  }
  const scheduler=localScheduler(ensureVault(vaultDir))
  if (!['list','get','chat','save','template'].includes(input.op)) await scheduler.refresh(input)
  return scheduler.action(input)
}

export function localFileRoute(vaultDir,{pageId,nodeId,expectedSessionId}) {
  const page=readJsonSafe(mindflowFilePath(vaultDir),null)?.pages?.find(p=>p.id===pageId)
  const node=page?.nodes.find(n=>n.id===nodeId)
  if (!node) throw Error('找不到任务，请刷新后重新打开文件')
  const workDir=node.workDir || page.workDir || ''
  if (node.planId) {
    const plan=readJsonSafe(path.join(vaultDir,'plans.json'),null)?.plans?.find(p=>p.id===node.planId)
    const step=plan?.steps.find(s=>s.sid && s.sid===expectedSessionId)
    if (!step?.host) throw Error('计划步骤已切换，请刷新')
    return {host:step.host,workDir:step.dir || workDir}
  }
  if ((node.orcaSessionId || '')!==(expectedSessionId || '')) throw Error('会话已切换，请刷新')
  return {host:node.sessionHost || node.launchedHost || node.host || page.projectHost || 'local',workDir}
}

export function downloadMindflowFile(vaultDir,input) {
  return serveDelivery(input,()=>{
    const page=readMindflowRaw(vaultDir).pages.find(p=>p.id===input.pageId)
    const node=page?.nodes.find(n=>n.id===input.nodeId)
    if (!node || !['local','auto'].includes(node.sessionHost || node.launchedHost || node.host || 'local')) return
    return {page,node:{...node,outputs:collectNodeOutputs(node,getFullSnapshot(vaultDir))},host:'local'}
  },payload=>downloadDelivery(payload,vaultDir,null,null,sid=>readLocalHistory(runOrcaJson,sid)))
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
  const options={archiveHost:'local',vaultDir,orcaSessionId:sid,dbPath:isDirectSid(sid)?'':undefined}
  return readChatImageDataUrl(input.path || input.filePath,options)
}

const lastLive=new Map()
const recentlySent=node=>Date.now()-node.localDispatchAt<2500
const localQueues = new Map()
function localQueue(root) {
  if (!localQueues.has(root)) localQueues.set(root,createMessageQueue({
    dir:path.join(root,'.queue-payloads'),queueTurn:localQueueTurn,resumeLive:localResumeLive,read:()=>readMindflowRaw(root),
    save:fn=>saveMindflowRaw(root,fn),send:(input,id)=>runOrSteerMindflowNode(root,input,id)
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
        if (isCodexThread(node) || node.queuePaused || !Array.isArray(node.messageQueue) || node.messageQueue.length === 0) continue
        if (node.planId || (nativeOnly && (!directNode(node) || !isDirectSid(node.orcaSessionId)))) continue
        const lockKey = `${page.id}::${node.id}`
        if (localRunningLocks.has(lockKey) || recentlySent(node)) continue
        const live = node.orcaSessionId ? liveAgentMap.get(node.orcaSessionId) : null
        if (nativeOnly && (!live || node.sessionBlocked || node.recovery || node.executionAttempt ||
            node.pendingQuestion || node.pendingApproval || node.hasPendingQuestion || live.hasPendingQuestion ||
            ['working','waiting','blocked'].includes(live.state))) continue
        if (node.messageQueue.some(item=>item.dispatchedBy) &&
            localQueue(root).reconcile({pageId:page.id,nodeId:node.id},live)) continue
        if (localQueue(root).guardFailure({pageId:page.id,nodeId:node.id},node,live)) continue
        if (live?.hasPendingQuestion || (live && ['working', 'waiting', 'blocked'].includes(live.state))) continue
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
  if (nativeOnly && !['withdraw','remove'].includes(input.op))
    requireNativeTask(readMindflowRaw(root).pages.find(p=>p.id===input.pageId)?.nodes.find(n=>n.id===input.nodeId))
  const withdrawn=await localQueue(root).mutate(input)
  // A merge only edits the FIFO. Do not schedule delivery from its response.
  return { snapshot: await getMindflowSnapshot(root,{passive:input.op==='merge'}), withdrawn }
}

export async function runOrSteerMindflowNode(
  vaultDir = getMountedVaultDir(),
  input,queueId
) {
  const root=ensureVault(vaultDir)
  const {pageId,nodeId}=input
  const release=claimDispatch(root,pageId,nodeId)
  let unlock
  try {
    const raw=readMindflowRaw(root)
    const page=raw.pages.find(p=>p.id===pageId)
    const node=page?.nodes.find(n=>n.id===nodeId)
    if (!node || node.kind==='resource') throw Error('未找到对应任务节点')
    if (!queueId && !input.dispatchedBy && !input.answerQuestion && !input.steer &&
        input.runtime==='direct' && !input.expectedSessionId) Object.assign(node,localNativeCard(node))
    requireNativeTask(node)
    requireManaged(node)
    requireManaged(input)
    if (input.runtime!==undefined && input.runtime!==runtimeOf(node)) throw Error('运行方式已变化，请刷新')
    if (node.planId) throw Error('请在派活步骤中操作')
    checkFirstTurn(node,input)
    const source=dispatchSource(page,node,input.dispatchedBy)
    if (source && input.expectedSessionId!==undefined && input.expectedSessionId!==(node.orcaSessionId || ''))
      throw Error('委派目标会话已切换，请刷新')
    assertAvailable(raw,node.orcaSessionId)
    if (release) unlock=claimSession(root,node.orcaSessionId)
    const live=lastLive.get(root)?.get(node.orcaSessionId)
    if (source && !queueId && !input.steer && shouldQueue(node,live,!unlock || recentlySent(node))) {
      await enqueueDispatch(localQueue(root),input,source)
      return {...await getMindflowSnapshot(root),dispatchQueued:true}
    }
    if (queueId && (!unlock || (!input.steer && recentlySent(node)))) throw Error(handoffBusy)
    if (queueId && !node.messageQueue?.some(q=>q.id===queueId)) throw Error('该排队消息已发送或不存在')
    if (source && live?.hasPendingQuestion) throw Error('请先答复子代理问题')
    if (!unlock) throw busy()
    assertAvailable(readMindflowRaw(root),node.orcaSessionId)
    const steer=localSteer(node,input,queueId)
    if (steer) {
      requireCurrentPrompt(input.promptOverride)
      const dispatch=localDispatches.begin(node)
      try {
        await steer(root,dispatch.signal)
        return await getMindflowSnapshot(root,{passive:true})
      } finally { dispatch.release() }
    }
    const claim=source && localQueue(root).claimDelegation(input,source,queueId)
    if (claim?.replay) return {...await getMindflowSnapshot(root),dispatchReplay:claim.replay}
    try {
      const command=directNode(node) ? userCommand(input) : ''
      const result=await runLocked(root,{...input,command,requestId:claim?.itemId || input.requestId || queueId},source,raw,page,node,claim)
      claim?.finish()
      return result
    } catch (error) {
      claim?.finish(error)
      recordDispatchError(fn=>saveMindflowRaw(root,fn),node.orcaSessionId,error)
      if (!node.orcaSessionId && node.extraParentIds?.length) localQueue(root).setPaused(input,true)
      throw error
    }
  } finally {
    unlock?.()
    release?.()
    const live=lastLive.get(root)
    if (release && live && [...live.values()].some(a=>a.hasPendingQuestion)) {
      void localQuestions(root).observe(readMindflowRaw(root).pages,live)
    }
  }
}

async function runLocked(root,
  { pageId, nodeId, promptOverride = '', images, files, steer = false, forceNewLaunch = false, answerQuestion, expectedSessionId, questionId, requestId, command,subagentLaunch,questionRelay,workflow },source,raw,page,node,claim
) {
  if (images!==undefined && !Array.isArray(images)) throw Error('图片格式不正确')
  if (files!==undefined && !Array.isArray(files)) throw Error('文件格式不正确')
  const hasAttachment = Boolean(images?.length || files?.length)
  if (hasAttachment && node.host && !['auto','local'].includes(node.host)) throw Error('该环境不支持传附件，请选择本机或使用 Hub worker')
  const text = String(promptOverride || (hasAttachment ? '' : node.prompt) || '').trim()
  requireCurrentPrompt(text)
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

  const direct=directNode(node)
  const browserPrompt=source || command || subagentLaunch || questionRelay || workflow?'':promptOverride
  validateDirect(node)
  const dir=node.workDir || page.workDir
  const answer=questionReply(node,{answerQuestion,expectedSessionId})
  const owner=node.sessionHost || node.launchedHost || node.host
  const environmentOf=host=>host?.startsWith('env:') ? host.slice(4) : ''
  if (answer) {
    if (hasAttachment) throw Error('问题答复仅支持文本')
    if (owner && !['local','auto'].includes(owner) && !environmentOf(owner)) throw Error('无法确认提问所属设备，请刷新')
    const receipt=direct ? await answerDirect(expectedSessionId,promptOverride,questionId) : await answerLocalOrca({
      root,run:runOrcaJson,node,expectedSessionId,text:promptOverride,questionId,requestId,signal:dispatch.signal,
      environment:environmentOf(owner) || 'local',read:sid=>readLocalHistory(runOrcaJson,sid,undefined,environmentOf(owner))})
    return {...await getMindflowSnapshot(root,{notifyBots:false}),answerDelivery:receipt.answerDelivery}
  }
  if (direct) validateDirectModel(await deviceForChoice(node),node)
  const taskDir=direct ? directDirectory(dir) : dir
  const envSelector=environmentOf(node.host)
  const {modelChanged,chatHandoff,launching}=launchPolicy({...node,runtime:runtimeOf(node)},{answer,forceNewLaunch,
    crossHost:environmentOf(owner)!==envSelector,models:cachedCatalog?.models})
  const history=chatHandoff ? await buildHandoff(node,runOrcaJson,envSelector,readLocalHistory) : ''
  localBots(root).beginTurn({pageId,nodeId},raw)
  const team = page.nodes.some(c=>hasParent(c,nodeId))
    ? resolveNodeTeam(await getMindflowSnapshot(root),{pageId,nodeId})
    : resolveNodeTeam({...raw,catalog:cachedCatalog},{pageId,nodeId})
  const inputs = taskInputs(page,node)
  const prefix = teamPromptPrefix(team,launching)

  const attachments={vaultDir:root,attachmentDir:direct ? path.join(root,'attachments') : undefined}
  const savedImages=saveIncomingImages(images,attachments)
  const savedFiles=saveIncomingFiles(files,attachments)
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
    claim?.attempt()
    if (direct) {
      await sendDirect(node,taskDir,prefix+instruction,{command,images:savedImages,signal:dispatch.signal,requestId,vaultDir:root,browserPrompt})
    } else {
      const sendArgs = ['agent', 'send', `orca_session_id:${node.orcaSessionId}`, questionRelay?prefix+instruction:withDeliveryRule(prefix+instruction)]
      if (steer) sendArgs.push('--now')
      if (envSelector) sendArgs.push('--environment', envSelector)
      await sendVerified(runOrcaJson,sendArgs,{signal:dispatch.signal,cwd:taskDir,timeoutMs:15000,requestId,
        retry:Boolean(hasAttachment || promptOverride?.trim()) && !node.queuePaused && !node.messageQueue?.length &&
          !questionRelay && !workflow && !subagentLaunch,
        canRetry:()=>{
          const current=readMindflowRaw(root).pages.find(p=>p.id===pageId)?.nodes.find(n=>n.id===nodeId)
          return current && !current.queuePaused && !current.sessionBlocked && !current.messageQueue?.length &&
            !current.queueFailure && !current.readOnly && !current.hasPendingQuestion && !current.pendingApproval &&
            ['orcaSessionId','host','agent','model','queueRevision','sessionReviewed'].every(k=>node[k]===current[k])
        }},node.sessionReviewed)
    }
    assertAvailable(readMindflowRaw(root),node.orcaSessionId)
    if (source) localQuestions(root).arm(node.orcaSessionId)

    saveMindflowRaw(root, (st) => {
      const p = st.pages.find((x) => x.id === pageId)
      const n = p?.nodes.find((x) => x.id === nodeId)
      if (n) {
        recordSender(n,source)
        if (direct && !command) Object.assign(n,{launchedModel:node.model,launchedEffort:node.effort || ''})
        for (const page of st.pages) for (const alias of page.nodes)
          if (alias.orcaSessionId===node.orcaSessionId) alias.localDispatchAt=Date.now()
        n.prompt = text || (savedImages.length && !savedFiles.length ? '［附图］' : '［附件］')
      }
      return st
    })
    return await getMindflowSnapshot(root)
  }

  // 情况 2：首次启动，或在节点里切换了新模型/新机器接力！
  let prevNote = history
  if (node.handoffFrom) {
    prevNote=await localTaskHistory({page,node,vaultDir:root,signal:dispatch.signal,live:()=>lastLive.get(root),
      read:(sid,cursor)=>readLocalHistory(runOrcaJson,sid,cursor),
      latest:()=>readMindflowRaw(root).pages.find(p=>p.id===pageId)})
  }
  if (node.orcaSessionId && modelChanged && !history) {
    prevNote = `本节点前序阶段在 [${node.launchedAgent}/${node.launchedModel || '默认'}] 上的阶段结论：${node.lastAssistantMessage || '请结合当前工作区最新状态继续推进'}`
  }

  const header = contextHeader(resolveInputs(root,inputs), prevNote)
  const defaultTaskPrompt = savedImages.length && !savedFiles.length ? '请查看附图。' : '请查看并处理所附文件。'
  const fullPrompt = formatPromptWithAttachments(`${header}${prefix}【当前节点任务：${node.title}】\n${text || defaultTaskPrompt}\n\n（注：可调用 context_dock MCP 的 get_active_context。${nodeIdentityHint(node,true)}）`,savedImages,savedFiles)

  claim?.attempt()
  const launchRes=direct
    ? await sendDirect(node,taskDir,fullPrompt,{sid:'',command,images:savedImages,signal:dispatch.signal,requestId,vaultDir:root,browserPrompt})
    : await launchLocalOrca(node,taskDir,envSelector,fullPrompt,chatHandoff,dispatch.signal)
  const newSessionId=launchRes.orcaSessionId
  if (newSessionId) {
    if (node.parentId) localQuestions(root).arm(newSessionId)
    syncNodeInputsToVaultSession(root, newSessionId, node.title, taskDir, inputs)
  }

  saveMindflowRaw(root, (st) => {
    const p = st.pages.find((x) => x.id === pageId)
    const n = p?.nodes.find((x) => x.id === nodeId)
    if (n) {
      n.prompt = text || (savedImages.length && !savedFiles.length ? '［附图］' : '［附件］')
      recordSender(n,source)
      n.localDispatchAt=Date.now()
      const first=!node.orcaSessionId && !n.orcaSessionId
      if (nativeOnly && first && direct && !directNode(n)) Object.assign(n,localNativeCard(n))
      bindLaunchedSession(st,p,n,newSessionId)
      if (first) localQueue(root).firstLaunch(n,'local')
      if (node.handoffFrom && newSessionId) delete n.handoffFrom
      if (direct) n.workDir=taskDir
      n.launchedAgent = node.agent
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

async function launchLocalOrca(node,taskDir,envSelector,fullPrompt,chatHandoff,signal) {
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
    launchRes = await launchWithEffort(runOrcaJson,launchArgs, { signal,
      cwd: !envSelector && execWorkDir ? execWorkDir : os.homedir(),
      timeoutMs: 25000
    },node,cachedCatalog?.models)
  } catch (err) {
    if (!envSelector && execWorkDir && /No Orca workspace|not found|selector_not_found/i.test(String(err.message || ''))) {
      await runOrcaJson(['repo', 'add', '--path', execWorkDir, '--kind', 'folder'], {
        cwd: execWorkDir,
        timeoutMs: 6000
      }).catch(() => {})
      launchRes = await launchWithEffort(runOrcaJson,launchArgs, { signal,
        cwd: execWorkDir,
        timeoutMs: 25000
      },node,cachedCatalog?.models)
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
  if (!newSessionId && node.extraParentIds?.length) throw Error('未确认共享任务会话，请核对后再继续')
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

  return {...launchRes,orcaSessionId:newSessionId}
}

export async function spawnLocalMindflowSubagent(
  vaultDir = getMountedVaultDir(),
  input = {}
) {
  const root = ensureVault(vaultDir)
  const prompt = String(input.prompt || '').trim()
  requireCurrentPrompt(prompt)
  if (!prompt) throw new Error('请填写子代理执行指令')

  const cleanDir = (d) => String(d || '').normalize('NFC').replace(/\/+$/, '')
  const reqDir = input.workDir==='/' ? '/' : cleanDir(input.workDir || '')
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

  if (input.runtime==='direct' || isDirectSid(parentSid) || input.parentNodeId)
    Object.assign(catalog.hosts[0],await deviceForChoice(input))
  const liveParent = parentSid ? liveAgentMap.get(parentSid) : null
  const liveParentDir = liveParent
    ? cleanDir(String(liveParent.worktreeId || '').split('::')[1] || liveParent.folderPath || '')
    : ''
  const effectiveDir = reqDir || liveParentDir

  requireManaged(input)
  let resolved

  let targetPageId = ''
  let parentId = '',dispatchedBy
  let childId = ''

  saveMindflowRaw(root, (st) => {
    let page =
      (input.pageId && st.pages.find((p) => p.id === input.pageId)) ||
      (input.parentNodeId && st.pages.find(p=>p.nodes?.some(n=>n.id===input.parentNodeId))) ||
      (parentSid && st.pages.find((p) => p.nodes?.some((n) => n.orcaSessionId === parentSid))) ||
      (effectiveDir && mergedDestination(st,liveParent?._hostKey || input.host || 'local',effectiveDir)) ||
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

    checkSpawnParent(input,page,parentNode,parentSid)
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

    requireManaged(parentNode)
    if (parentNode?.kind==='resource' || (!parentNode && input.parentNodeId)) throw Error('未找到指定主控节点')
    if (!parentNode) parentNode = fallbackParent(page,liveAgentMap,effectiveDir)

    const host = input.host || parentNode?.host || page.projectHost || 'local'
    const runtime=newRuntime(input,parentNode,host)
    resolved=spawnSettings({...input,runtime},parentNode,{models:catalog.models,...catalog.hosts[0]})
    const execDir = effectiveDir || parentNode?.workDir || page.workDir || ''
    const inheritedInputs=spawnInputs({page,parent:parentNode,input,uid,live:liveAgentMap,
      outputs:parentNode?collectNodeOutputs(parentNode,vaultSnap):[]})

    childId = typeof input.childNodeId==='string' && /^node_[a-z0-9_]{6,48}$/i.test(input.childNodeId) ? input.childNodeId : uid('node')
    if (page.nodes.some(n=>n.id===childId)) throw Error('子任务已存在')
    parentId = parentNode?.id || null
    if (parentId) dispatchedBy={nodeId:parentId,sessionId:parentNode.orcaSessionId || ''}
    const childTitle =
      String(input.title || '').trim().slice(0, 100) ||
      `执行 · ${(parentNode?.title || '子代理任务').slice(0, 36)}`

    const newNode = {
      id: childId,runtime,
      parentId,
      subagent: true,
      subagentFromSid: parentNode?.orcaSessionId || parentSid || '',
      workDir: execDir,
      title: childTitle,
      agent: resolved.agent,
      model: resolved.model, effort:resolved.effort || '',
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
    validateDirect(newNode)
    page.nodes.push(configureNewTask(newNode,input,catalog.models,page))
    page.selectedNodeId = childId
    if (st.activePageId === page.id) st.selectedNodeId = childId
    return st
  })

  const snap = await runOrSteerMindflowNode(root, {
    pageId: targetPageId,
    nodeId: childId,dispatchedBy,subagentLaunch:true,runtime:resolved.runtime,requestId:input.requestId,
    promptOverride: prompt,
    forceNewLaunch: true
  })
  const created = snap.pages.find((p) => p.id === targetPageId)?.nodes.find((n) => n.id === childId)
  return {
    ok: true,
    pageId: targetPageId,
    parentNodeId: parentId,
    childNodeId: childId,runtime:created?.runtime || resolved.runtime,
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
  { pageId, nodeId, cursor, expectedSessionId, localDashboard }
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

  if (isCodexThread(node) && !node.orcaSessionId.startsWith('codex-native:')) throw Error('无效的历史绑定')
  if (isCodexThread(node) && (!localDashboard || node.host!=='local')) throw Error('独立 Codex 历史仅限所属本机 Dashboard 只读查看')
  const ownerHost = node.launchedHost || node.host || 'local'
  const envSelector = ownerHost.startsWith('env:') ? ownerHost.slice(4) : ''
  if (expectedSessionId && expectedSessionId!==node.orcaSessionId) throw Error('会话已切换，请刷新')
  const chat=await readLocalHistory(runOrcaJson,node.orcaSessionId,cursor,envSelector)
  if (!cursor && !chat.archived && (chat.sessionOccupied || chat.lastError)) saveMindflowRaw(root,st=>{
    observeSession(st,node.orcaSessionId,chat)
    return st
  })
  return isCodexThread(node)?{...chat,agent:node.agent}:chat
}

export async function focusNativeOrcaSession(
  vaultDir = getMountedVaultDir(),
  { pageId, nodeId }
) {
  if (nativeOnly) throw Object.assign(Error(legacyReadOnly),{notSent:true})
  const root = ensureVault(vaultDir)
  const raw = readMindflowRaw(root)
  const page = raw.pages.find((p) => p.id === pageId)
  const node = page?.nodes?.find((n) => n.id === nodeId)
  if (!page) throw new Error('未找到工作区')

  requireManaged(node)
  if (directNode(node)) throw Error('直连会话请在 MindFlow 中查看')
  const taskDir = node?.workDir || page.workDir
  if (taskDir && fs.existsSync(taskDir)) {
    await runOrcaJson(['worktree', 'activate', '--worktree', `path:${taskDir}`], {
      timeoutMs: 6000
    }).catch(() => {})
  }
  return { ok: true, orcaSessionId: node?.orcaSessionId || '' }
}

export async function mutateMindflowGraph(
  vaultDir = getMountedVaultDir(),
  { op, payload = {} }
) {
  const root = ensureVault(vaultDir)

  requireManaged(payload)
  // A direct session is bound to one local cwd and engine. A picker can be
  // stale or refer to another workspace. Read the binding before graph lock.
  let binding
  if (op==='importSession' && isDirectSid(payload.orcaSessionId)) {
    if (payload.host && payload.host!=='local') throw Error('只能导入本机直连会话')
    const {cwd,agent,model,effort}=await directHistory(payload.orcaSessionId)
    if (!cwd || (payload.agent && payload.agent!==agent)) throw Error('无法核对直连会话目录或引擎，请刷新后重新导入')
    binding={cwd,agent,model,effort}
  }
  if (payload.handoffFrom!==undefined && (op!=='addNode' || payload.runtime!=='direct' || !payload.pageId))
    throw Error('接力仅支持在原工作区新建直连任务')
  if (payload.runtime==='direct' && ['addPage','addNode','updateNode'].includes(op)) await deviceForChoice(payload)
  if (op==='mergePage') {
    // A normal snapshot also discovers children and drains queues. Only read live
    // facts before the synchronous validation and atomic graph replacement.
    const catalog=await discoverOrcaCatalog(true)
    const live=await fetchLiveAgentsByHost(catalog.hosts)
    const index=await indexOrca(catalog.projects || [],[...live.values()].filter(a=>a._hostKey==='local'))
    for (const a of index.agents) live.set(a.orcaSessionId,{...a,_hostKey:'local'})
    const vaultSnap=getFullSnapshot(root)
    const file=mindflowFilePath(root)
    const planFile=path.join(root,'plans.json')
    const plans=schedulers.get(root)?.list() || (fs.existsSync(planFile) ? readJsonSafe(planFile,null)?.plans : [])
    if (!Array.isArray(plans)) throw Error('无法核对计划，已取消合并')
    const state=graphTransaction(root,()=>{
      const state=readJsonSafe(file,null)
      if (!Array.isArray(state?.pages)) throw Error('未找到工作区，请刷新后再试')
      normalizePagePaths(state)
      mergePage(state,payload,{projects:visibleProjects(state,index.projects),live,locks:localRunningLocks,plans})
      state.updatedAt=Date.now()
      writeJsonAtomic(file,state)
      return state
    })
    return buildLocalSnapshot(root,state,vaultSnap,catalog,index,live,plans.length ? localScheduler(root).list() : [],false)
  }
  if (payload.syncOrca === true) {
    if (nativeOnly) throw Error(legacyReadOnly)
    const target = renameTarget(await getMindflowSnapshot(root),op,payload)
    if (isDirectSid(target.id)) throw Error('直连会话不支持同步改名到 Orca')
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
      const count=st.pages.length
      openWorkspace(st,payload,{uid,title,host})
      if (st.pages.length>count) {
        const node=configureLocalNode(st.pages.at(-1).nodes[0],payload)
        if (directNode(node)) directSelection(node,payload,directDevice())
      }
      return st
    }

    if (op === 'removePage') {
      st.pages.find(p=>p.id===payload.pageId)?.nodes.forEach(requireManaged)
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

    guardMutation(page,op,payload)
    if (mutateResources(page,op,payload,uid,(n,previous)=>{
      if (isCodexThread(n)) return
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

    if (['setParent','addParent','removeParent'].includes(op)) {
      mutateParents(page,{...payload,op})
      return st
    }

    if (op === 'addNode') {
      const newId = typeof payload.nodeId==='string' && /^node_[a-z0-9_]{6,48}$/i.test(payload.nodeId) ? payload.nodeId : uid('node')
      const existing=page.nodes.find(n=>n.id===newId)
      if (existing) {
        if (payload.handoffFrom!==undefined) {
          const pin=localReference(page,existing,payload.handoffFrom,lastLive.get(root))
          if (payload.parentId!==pin.nodeId || existing.handoffFrom?.nodeId!==pin.nodeId ||
              existing.handoffFrom.orcaSessionId!==pin.orcaSessionId) throw Error('接力目标已变化，请刷新')
        }
        return st
      }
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
      configureLocalNode(newNode,payload,parent)
      if (payload.handoffFrom!==undefined)
        newNode.handoffFrom=localReference(page,newNode,payload.handoffFrom,lastLive.get(root))
      if (directNode(newNode)) directSelection(newNode,payload,directDevice())
      if (directNode(newNode) && payload.workDir) newNode.workDir=cleanWorkDirInput(payload.workDir)
      page.nodes.push(configureNewTask(newNode,payload,cachedCatalog?.models,page))
      page.selectedNodeId = newId
      if (st.activePageId===page.id) st.selectedNodeId = newId
      return st
    }

    if (op === 'importSession') {
      if (!payload.orcaSessionId) throw Error('请选择有效的 Orca 会话')
      if (payload.parentId && !page.nodes.some(n=>n.id===payload.parentId)) throw Error('未找到上级节点')
      const existing = page.nodes.find(n => n.orcaSessionId === payload.orcaSessionId)
      if (existing) {
        if (payload.editLabel) throw Error('会话已关联，请在任务列表中编辑')
        if (binding) existing.workDir=binding.cwd
        if (typeof payload.duty === 'string') existing.duty = normalizeDuty(payload.duty)
        page.selectedNodeId = existing.id
        if (st.activePageId === page.id) st.selectedNodeId = existing.id
        return st
      }
      const newId = uid('node')
      const direct=isDirectSid(payload.orcaSessionId)
      if (payload.runtime && payload.runtime!==(direct?'direct':'orca')) throw Error('会话与运行方式不匹配')
      const agent = binding?.agent || payload.agent || 'antigravity'
      const model = binding?.model ?? (payload.model || '')
      const host = payload.host || 'local'
      if (page.dismissedSessions) page.dismissedSessions=page.dismissedSessions.filter(sid=>sid!==payload.orcaSessionId)
      const imported={
        runtime:direct?'direct':'orca',
        id: newId,
        parentId: payload.parentId || null,
        workDir: binding?.cwd || payload.workDir || '',
        ...(binding && {effort:binding.effort || '',launchedEffort:binding.effort || ''}),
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
      validateDirect(imported)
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
      if (node.handoffFrom && payload.runtime && payload.runtime!=='direct') throw Error('接力目标必须使用直连引擎')
      if (nativeOnly && payload.runtime==='orca') throw Error(legacyReadOnly)
      updateRuntime(node,payload,localRunningLocks.has(page.id+'::'+node.id))
      if (typeof payload.agent === 'string') node.agent = payload.agent
      if (typeof payload.model === 'string') node.model = payload.model
      if (typeof payload.host === 'string') node.host = payload.host
      if (typeof payload.prompt === 'string') node.prompt = payload.prompt
      validateDirect(node)
      if (directNode(node)) directSelection(node,payload,directDevice())
      else updateEffort(node,payload,cachedCatalog?.models)
      return st
    }

    if (op === 'deleteNode') {
      const toRemove = detachSubtree(page,payload.nodeId)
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
        configureLocalNode(page.nodes.at(-1))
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
      const item = payload.item?.kind==='web' ? {kind:'web',...webReference(payload.item)} : payload.item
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
      if (node.orcaSessionId && !isCodexThread(node)) syncNodeInputsToVaultSession(root,node.orcaSessionId,node.title,node.workDir || page.workDir,taskInputs(page,node),taskInputs(page,node,previous))
      return st
    }

    return st
  })

  return await getMindflowSnapshot(root,{forceCatalog:payload.syncOrca === true})
}
