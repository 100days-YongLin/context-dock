#!/usr/bin/env node
import {currentAgents,pruneProgress,progressFor,observeProgress,dispatchedProgress,observeChatProgress} from './hub-progress.mjs'
import {hubAccess,executionPayload,taskScope} from './hub-access.mjs'
import {directMessageBinding,freshHeartbeat,isWorkerOnline,openPoll,hubRouting,sessionDir,directBinding,workerActivity,reportedActivity} from './hub-worker-routing.mjs'
import {hubNativePolicy} from './hub-native-policy.mjs'
import {validModelId} from './direct-catalog.mjs'
import {hubQuota} from './direct-quota-rpc.mjs'
import {hubManageTask} from './hub-manage-task.mjs'
import {hubExecution} from './hub-execution.mjs'
import {nativeProjectCatalog} from './hub-project-catalog.mjs'
import {hubProjects} from './hub-projects.mjs'
import {spawnHubTask} from './hub-spawn.mjs'
import {directSelection,modelCatalog} from './direct-models.mjs'
import {hubDispatch,observeSession,assertAvailable,busy,recheckSessions} from './delivery.mjs'
import { isCodexThread, requireManaged, requireCurrentPrompt } from './codex-native.mjs'
import { launchOptions, launchPolicy, questionReply, resolveSessionOwnerHost } from './handoff.mjs'
import {mutateParents,detachSubtree,dispatchSource,recordSender,shouldQueue,dispatchQueueInput} from './parents.mjs'
import {mergePage, openWorkspace, visibleProjects} from './merge-page.mjs'
import { legacyHandoffs } from './legacy-handoff.mjs'
import { hubQuestionRelay, dispatchQuestionAnswer } from './question-relay.mjs'
import { hubResponses } from './hub-response.mjs'
import {serveDelivery} from './direct-delivery-files.mjs'
import { canHaveQuestion, journalState } from './history.mjs'
import { bindStop, stopTarget, stopPlan } from './stop.mjs'
import {attachFeishuInbox} from './feishu-inbox.mjs'
import { createBotService, publicBots } from './feishu-bot.mjs'
import {mobileRequest,phoneImages} from './direct-mobile-images.mjs'
import { canvasAction, validateIncomingImages, validateIncomingFiles } from './images.mjs'
import { workflows,planTree,taskExecution } from './workflows.mjs'
import { webReference, compactInputs, cleanNodeOutputs } from './context.mjs'
/**
 * MindFlow Standalone Hub Server (24/7 Ubuntu / Cloud / Home Server)
 * Zero external npm dependencies — runs on any standard Node.js >= 18 on Ubuntu/macOS.
 */
import { wouldCreateCycle,guardMutation, resourceOps, deployOps, mutateDeployTargets, mutateResources, taskInputs, resolveNodeTeam, teamPromptPrefix, syncLiveModel, hasLaunchingChild, bindLaunchedSession } from './team.mjs'
import { normalizeDuty, setDeskFlag, tabMutations, clearPageTabs, normalizePagePaths, renameTarget } from './labels.mjs'
import {hubSteer,turnGuard} from './hub-steer.mjs'
import { createMessageQueue } from './queue.mjs'
import { applyLayout } from './layout.mjs'
import { DEFAULT_MODELS, configureNewTask, updateEffort } from './subagent.mjs'
import {agentSignature,capabilities,isDirectSid,preserveProjectGroups,receiveHeartbeat,runtimeOf,
  taskSettings,updateRuntime,userCommand,wireJob} from './direct-worker.mjs'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_HTML_PATH = path.resolve(__dirname, '../context-dock-plugin/src/editor.html')
const BUNDLED_HTML_PATH = path.join(__dirname, 'public', 'index.html')
// Starts after upload. Allow the worker to receive attachments, run the CLI,
// verify the journal and return its receipt before the 105s Dashboard deadline.
const CHAT_JOB_MS = 65000
const MAX_BODY_BYTES = 36 * 1024 * 1024

function publicQueueNode(node) {
  const items=node.messageQueue
  if (!Array.isArray(items) || !items.some(q=>q?.accessLimit!==undefined)) return node
  return {...node,messageQueue:items.map(q=>{
    if (q?.accessLimit===undefined) return q
    const {accessLimit,...item}=q
    return item
  })}
}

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
  adminToken = process.env.MINDFLOW_ADMIN_TOKEN || '',
  nativeOnly = process.env.MINDFLOW_NATIVE_ONLY==='1',
  defaultWorker = process.env.MINDFLOW_DEFAULT_WORKER || 'macbook-pro',
  requireNativeWorker = process.env.MINDFLOW_REQUIRE_NATIVE_WORKER==='1',
  botFetch = globalThis.fetch, botSettleMs = 3500, feishuChannelFactory,
  htmlPath = fs.existsSync(BUNDLED_HTML_PATH) ? BUNDLED_HTML_PATH : DEFAULT_HTML_PATH
} = {}) {
  fs.mkdirSync(dataDir, { recursive: true })
  const policy=hubNativePolicy(nativeOnly,defaultWorker)
  const strictWorker=nativeOnly && requireNativeWorker
  function rejectLegacyWorker(res) {
    res.writeHead(409,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'})
    res.end(JSON.stringify({ok:false,error:'此 Hub 仅接受原生 Worker，请先完成设备切换'}))
  }
  const stateFile = path.join(dataDir, 'hub-state.json')

  function normalizeLoadedState(st,persist) {
    let dirty = normalizePagePaths(st)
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
    if (dirty && persist) {
      try {
        writeJsonAtomic(stateFile, st)
      } catch {}
    }
    return st
  }

  function readState(persist=true) {
    const fallback = {
      version: 2,
      activePageId: 'page_default',
      selectedNodeId: 'node_root_1',
      feishuRootFolder: null,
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
              ...(nativeOnly && {runtime:'direct',agent:'codex',model:'default',host:defaultWorker}),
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
    return normalizeLoadedState(merged,persist)
  }

  function saveState(updater,afterWrite) {
    const cur = readState(false)
    const next = typeof updater === 'function' ? updater(cur) : { ...cur, ...updater }
    pruneProgress(next)
    next.shelf = rebuildMergedShelf(next)
    next.updatedAt = Date.now()
    writeJsonAtomic(stateFile, next)
    try { afterWrite?.() } finally { inbox?.sync() }
    return next
  }

  let inbox
  const botFile=path.join(dataDir,'bot-secrets.json')
  const bots=createBotService({file:botFile,read:readState,save:saveState,changed:broadcastChanged,fetcher:botFetch,settleMs:botSettleMs})

  // Live worker registry: workerId -> { id, label, lastSeenAt, hasFeishuSync, agents, models, projects, queue, pollRes }
  const workers = new Map()
  const dispatchJobToWorker=hubDispatch({read:readState,save:saveState,dispatch:submitJob,changed:broadcastChanged,
    guardRetry:(...args)=>routing.guardRetry(...args)})
  const questions=hubQuestionRelay(dataDir,readState,dispatchJobToWorker,
    (pageId,nodeId)=>runningNodeLocks.has(pageId+'::'+nodeId))
  // Per-connector proof, never included in persisted worker metadata or snapshots.
  const desktopKeys=new WeakMap()
  function desktopOwner(req,host) {
    const worker=workers.get(host)
    const key=desktopKeys.get(worker)
    return key && isWorkerOnline(worker) && req.headers['x-mindflow-desktop']===key ? host : undefined
  }
  const pendingJobs = new Map()
  const runningNodeLocks = new Set()
  const messageQueue=createMessageQueue({hub:true,queueTurn:(...args)=>steering.queueTurn(...args),
    resumeLive:(node,pageId)=>{
      if (runningNodeLocks.has(pageId+'::'+node.id) || dispatchJobToWorker.busy(node.orcaSessionId)) throw busy()
      return routing.queueSession(node,true,{resumeOnly:true})?.live
    },
    queueLimited:(page,node,host)=>runtimeOf(node)==='direct' &&
      access.queueLimited(page,node,host || node.host || page.projectHost),
    dir:path.join(dataDir,'queue-payloads'),read:readState,save:saveState,send:executeNodeRun,changed:broadcastChanged
  })
  const browserSseClients = new Set()

  function pickAutoWorker({ preferFeishu = false } = {}) {
    if (nativeOnly) return taskWorker(defaultWorker)
    const onlineList = [...workers.values()].filter(isWorkerOnline)
    if (onlineList.length === 0) return null
    if (preferFeishu) {
      const feishuCapable = onlineList.find((w) => w.hasFeishuSync)
      if (feishuCapable) return feishuCapable
    }
    return onlineList[0]
  }

  const access=hubAccess({dataDir,write:writeJsonAtomic,authToken,adminToken,fresh:freshHeartbeat,
    known:id=>workers.has(id) || Object.hasOwn(readState(false).knownWorkers || {},id)})
  const projects=hubProjects({nativeOnly,dataDir,dispatch:dispatchJobToWorker,secrets:[authToken,adminToken].filter(Boolean),read:readState,save:saveState,workers,fresh:freshHeartbeat,changed:broadcastChanged})
  const execution=hubExecution({nativeOnly,defaultWorker,workers,cancelQueuedRun:(...args)=>routing.cancelQueuedRun(...args),read:readState,save:saveState,projects,access,online:isWorkerOnline,
    fresh:freshHeartbeat,changed:broadcastChanged,dispatch:dispatchJobToWorker,
    locked:(pageId,n)=>runningNodeLocks.has(pageId+'::'+n.id) || dispatchJobToWorker.busy(n.orcaSessionId)})
  const tasks=hubManageTask({workers,fresh:freshHeartbeat,access,policy,uid,save:saveState,changed:broadcastChanged,buildSnapshot})
  const routing=hubRouting({nativeOnly,guardWire:policy.wire,restrict:execution.restrict,workers,online:isWorkerOnline,read:readState,dispatch:dispatchJobToWorker,pendingJobs,submit:submitJob,freshHeartbeat,catalogChanged:pushCatalog})
  const steering=hubSteer({workers,fresh:freshHeartbeat,owner:routing.owner,queueSession:routing.queueSession,read:readState})
  function submitJob(workerId, type, payload, timeoutMs = 28000, strict=false, refreshed=false) {
    policy.before(type,payload)
    if (nativeOnly && type==='stopNode' && !payload.orcaSessionId) payload={...payload,node:{runtime:'direct'}}
    if (nativeOnly) workerId=policy.host(workerId)
    if (type==='runNode') {
      requireManaged(payload.node)
      requireCurrentPrompt(payload.node.prompt)
    }
    let target = workerId && workerId !== 'auto' ? workers.get(workerId) : null
    if (!target && (!workerId || workerId === 'auto')) {
      target = pickAutoWorker({ preferFeishu: type === 'bindFeishuUrl' })
    }
    if (nativeOnly && type==='runNode') policy.requireOnline(isWorkerOnline(target) && freshHeartbeat(target),workerId)
    if (!target || !isWorkerOnline(target)) {
      const knownLabel = readState().knownWorkers?.[workerId]?.label || target?.label || workerId
      return Promise.reject(
        Object.assign(Error(`目标算力机器「${knownLabel}」当前离线，请确认该机器已开机或切换至其他在线机器`),{notSent:true})
      )
    }

    if (type==='runNode' && payload.answerQuestion) {
      routing.owner(payload.expectedSessionId,target.id)
      timeoutMs=CHAT_JOB_MS
    }
    routing.checkQueue(payload,target)
    const warm=type==='runNode' && !refreshed && routing.warm(target,payload)
    if (warm) return warm.then(()=>submitJob(target.id,type,payload,timeoutMs,strict,true))
    const groupRun=inbox?.guard(target.id,type,payload)
    const jobId = uid('job')
    if (type==='runNode') payload=executionPayload(payload)
    const job = ['feishuTurnResult','feishuRunnerOnly'].includes(type) ? {jobId,type,payload} : wireJob({jobId,type,payload},target)
    policy.wire(job)
    execution.restrict(job,target)
    if (groupRun) access.restrict(job,target,true)

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingJobs.delete(jobId)
        // An unclaimed job must never run after the caller has seen a timeout.
        const index = target.queue.findIndex((queued) => queued.jobId === jobId)
        if (index >= 0) target.queue.splice(index, 1)
        else {
          reject(Object.assign(Error(`「${target.label}」已领取任务，结果尚未确认。请先检查会话，避免重复派发。`),{code:'HUB_CLAIM_TIMEOUT'}))
          return
        }
        reject(Object.assign(Error(`算力机器「${target.label}」响应超时 (${Math.round(timeoutMs / 1000)}s)`),{notSent:true}))
      }, timeoutMs)

      pendingJobs.set(jobId, { resolve, reject, timer, label:target.label, type, target,steer:job.type==='direct:steer',
        directMessage:directMessageBinding(type,payload),
        launch:type==='runNode' && payload[taskScope]?.fresh && payload.node.runtime==='direct' && !payload.node.orcaSessionId
          ? {agent:payload.node.agent,effort:payload.node.effort,workDir:payload.workDir} : undefined,
        directRun:type==='runNode' && job.type!==type, expectedWorker:(strict || job.type!==type) && target.id })

      if (target.pollRes) {
        const res = target.pollRes
        target.pollRes = null
        if (openPoll(res)) {
          const noReplay=['runNode','feishuInbox','feishuRunnerOnly'].includes(type)
          let requeued = false
          const rescueIfAborted = () => {
            if (noReplay || requeued || res.writableFinished || !pendingJobs.has(jobId)) return
            requeued = true
            if (!target.queue.some((q) => q.jobId === jobId)) target.queue.unshift(job)
          }
          const detach=()=>{res.off('error',rescueIfAborted);res.off('close',rescueIfAborted)}
          res.once('error',rescueIfAborted).once('close',rescueIfAborted)
          try { return workerReply(res,{jobs:[job]},detach) }
          catch {
            detach()
            if (noReplay) return // The socket may already have delivered the job.
          }
        }
      }
      target.queue.push(job)
    })
  }

  function collectLiveSessionMap() { return liveSessionsFor() }

  function liveSessionsFor(sid) {
    const liveSessionMap = new Map()
    for (const [wid, live] of workers.entries()) {
      if (!isWorkerOnline(live)) continue
      for (const a of live.agents || []) {
        if (a?.orcaSessionId && (!sid || a.orcaSessionId===sid)) {
          liveSessionMap.set(a.orcaSessionId, { ...a, _workerId: wid })
        }
      }
    }
    return liveSessionMap
  }

  // Different plans may both have an s1. Keep each in-flight direct receipt
  // until a concurrent stop can target its exact session.
  const planDispatches=new Map()
  async function dispatchPlan(host,type,payload,timeout) {
    const result=dispatchJobToWorker(host,type,payload,timeout)
    if (type!=='runNode' || payload.node.runtime!=='direct') return result
    const key=payload.planId+':'+payload.node.id
    planDispatches.set(key,result)
    try { return await result } finally { planDispatches.delete(key) }
  }
  const plans=workflows({nativeOnly,onPlanSync:planTree(saveState,runningNodeLocks,n=>cleanNodeOutputs(n.outputs)),dataDir,write:writeJsonAtomic,dispatch:dispatchPlan,
    worker:id=>freshHeartbeat(workers.get(id)) ? workers.get(id) : null,
    pages:()=>readState().pages,changed:()=>queueMicrotask(broadcastChanged)})
  // Heartbeats replace agent objects. Only reuse the two text-derived
  // fields, and check the exact message in case of an in-place update.
  const previews=new WeakMap()
  function sessionPreview(a) {
    const text=a.lastAssistantMessage
    if (!text) return {messageVersion:'',lastPreview:''}
    const cached=previews.get(a)
    if (cached?.text===text) return cached.fields
    const fields={
      messageVersion:crypto.createHash('sha256').update(text).digest('hex').slice(0,16),
      lastPreview:String(text).replace(/\s+/g,' ').trim().slice(0,96)
    }
    previews.set(a,{text,fields})
    return fields
  }

  function buildSnapshot(raw=readState()) {
    const taskBindings=tasks.bindings(raw)
    const hosts = []
    const allProjects = []
    const seenProj = new Set()
    const modelMap = new Map((nativeOnly?[]:DEFAULT_MODELS).map((m) => [m.value, m]))

    const liveSessionMap = new Map()
    const sessions = []
    const knownMeta = raw.knownWorkers || {}
    const allWorkerIds = new Set([...Object.keys(knownMeta), ...workers.keys()])

    if (nativeOnly) allWorkerIds.add(defaultWorker)
    for (const wid of allWorkerIds) {
      const live = workers.get(wid)
      const online = isWorkerOnline(live)
      const label = live?.label || knownMeta[wid]?.label || wid
      hosts.push({
        id: wid,
        label,
        online,
        ...access.view(live),
        directEngines: capabilities(online && live.directEngines),...modelCatalog(online && live),
        orcaAvailable: !nativeOnly && online && live.orcaAvailable!==false,
        managedInputs: online && Boolean(live?.managedInputs),
        canRename: !nativeOnly && online && Boolean(live?.canRename),
        modelKeys: (live?.models || []).map(m=>m?.value).filter(Boolean),
        kind: 'worker'
      })

      if (live || knownMeta[wid]?.projects) {
        for (const m of live?.models || []) {
          if (m?.value) modelMap.set(m.value, {...modelMap.get(m.value),...m})
        }
        const saved=knownMeta[wid]?.projects || []
        const nativeCatalog=nativeOnly || knownMeta[wid]?.nativeCatalog
        const catalog=nativeCatalog
          ? nativeProjectCatalog(live?.projects,saved,raw,wid)
          : live?.projects?.length ? live.projects : saved
        const current=nativeCatalog && new Set(live?.projects?.map(p=>p?.workDir))
        for (const p of catalog) {
          const pk = `${wid}::${p.workDir}`
          if (p?.workDir && !seenProj.has(pk)) {
            seenProj.add(pk)
            allProjects.push({
              ...p,
              displayWorkDir: p.displayWorkDir || compactRemoteHome(p.workDir),
              hostId: wid,
              hostLabel: label,
              hostOnline: online && (!nativeCatalog || current.has(p.workDir))
            })
          }
        }
      }
      // 仅在线机器的实时会话才计入活跃运行态，杜绝笔记本合盖后残留僵尸 working 状态
      if (live && online) {
        for (const a of live.agents || []) {
          if (a?.orcaSessionId) {
            const enriched = { ...a, _workerId: wid, _workerLabel: label }
            liveSessionMap.set(a.orcaSessionId, enriched)
            sessions.push({agent:a,host:wid,hostLabel:label})
          }
        }
      }
    }

    if (hosts.length === 0) {
      hosts.push({
        id: 'auto',
        label: '等待算力机器接入…',
        online: false,
        kind: 'placeholder',directEngines:capabilities(),...modelCatalog()
      })
    }

    if (nativeOnly) hosts.sort((a,b)=>Number(b.id===defaultWorker)-Number(a.id===defaultWorker))
    const firstOnlineHostId = nativeOnly ? defaultWorker : hosts.find((h) => h.online)?.id || hosts[0]?.id || 'auto'

    const summaries=plans.list()
    const planStates=new Map(summaries.map(p=>[p.id,p.state]))
    let totalRunning = 0
    const pages = raw.pages.map((p) => {
      let pageRunning = 0
      const nodes = (p.nodes || []).map((row) => {
        // Strip Hub-only queue policy before any snapshot branch, including
        // imported resource rows. Claims still read the original stored item.
        const n=policy.empty(publicQueueNode(row))
        if (n.kind==='resource') return n
        const ownerHost = resolveSessionOwnerHost(n, liveSessionMap)
        const ownerHostEntry = hosts.find((h) => h.id === ownerHost)
        const live = n.orcaSessionId ? liveSessionMap.get(n.orcaSessionId) : null

        const lastProgress=progressFor(raw,n)
        const missing=!live && ['working','waiting','blocked'].includes(lastProgress?.state)
        const status=taskExecution(n,live,planStates,missing?false:ownerHostEntry?.online,dispatchHosts.has(p.id+'::'+n.id))
        const {liveState}=status
        if (liveState === 'working' || liveState === 'blocked' || liveState === 'waiting') {
          pageRunning++
          totalRunning++
        }

        // 已绑定会话的节点保留其真实指定机器，未绑定且为 auto 的新节点才默认指向首台在线机器
        let effectiveHost = n.host
        if (!isCodexThread(n) && (!effectiveHost || effectiveHost === 'auto' || effectiveHost === 'local')) {
          effectiveHost =
            n.orcaSessionId && ownerHost && ownerHost !== 'auto' && ownerHost !== 'local'
              ? ownerHost
              : firstOnlineHostId
        }

        const steer=steering.proof(n)
        return {
          planId:'',...execution.publicNode(n,raw,p),...tasks.capabilities(p,n,taskBindings),runtime:runtimeOf(n), outputs:cleanNodeOutputs(n.outputs),
          launchOptions: {...launchOptions(p,n,ownerHost,workers.get(effectiveHost),isWorkerOnline),...(runtimeOf(n)==='direct' && {modelMissing:false})},
          host: effectiveHost,
          sessionHost: n.orcaSessionId ? ownerHost : effectiveHost,
          stopTurnId:isDirectSid(n.orcaSessionId)?live?.stopTurnId:undefined,
          steerTurnId:steer?.turn,steerAttachments:steer?.worker.steerAttachments,steerImages:steer?.steerImages || undefined,
          ...status,...(lastProgress && {lastProgress}),
          pendingQuestionTitle:live?.pendingQuestionTitle,hasPendingQuestion:!!live?.hasPendingQuestion,pendingQuestionKey:live?.pendingQuestionKey || '',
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
    const orcaSessions = sessions
      .filter(({agent:a}) => !a.repoHidden || boundIds.has(a.orcaSessionId))
      .sort((a,b) => (b.agent.updatedAt || 0) - (a.agent.updatedAt || 0))
      .map(({agent:a,host,hostLabel}) => ({
        ...sessionPreview(a),
        kind: a.kind,
        parentSessionId: a.parentSessionId || '',
        worktreeId: a.worktreeId || '',
        workDir: sessionDir(a),
        workspace: a.workspace || '',
        updatedAt: a.updatedAt || 0, lastActivityAt:a.lastActivityAt || 0,
        orcaSessionId: a.orcaSessionId,runtime:runtimeOf(a),
        title: a.title || a.workspace || '未命名会话',
        agent: a.agent || 'antigravity',
        model: a.model || '',
        effort: a.effort || '',
        state: a.state || 'done', lastError:a.lastError, failureKey:a.failureKey,
        hasPendingQuestion:!!a.hasPendingQuestion,pendingQuestionKey:a.pendingQuestionKey || '',
        repo: a.repo || '',
        host,hostLabel
      }))

    return {
      ...(nativeOnly && {nativeOnly,defaultWorker}),
      hubMode: 'standalone', hubHostname:os.hostname(),
      plans:summaries,
      desk: raw.desk || {},
      tabLabels: raw.tabLabels || {},
      tabOrders: raw.tabOrders || {},
      botTargets: publicBots(raw),feishuInboxAvailable:Boolean(inbox),
      deployTargets: raw.deployTargets || [],
      customGroups: raw.customGroups || [],
      tabGroups: raw.tabGroups || {},
      activePageId: raw.activePageId || pages[0]?.id || '',
      selectedNodeId: raw.selectedNodeId || '',
      totalRunning,
      feishuRootFolder: raw.feishuRootFolder,
      catalog: {
        hosts,
        models: [...modelMap.values()],
        projects: visibleProjects(raw,allProjects)
      },
      shelf: rebuildMergedShelf(raw),
      orcaSessions,
      unboundLiveSessions: orcaSessions.filter(a => !boundIds.has(a.orcaSessionId)).slice(0,25),
      pages
    }
  }

  const responses=hubResponses(htmlPath)
  // This Hub has a single bearer principal. Never share its base with
  // cookie, query-token or unauthenticated local access.
  const snapshotScope=Symbol('hub bearer')

  function broadcastChanged(onlyBots = false) {
    if (!browserSseClients.size && !fs.existsSync(botFile)) return
    const snap = buildSnapshot()
    if (snap.botTargets.length) void bots.evaluateBotNotifications(snap).catch(()=>console.warn('机器人投递账本不可用'))
    if (onlyBots !== true && browserSseClients.size) pushSnapshot(snap)
  }
  function pushCatalog() { if (browserSseClients.size) pushSnapshot(buildSnapshot()) }
  function pushSnapshot(snap) {
    const frame = `event: mindflow.changed\ndata: ${JSON.stringify(snap)}\n\n`
    for (const res of browserSseClients) {
      try {
        res.write(frame)
      } catch {
        browserSseClients.delete(res)
      }
    }
  }

  function taskWorker(host) {
    const worker=!host || ['auto','local'].includes(host)?pickAutoWorker():workers.get(host)
    return isWorkerOnline(worker) && (!nativeOnly || freshHeartbeat(worker))?worker:null
  }

  function mutateGraph(op, payload = {}) {
    const SUPPORTED_OPS = new Set([
      'setDeskFlag',
      ...Object.keys(tabMutations), ...resourceOps, ...deployOps, 'upsertBotTarget', 'removeBotTarget',
      'selectPage',
      'selectNode',
      'setParent','addParent','removeParent',
      'layout',
      'addPage','mergePage',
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

    if (nativeOnly && ['addNode','addPage'].includes(op)) {
      const id=policy.host(payload.host)
      policy.requireOnline(taskWorker(id),id)
    }
    saveState((st) => {
      if (op === 'setDeskFlag') return setDeskFlag(st,payload)
      if (op==='upsertBotTarget' || op==='removeBotTarget') return bots.mutate(st,op,payload,uid)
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

      if (op === 'mergePage') {
        const snapshot=buildSnapshot(st)
        return mergePage(st,payload,{projects:snapshot.catalog.projects,plans:snapshot.plans,
          live:collectLiveSessionMap(),locks:new Set([...runningNodeLocks,...dispatchHosts.keys()])})
      }
      if (op === 'addPage') {
        payload=policy.create(payload)
        const host = payload.host && payload.host !== 'local' ? payload.host : pickAutoWorker()?.id || 'auto'
        const title = shortTitle(payload.title || '新工作区')
        const count=st.pages.length
        openWorkspace(st, payload, {uid, title, host})
        if (st.pages.length>count && payload.runtime!==undefined) {
          const node=Object.assign(st.pages.at(-1).nodes[0],taskSettings(payload))
          if (node.runtime==='direct') directSelection(node,payload,taskWorker(host))
        }
        return st
      }

      if (op === 'removePage') {
        st.pages.find(p=>p.id===payload.pageId)?.nodes.forEach(requireManaged)
        if (st.pages.length <= 1) return st
        clearPageTabs(st, payload.pageId)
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

      guardMutation(page,op,payload)
      if (mutateResources(page,op,payload,uid,queueSelection,st.deployTargets,st.botTargets)) return st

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

      if (['setParent','addParent','removeParent'].includes(op)) {
        mutateParents(page,{...payload,op})
        return st
      }

      if (op === 'addNode') {
        payload=policy.create(payload)
        const newId = typeof payload.nodeId==='string' && /^node_[a-z0-9_]{6,48}$/i.test(payload.nodeId) ? payload.nodeId : uid('node')
        if (page.nodes.some(n=>n.id===newId)) return st
        let parent = null
        if (payload.parentId) {
          parent = page.nodes.find((n) => n.id === payload.parentId)
          if (!parent) throw new Error(`未找到父节点: ${payload.parentId}`)
        }
        const inherited = cleanNodeOutputs(parent?.outputs).map((o) => ({
          id: uid('in'),
          kind: 'output',
          title: o.title,
          filePath: o.filePath || '',
          content: o.summary || ''
        }))
        const newNode = {
          id: newId,
          parentId: parent ? parent.id : null,
          workDir: payload.workDir || parent?.workDir || '',
          workDirHost: (payload.workDir && payload.host) || parent?.workDirHost || parent?.launchedHost || page.projectHost,
          title: payload.title || (parent ? '子分支任务' : '新主事项'),
          ...taskSettings(payload,parent),
          effort: parent?.effort || '',
          host: payload.host || parent?.host || page.projectHost || pickAutoWorker()?.id || 'auto',
          prompt: payload.prompt || '',
          inputs: inherited,
          outputs: [],
          orcaSessionId: '',
          launchedAgent: '',
          launchedModel: '',
          launchedHost: '',
          lastAssistantMessage: '',
          createdAt: Date.now()
        }
        if (newNode.runtime==='direct') {
          newNode.effort=payload.effort ?? ''
          directSelection(newNode,payload,taskWorker(newNode.host))
        }
        if (payload.handoffFrom!==undefined) newNode.handoffFrom=routing.pin(page,newNode,payload.handoffFrom)
        page.nodes.push(configureNewTask(newNode,payload,workers.get(newNode.host)?.models || pickAutoWorker()?.models,page))
        page.selectedNodeId = newId
        if (st.activePageId === page.id) st.selectedNodeId = newId
        return st
      }

      if (op === 'importSession') {
        if (nativeOnly && !isDirectSid(payload.orcaSessionId)) throw Error('仅可导入原生直连会话')
        if (!payload.orcaSessionId) throw Error('请选择有效的 Orca 会话')
        if (payload.parentId && !page.nodes.some(n=>n.id===payload.parentId)) throw Error('未找到上级节点')
        const existing = page.nodes.find(n => n.orcaSessionId === payload.orcaSessionId)
        if (existing) {
          if (payload.editLabel) throw Error('会话已关联，请在任务列表中编辑')
          if (typeof payload.duty === 'string') existing.duty = normalizeDuty(payload.duty)
          page.selectedNodeId = existing.id
          if (st.activePageId === page.id) st.selectedNodeId = existing.id
          return st
        }
        const newId = uid('node')
        const liveMap = collectLiveSessionMap()
        const liveHit = payload.orcaSessionId ? liveMap.get(payload.orcaSessionId) : null
        const agent = payload.agent || liveHit?.agent || 'antigravity'
        const model = payload.model || liveHit?.model || ''
        if (Array.isArray(page.dismissedSessions)) {
          page.dismissedSessions = page.dismissedSessions.filter((sid) => sid !== payload.orcaSessionId)
        }
        let resolvedParentId = payload.parentId || null
        let isAutoSubagent = false
        if (!resolvedParentId && liveHit?.parentSessionId) {
          const autoParent = page.nodes.find((n) => n.orcaSessionId === liveHit.parentSessionId)
          if (autoParent) {
            resolvedParentId = autoParent.id
            isAutoSubagent = true
          }
        }
        const resolvedHost =
          (payload.host && payload.host !== 'auto' && payload.host !== 'local'
            ? payload.host
            : '') ||
          liveHit?._workerId ||
          pickAutoWorker()?.id ||
          'auto'

        const imported={
          runtime:runtimeOf(payload),
          id: newId,
          parentId: resolvedParentId,
          ...(isAutoSubagent ? { subagent: true } : {}),
          workDir: sessionDir(liveHit),
          ...directBinding(payload,liveHit,routing.owner),
          duty: normalizeDuty(payload.duty),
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
        }
        page.nodes.push(imported)
        page.selectedNodeId = newId
        if (st.activePageId === page.id) st.selectedNodeId = newId
        return st
      }

      if (op === 'updateNode') {
        const node = page.nodes.find((n) => n.id === payload.nodeId)
        if (!node) throw new Error('未找到目标节点')
        if (nativeOnly && payload.runtime==='orca' && (node.runtime==='direct' || !node.orcaSessionId))
          throw Error('已停用 Orca，请选择直连引擎')
        if (nativeOnly && !node.orcaSessionId && ['host','runtime','agent','model'].some(k=>payload[k]!==undefined))
          Object.assign(node,policy.empty(node))
        if (node.executionTarget && ['agent','model','effort','runtime','host'].some(k=>payload[k]!==undefined && payload[k]!==node[k]))
          throw Error('请先完成或重新配置跨机接力')
        if (typeof payload.duty === 'string') node.duty = normalizeDuty(payload.duty)
        if (typeof payload.note === 'string') node.note = payload.note.trim().slice(0,500)
        if (typeof payload.title==='string' && payload.title!==node.title) {
          if (!node.orcaSessionId) node.titleEdited=true
          if (node.planId) node.usePlanTitle=false
        }
        updateRuntime(node,payload,runningNodeLocks.has(page.id+'::'+node.id))
        for (const k of ['title', 'agent', 'model', 'host', 'prompt']) {
          if (typeof payload[k] === 'string') node[k] = payload[k]
        }
        if (node.runtime==='direct') directSelection(node,payload,taskWorker(node.host))
        else updateEffort(node,payload,workers.get(node.host)?.models || pickAutoWorker()?.models)
        return st
      }

      if (op === 'deleteNode') {
        const rm = detachSubtree(page,payload.nodeId)
        plans.cancelNodes(page.nodes.filter(n=>rm.has(n.id)))
        page.nodes = page.nodes.filter((n) => !rm.has(n.id))
        if (!page.nodes.some(n=>n.kind!=='resource')) {
          page.nodes.push({
            id: uid('node'),
            parentId: null,
            title: `${page.title || '工作区'} 主控事项`,
            agent: 'antigravity',
            model: 'gemini-4-neon',
            host: page.projectHost || pickAutoWorker()?.id || 'auto',
            ...(nativeOnly && {runtime:'direct',agent:'codex',model:'default',host:defaultWorker}),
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
        if (rm.has(page.selectedNodeId) || !page.selectedNodeId) page.selectedNodeId = page.nodes.find(n=>n.kind!=='resource')?.id || ''
        if (rm.has(st.selectedNodeId) && st.activePageId === page.id) {
          st.selectedNodeId = page.selectedNodeId
        }
        return st
      }

      function queueSelection(node,previous) {
        if (isCodexThread(node) || !node.orcaSessionId || nativeOnly && !isDirectSid(node.orcaSessionId)) return
        const host = resolveSessionOwnerHost(node,collectLiveSessionMap())
        const updates = st.contextUpdates ??= {}
        const key = JSON.stringify([host,node.orcaSessionId])
        updates[key] = {host,revision:uid('ctx'),sid:node.orcaSessionId,title:node.title,
          workDir:node.workDir || page.workDir,inputs:taskInputs(page,node),
          previousInputs:updates[key]?.previousInputs ?? previous}
      }
      if (op === 'attachInput') {
        const node = page.nodes.find((n) => n.id === payload.nodeId)
        const item = payload.item?.kind==='web' ? {kind:'web',...webReference(payload.item)} : payload.item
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
          queueSelection(node,taskInputs(page,node,previous))
        }
        return st
      }

      if (op === 'detachInput') {
        const node = page.nodes.find((n) => n.id === payload.nodeId)
        if (!node) throw new Error('未找到目标节点')
        const previous = node.inputs || []
        node.inputs = previous.filter(x=>x.id !== payload.inputId)
        if (previous.length !== node.inputs.length) queueSelection(node,taskInputs(page,node,previous))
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
        const err = new Error('请求体超过 '+(MAX_BODY_BYTES / 1024 / 1024)+' MiB 限制，请减小附件后再试')
        err.statusCode = 413
        throw err
      }
      chunks.push(c)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  }

  function workerReply(res,fields,done) {
    res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'})
    res.end(JSON.stringify({ok:true,...fields}),done)
  }
  function workerError(res,err) {
    res.writeHead(typeof err?.statusCode==='number'?err.statusCode:400,{'Content-Type':'application/json; charset=utf-8'})
    res.end(JSON.stringify({ok:false,error:String(err.message || err)}))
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
      return responses.page(req,res)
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
    if (req.method==='GET' && urlObj.pathname==='/api/worker/activity')
      return workerActivity(res,workers.get(urlObj.searchParams.get('workerId')),pendingJobs,dispatchHosts,readState,isWorkerOnline,freshHeartbeat)
    if (req.method==='POST' && urlObj.pathname==='/api/worker/projectSync') {
      res.setHeader('Content-Type','application/json; charset=utf-8')
      res.setHeader('Cache-Control','no-store')
      try {
        if (!authToken || req.headers.authorization!=='Bearer '+authToken) throw Error()
        res.end(JSON.stringify(await projects.sync(await readJsonBody(req))))
      } catch {
        res.writeHead(400)
        res.end(JSON.stringify({ok:false,error:'项目同步未确认，请核对授权和绑定'}))
      }
      return
    }
    if (req.method === 'POST' && urlObj.pathname === '/api/worker/heartbeat') {
      try {
        const body = await readJsonBody(req)
        // An old heartbeat must never replace a live connector, consume a job
        // or invalidate the final archive evidence saved before the cutover.
        // A failed Orca probe also reports orcaAvailable=false on a mixed Worker.
        if (strictWorker && (body?.capabilities?.nativeOnly!==true ||
            body.capabilities.orcaAvailable!==false)) return rejectLegacyWorker(res)
        const wid = String(body.workerId || '').trim()
        if (!wid) throw new Error('Missing workerId')
        const prev = workers.get(wid)
        const wasOnline = isWorkerOnline(prev)
        const nativeCatalog=nativeOnly || body.capabilities?.nativeOnly===true || body.capabilities?.nativeCatalog===true
        const previousRoots=prev?.projects || []
        const prevStatesSig = agentSignature(prev?.agents)
        const entry = prev || { id: wid, agents:[], queue: [], pollRes: null }
        desktopKeys.set(entry,req.headers['x-mindflow-desktop'])
        const previousEngines=JSON.stringify([entry.directEngines,entry.directStatus,entry.directModels,entry.orcaAvailable,entry.steerAttachments])
        // Older Orca workers report the enclosing running turn alongside the question.
        for (const a of Array.isArray(body.agents)?body.agents:[]) {
          if (a?.state==='working' && a.hasPendingQuestion && !isDirectSid(a.orcaSessionId) && !isCodexThread(a))
            a.state='waiting'
        }
        const accessChanged=access.report(entry,body.capabilities)
        receiveHeartbeat(entry,body,wid)
        entry.getQuota=body.capabilities?.getQuota===true
        entry.feishuTurnResult=body.capabilities?.feishuTurnResult===true
        entry.feishuInbox=body.capabilities?.feishuInbox===true
        entry.feishuRunnerOnly=body.capabilities?.feishuRunnerOnly===true
        if (nativeOnly) Object.assign(entry,{orcaAvailable:false,canRename:false,models:[],legacyHandoff:false,chatHandoff:false})
        projects.report(entry,body)
        routing.observeQueue(entry,body.agents)
        entry.activity=reportedActivity(body.activity)
        workers.set(wid, entry)
        const selections = []
        let shelfChanged = false
        let graphChanged = nativeCatalog && (previousRoots.length!==entry.projects.length ||
          previousRoots.some((p,i)=>p?.workDir!==entry.projects[i]?.workDir))
        const updatedState = saveState((st) => {
          const agentBySid=currentAgents(st,entry)
          for (const [sid,agent] of agentBySid) observeSession(st,sid,agent)
          if (entry.managedInputs) {
            const ack = new Set(Array.isArray(body.selectionAck) ? body.selectionAck : [])
            for (const [key,change] of Object.entries(st.contextUpdates || {})) {
              if (change.host !== wid || nativeOnly && !isDirectSid(change.sid)) continue
              if (ack.has(change.revision)) delete st.contextUpdates[key]
              else selections.push(change)
            }
          }
          st.knownWorkers = st.knownWorkers || {}
          const previous = st.knownWorkers[wid]
          if (!nativeCatalog) entry.projects = preserveProjectGroups(entry.projects,previous?.projects)
          const registeredProjects = nativeCatalog
            ? nativeProjectCatalog(entry.projects,previous?.projects)
            : entry.projects.length ? entry.projects : previous?.projects || []
          if (nativeCatalog && JSON.stringify(registeredProjects)!==JSON.stringify(previous?.projects || [])) graphChanged=true
          st.knownWorkers[wid] = { label: entry.label, lastSeenAt: entry.lastSeenAt, projects:registeredProjects,
            ...(nativeCatalog && {nativeCatalog:true}) }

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
              if (isCodexThread(n)) continue
              if (n.orcaSessionId) {
                const liveA = agentBySid.get(n.orcaSessionId)
                const workDir=isDirectSid(n.orcaSessionId) && sessionDir(liveA)
                if (workDir && resolveSessionOwnerHost(n,new Map())===wid && (n.workDir!==workDir || n.workDirHost!==wid)) {
                  Object.assign(n,{workDir,workDirHost:wid})
                  graphChanged=true
                }
                if (!isDirectSid(n.orcaSessionId) && syncLiveModel(n,liveA?.model,liveA?.effort)) graphChanged = true
                if (liveA?.parentSessionId && !n.parentId && !n.manualRoot && !n.manualParent) {
                  const parentNode = p.nodes.find((x) => x.orcaSessionId === liveA.parentSessionId)
                  if (parentNode && !wouldCreateCycle(p.nodes, n.id, parentNode.id)) {
                    n.parentId = parentNode.id
                    n.subagent = true
                    delete n.offset
                    graphChanged = true
                  }
                }
                if (
                  body.outputsBySession &&
                  Array.isArray(body.outputsBySession[n.orcaSessionId])
                ) {
                  const before = n.outputs || [], after = body.outputsBySession[n.orcaSessionId]
                  if (before.length !== after.length || before[0]?.id !== after[0]?.id ||
                      before.at(-1)?.id !== after.at(-1)?.id) graphChanged = true
                  n.outputs = after
                }
                // 持续同步最新回复摘要，确保切模型接力时始终能带上上一轮真实结论
                if (liveA?.lastAssistantMessage) {
                  n.lastAssistantMessage = liveA.lastAssistantMessage
                }
              }
            }

            // 自动将父会话已在本页画布上的 Orca 原生派生子代理 (orchestration worker / handoff) 挂载并连线到父节点下
            const dismissed = new Set(p.dismissedSessions || [])
            for (const a of entry.agents) {
              if (!a?.orcaSessionId || !a?.parentSessionId || nativeOnly && !isDirectSid(a.orcaSessionId)) continue
              if (dismissed.has(a.orcaSessionId)) continue
              if (p.nodes.some((x) => x.orcaSessionId === a.orcaSessionId)) continue
              const parentNode = p.nodes.find((x) => x.orcaSessionId === a.parentSessionId)
              if (!parentNode || hasLaunchingChild(p,parentNode,runningNodeLocks)) continue
              p.nodes.push({
                id: uid('node'),
                parentId: parentNode.id,
                autoDiscovered: true,
                subagent: true,
                subagentFromSid: parentNode.orcaSessionId,
                workDir: sessionDir(a) || parentNode.workDir || p.workDir || '',
                title: shortTitle(a.title || '子代理任务'),
                agent: a.agent || 'codex',
                model: a.model || '',
                host: wid,
                prompt: '',
                inputs: [],
                outputs:
                  body.outputsBySession && Array.isArray(body.outputsBySession[a.orcaSessionId])
                    ? body.outputsBySession[a.orcaSessionId]
                    : [],
                orcaSessionId: a.orcaSessionId,
                launchedAgent: a.agent || 'codex',
                launchedModel: a.model || '',
                launchedHost: wid,
                lastAssistantMessage: a.lastAssistantMessage || '',
                createdAt: Date.now()
              })
              graphChanged = true
            }
          }

          if (
            st.pages.length === 1 &&
            st.pages[0].id === 'page_default' && !st.pages[0].mergedProjects &&
            !st.pages[0].workDir && !st.pages[0].nodes.some(n=>n.planId || n.orcaSessionId || n.messageQueue?.length || n.runtime==='direct')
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
          projects.observe(st,entry)
          if (Array.isArray(body.agents)) observeProgress(st,wid,agentBySid)
          return st
        })

        if (accessChanged || !wasOnline || previousEngines!==JSON.stringify([entry.directEngines,entry.directStatus,entry.directModels,entry.orcaAvailable,entry.steerAttachments]) || prevStatesSig !== agentSignature(entry.agents) || shelfChanged || graphChanged) broadcastChanged()
        else if (updatedState.botTargets?.length) broadcastChanged(true)
        const agents=collectLiveSessionMap()
        if (nativeOnly) for (const sid of agents.keys()) if (!isDirectSid(sid)) agents.delete(sid)
        if (updatedState.deliveryChecks) void recheckSessions({read:readState,save:saveState,agents,
          probe:(host,payload)=>dispatchJobToWorker(host,'verifyDelivery',payload,5000,true),changed:broadcastChanged})
        void questions.observe(updatedState.pages,agents)
        queueMicrotask(drainMessageQueues)

        const sync=authToken && req.headers.authorization==='Bearer '+authToken ? projects.targets(updatedState,entry) : {}
        workerReply(res,{selections,jobs:claimJobs(entry),...sync})
      } catch (err) { workerError(res,err) }
      return
    }

    if (req.method === 'GET' && urlObj.pathname === '/api/worker/poll') {
      // Old and new processes can briefly share a workerId and bearer. Only a
      // native poll may replace the long poll held for the new process.
      if (strictWorker && req.headers['x-mindflow-native-worker']!=='1') return rejectLegacyWorker(res)
      const wid = String(urlObj.searchParams.get('workerId') || '').trim()
      const entry = workers.get(wid)
      if (!isWorkerOnline(entry)) return workerReply(res,{unregistered:true,jobs:[]})
      entry.lastSeenAt=Date.now()
      if (entry.queue.length) return workerReply(res,{jobs:claimJobs(entry)})
      if (entry.pollRes) try { workerReply(entry.pollRes,{jobs:[]}) } catch {}
      entry.pollRes=res
      const holdTimer=setTimeout(()=>{
        if (entry.pollRes!==res) return
        entry.pollRes=null
        try { workerReply(res,{jobs:[]}) } catch {}
      },15000)
      req.on('close', () => {
        clearTimeout(holdTimer)
        if (entry.pollRes === res) entry.pollRes = null
      })
      return
    }

    if (req.method === 'POST' && urlObj.pathname === '/api/worker/result') {
      try {
        workerReply(res,{matched:routing.result(await readJsonBody(req))})
      } catch (err) { workerError(res,err) }
      return
    }

    // ================= 网页 / 手机 / Orca 内嵌统一动作接口 =================
    if (req.method === 'POST' && urlObj.pathname === '/api/request') {
      try {
        const body=await readJsonBody(req),name=body.name,input=body.input || {}
        let output=null
        if (name==='mindflow.getQuota') {
          res.setHeader('Cache-Control','no-store')
          output=await hubQuota(req,authToken,input,workers,isWorkerOnline,submitJob)
        } else if (name === 'mindflow.getSnapshot') {
          if (input.forceCatalog===true || input.refreshDirect===true) await routing.refreshCatalog(input)
          output = buildSnapshot()
        } else if (name==='mindflow.manageTask') {
          if (!authToken || req.headers.authorization!=='Bearer '+authToken) throw Error('需要 Hub 管理连接')
          output=tasks.manage(input)
        } else if (name==='mindflow.executionCatalog' || name==='mindflow.configureExecution') {
          if (!authToken || req.headers.authorization!=='Bearer '+authToken) throw Error('需要 Hub 管理连接')
          const write=name==='mindflow.configureExecution'
          const key=write && typeof input?.model==='string' && input.model.includes('::')
          const [agent,model,extra]=key ? input.model.split('::') : []
          if (key && (!nativeOnly || input.includeChildren!==false || Object.hasOwn(input,'agent') ||
              !['codex','antigravity'].includes(agent) || extra!==undefined || !validModelId(model))) throw Error('无效的引擎模型键')
          output=execution.action(key ? {...input,agent,model} : input,write)
          if (key) output.effective.model=output.effective.agent+'::'+output.effective.model
        } else if (name === 'mindflow.setAccessLimit') {
          output=access.set(req,input)
          broadcastChanged()
        } else if (name === 'mindflow.plan') {
          const planInput=policy.plan(input)
          await routing.warmPlan(plans,planInput)
          output = await plans.action(planInput)
        } else if (name === 'mindflow.previewBotCard') {
          output=bots.preview(input,buildSnapshot())
        } else if (name === 'mindflow.sendBotNotification') {
          output=await bots.sendManual(input,buildSnapshot())
        } else if (name === 'mindflow.testBotTarget') {
          output=await bots.test(input)
        } else if (name === 'mindflow.mutate') {
          const payload = input.payload || input
          requireManaged(payload)
          if (nativeOnly && payload.syncOrca===true) throw Error('已停用 Orca 同步改名')
          if (payload.syncOrca === true && input.op!=='mergePage') {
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
        } else if (name === 'mindflow.stopNode') {
          output = await executeNodeStop(input)
        } else if (name==='mindflow.replyChildQuestion') {
          output=await questions.reply(input,collectLiveSessionMap())
        } else if (name === 'mindflow.runNode') {
          output = await executeNodeRun(input)
        } else if (name === 'mindflow.queue') {
          if (Object.hasOwn(input,'expectedEngine')) throw Error('接手首发不能进入待发队列')
          const dispatch=['enqueue','sendNow','resume'].includes(input.op)
          const node=dispatch && readState(false).pages.find(p=>p.id===input.pageId)?.nodes.find(n=>n.id===input.nodeId)
          if (nativeOnly && input.op==='resume' && node && runtimeOf(node)==='orca') {
            const key=input.pageId+'::'+input.nodeId
            saveState(state=>policy.reviewHistory(state,input,sid=>
              runningNodeLocks.has(key) || dispatchHosts.has(key) || dispatchJobToWorker.busy(sid) ||
              [...workers.values()].some(w=>isWorkerOnline(w) && w.agents.some(a=>a.orcaSessionId===sid))))
            broadcastChanged()
            output={snapshot:buildSnapshot(),withdrawn:null}
          } else {
            if (nativeOnly && dispatch) policy.guardQueue(node)
            if (node?.executionTarget) throw Error('跨机接力首发请直接发送普通消息')
            const result=await messageQueue.mutateHub(input,routing.mobileSeen)
            if (!['sendNow','recoverArchived','merge'].includes(input.op) && !result.dispatchReplay) queueMicrotask(drainMessageQueues)
            output = {snapshot:buildSnapshot(),...result}
          }
        } else if (name==='mindflow.createCanvasFileNode' || name==='mindflow.inspectFeishuResource') {
          output = await canvasAction(name,input,{
            snapshot:buildSnapshot(), mutate:mutateGraph,
            async job(type,payload,host) {
              const inspect = type==='inspectFeishuResource'
              let worker = workers.get(host)
              if (inspect && (!worker?.hasFeishuSync || !isWorkerOnline(worker))) worker = pickAutoWorker({preferFeishu:true})
              if (!worker && ['local','auto'].includes(host)) worker = pickAutoWorker()
              if (!worker || !isWorkerOnline(worker)) throw Error('目标设备离线')
              const result = await dispatchJobToWorker(worker.id,type,payload,30000)
              return {...result,host:worker.id}
            }
          })
        } else if (name === 'mindflow.listWorkspaceFiles') {
          const preferred = nativeOnly ? taskWorker(input.host) :
            (input.host && input.host !== 'auto' && input.host !== 'local' ? workers.get(input.host) : null) ||
            pickAutoWorker()
          if (!preferred || !isWorkerOnline(preferred)) {
            output = { files: [] }
          } else {
            output = await dispatchJobToWorker(preferred.id, 'listWorkspaceFiles', {
              workDir: input.workDir || ''
            }, 8000).catch(() => ({ files: [] }))
          }
        } else if (name==='clipboard.readFiles' || name==='clipboard.resolveDroppedFiles') {
          const worker=input.host && !['auto','local'].includes(input.host)?workers.get(input.host):pickAutoWorker()
          const drop=name==='clipboard.resolveDroppedFiles'
          output=drop?{matches:[]}:{files:[]}
          if (worker && isWorkerOnline(worker)) {
            const result=await dispatchJobToWorker(worker.id,drop?'resolveDroppedFiles':'readClipboardFiles',
              drop?{items:input.items,workDir:input.workDir}:{hintText:input.hintText || ''},8000)
            output={...result,host:worker.id}
          }
        } else if (name === 'mindflow.spawnSubagent') {
          const request=policy.create(input)
          if (nativeOnly) policy.requireOnline(taskWorker(request.host),request.host)
          output=await spawnHubTask(request,{nativeOnly,workers,readState,saveState,collectLiveSessionMap,
            uid,shortTitle,pickAutoWorker,isWorkerOnline,broadcastChanged,runningNodeLocks,
            dispatchHosts,buildSnapshot,dispatchJobToWorker,questions})
        } else if (name === 'mindflow.downloadTaskFile') {
          output=await serveDelivery(input,()=>{
            const page=readState().pages.find(p=>p.id===input.pageId)
            const node=page?.nodes.find(n=>n.id===input.nodeId)
            if (node) return {page,node,host:resolveSessionOwnerHost(node,collectLiveSessionMap())}
          },payload=>dispatchJobToWorker(payload.host,'downloadTaskFile',payload,11000,true))
        } else if (name === 'mindflow.readImage' || name === 'mindflow.readTaskFile') {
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
          if (name==='mindflow.readTaskFile') {
            output=await dispatchJobToWorker(host,'readTaskFile',{
              orcaSessionId:sid,filePath:input.filePath,cursor:input.cursor,workDir:node.workDir || page.workDir || ''
            })
          } else output=await dispatchJobToWorker(host,'readImage',{orcaSessionId:sid,path:input.path || input.filePath})
        } else if (name === 'mindflow.readChat') {
          const st = readState()
          const page = st.pages.find((p) => p.id === input.pageId)
          const node = page?.nodes?.find((n) => n.id === input.nodeId)
          if (!node || !node.orcaSessionId) {
            output = { orcaSessionId: '', state: 'idle', entries: [] }
          } else {
            if (input.expectedSessionId && input.expectedSessionId!==node.orcaSessionId) throw Error('会话已切换，请刷新')
            const liveMap = liveSessionsFor(node.orcaSessionId)
            if (isCodexThread(node) && (!node.orcaSessionId.startsWith('codex-native:') || !desktopOwner(req,node.host))) throw Error('独立 Codex 历史仅限所属本机 Dashboard 只读查看')
            const sessionHost = resolveSessionOwnerHost(node, liveMap)
            const hostWorker = sessionHost !== 'auto' ? workers.get(sessionHost) : pickAutoWorker()
            if (input.cursor?.previous!==undefined) {
              output=projects.previous(page,node,input.cursor)
              if (!output) throw Error('历史位置已变化，请刷新')
            } else if (!hostWorker || !isWorkerOnline(hostWorker) ||
                ((nativeOnly || hostWorker.orcaAvailable===false) && !isDirectSid(node.orcaSessionId) && !isCodexThread(node))) {
              const offlineLabel =
                st.knownWorkers?.[sessionHost]?.label || hostWorker?.label || sessionHost
              output = projects.link(node,projects.archive(page,node,input.cursor) || {
                orcaSessionId: node.orcaSessionId,
                state: 'offline',
                ...(nativeOnly && !isDirectSid(node.orcaSessionId) && {readOnly:true,offline:true}),
                offlineHostLabel: offlineLabel,lastProgress:progressFor(st,node),
                entries: []
              })
            } else {
              const prior=liveMap.get(node.orcaSessionId)
              output = await dispatchJobToWorker(
                hostWorker.id,
                'readChat',
                { orcaSessionId: node.orcaSessionId, cursor:input.cursor },
                12000
              )
              if (isCodexThread(node)) output={...output,agent:node.agent}
              else {
                projects.record(page,node,hostWorker.id,output)
                output=projects.link(node,output)
              }
              if (!input.cursor && output?.state && (!output.orcaSessionId || output.orcaSessionId === node.orcaSessionId)) {
                const agent = hostWorker.agents?.find(a=>a.orcaSessionId === node.orcaSessionId)
                // Do not let a slow inspector read rewind a newer heartbeat or dispatch.
                if (agent && (agent.updatedAt!==prior?.updatedAt || agent.state!==prior?.state ||
                    agent.lastActivityAt!==prior?.lastActivityAt || agent.pendingQuestionKey!==prior?.pendingQuestionKey)) {
                  output.state=agent.state
                } else if (agent) {
                  if (output.sessionOccupied || output.lastError) saveState(st=>{observeSession(st,node.orcaSessionId,output);return st})
                  if (output.journal?.hasChatState && !isDirectSid(node.orcaSessionId)) {
                    if (!canHaveQuestion(output.journal)) output.pendingQuestion=null
                    output.state=journalState(agent,output.journal,output.pendingQuestion)
                  }
                  else if (!isDirectSid(node.orcaSessionId) && output.state!=='failed' && agent.lastActivityAt && agent.state) output.state=agent.state
                  observeChatProgress(st,saveState,hostWorker.id,node,output)
                  const key=output.pendingQuestion ? node.orcaSessionId+':'+output.pendingQuestion.ordinal : ''
                  if (agent.state !== output.state || agent.failureKey!==output.failureKey || agent.lastError!==output.lastError || (agent.pendingQuestionKey || '') !== key) {
                    agent.pendingQuestionTitle=output.pendingQuestion?.questions?.[0]?.title || ''
                    agent.hasPendingQuestion=!!key
                    agent.pendingQuestionKey=key
                    agent.lastError=output.lastError
                    agent.failureKey=output.failureKey
                    agent.state = output.state
                    broadcastChanged()
                  }
                }
              }
            }
          }
        } else if (name === 'mindflow.focusNative') {
          const st = readState()
          const page = st.pages.find((p) => p.id === input.pageId)
          const node = page?.nodes?.find((n) => n.id === input.nodeId)
          if (!page || !node || node.kind==='resource') throw new Error('未找到目标节点')
          const liveMap = collectLiveSessionMap()
          requireManaged(node)
          if (runtimeOf(node)==='direct') throw Error('直连会话无法在 Orca 中打开')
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

        const snapshot=name==='mindflow.getSnapshot' && input.forceCatalog!==true && input.refreshDirect!==true
        const delta=snapshot && authToken && req.headers.authorization==='Bearer '+authToken &&
          body.input && typeof body.input==='object' && !Array.isArray(body.input) && !Object.keys(body.input).length
        await responses.result(req,res,output,snapshot,delta?snapshotScope:undefined)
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

  const legacy=nativeOnly?null:legacyHandoffs({read:readState,save:saveState,dispatch:dispatchJobToWorker,live:collectLiveSessionMap})
  const dispatchHosts=new Map()
  async function executeNodeStop(input) {
    const node=stopTarget(readState(),input)
    const sid=node.orcaSessionId
    const live=!node.planId && !node.executionTarget && isDirectSid(sid) ? liveSessionsFor(sid).get(sid) : undefined
    const fields=bindStop(input,live)
    const pin=live?.stopTurnId || live?.steerTurnId
    if (pin) fields[turnGuard]=worker=>{
      const row=worker.agents?.find(a=>a.orcaSessionId===sid)
      if (worker.id!==live._workerId || (row?.stopTurnId || row?.steerTurnId)!==pin)
        throw Error('停止目标轮次已变化，请刷新')
    }
    if (nativeOnly && !node.executionTarget && node.orcaSessionId && !isDirectSid(node.orcaSessionId))
      throw Error('旧会话只读，未向原设备发送停止指令')
    dispatchJobToWorker.cancelRetry(node.orcaSessionId)
    messageQueue.setPaused(input,true)
    bots.suppressTurn(input,buildSnapshot())
    broadcastChanged()
    const interrupt=(host,payload)=>dispatchJobToWorker(host,'stopNode',payload)
    let result
    if (node.planId) result=await stopPlan(plans,node.planId,async(host,payload)=>{
      if (routing.cancelQueuedRun(host,payload.nodeId,node.planId)) return {mode:'aborted'}
      const receipt=planDispatches.get(node.planId+':'+payload.nodeId)
      const sid=receipt ? (await receipt).orcaSessionId : payload.orcaSessionId
      if (!isDirectSid(sid)) return interrupt(host,payload)
      const step=liveSessionsFor(sid).get(sid)
      return interrupt(host,{orcaSessionId:sid,...(step?.stopTurnId && bindStop({stopSource:'plan'},step))})
    })
    else {
      const nodeId=node.id, orcaSessionId=node.orcaSessionId
      const target=dispatchHosts.get(input.pageId+'::'+nodeId)
      if (node.executionTarget) return execution.stop(input,node,target,buildSnapshot)
      const cancelling=legacy?.cancel(input.pageId+'::'+nodeId)
      const owner=!cancelling && orcaSessionId && resolveSessionOwnerHost(node,collectLiveSessionMap())
      if (routing.cancel(input.pageId+'::'+nodeId) || routing.cancelQueuedRun(target,nodeId,undefined,input.pageId)) result={mode:'aborted'}
      else if (!pin && target && target!==owner) result=await interrupt(target,{nodeId})
      if (owner) result=await interrupt(owner,{nodeId,orcaSessionId,...(isDirectSid(orcaSessionId) && fields)})
    }
    return {mode:result?.mode || 'already_done',snapshot:buildSnapshot()}
  }

  async function executeNodeRun(input,queueId,onGroupReceipt) {
    if (!onGroupReceipt && String(input.requestId).startsWith('feishu:')) throw Error('请求标识保留')
    const st = readState(input.expectedEngine===undefined)
    const page = st.pages.find((p) => p.id === input.pageId)
    const node = page?.nodes?.find((n) => n.id === input.nodeId)
    if (!page || !node || node.kind==='resource') throw new Error('未找到目标节点')
    requireManaged(node)
    requireManaged(input)
    if (input.expectedEngine!==undefined) execution.checkExpectedEngine(node,input,queueId)
    if (input.expectedSessionId!==undefined && input.expectedSessionId!==(node.orcaSessionId ?? ''))
      throw Error('会话已切换，请刷新')
    if (nativeOnly) {
      if (node.orcaSessionId && !isDirectSid(node.orcaSessionId) && !node.executionTarget &&
          input.expectedSessionId===node.orcaSessionId && input.promptOverride?.trim() && !input.answerQuestion)
        policy.requireOnline(taskWorker(defaultWorker),defaultWorker)
      if (!node.orcaSessionId && runtimeOf(node)!=='direct' && !input.promptOverride?.trim() && !input.images?.length && !input.files?.length)
        throw Error('请明确发送新的原生任务指令，旧指令已保留')
      Object.assign(node,policy.empty(node))
      execution.prepare(st,page,node,input,queueId)
      if (!node.executionTarget) policy.guardQueue(node)
    }
    const direct=runtimeOf(node)==='direct'
    if (input.runtime!==undefined && input.runtime!==runtimeOf(node) && !(node.executionTarget && input.runtime==='direct')) throw Error('运行方式已变化，请刷新')
    if (node.planId) throw Error('请在派活步骤中操作')
    const mobile=mobileRequest(input.requestId)
    const checkImages=mobile || node.executionTarget ? phoneImages : validateIncomingImages
    const hasImages=checkImages(input.images===undefined?[]:input.images).length>0
    if (mobile && hasImages) {
      if ((!node.executionTarget && !direct) || node.readOnly || input.expectedSessionId!==(node.orcaSessionId || '') ||
          input.answerQuestion || input.questionId!=null || input.workflow || input.subagentLaunch || input.dispatchedBy ||
          input.questionRelay || input.files?.length || input.steer && !queueId ||
          /^\s*(?:\/|【后台浏览器)/.test(input.promptOverride || ''))
        throw Error('手机图片仅可随已核对的普通直连消息发送')
      if (!input.promptOverride?.trim()) input={...input,promptOverride:'请查看图片'}
    }
    const hasFiles = validateIncomingFiles(input.files).length > 0
    const attached = hasImages || hasFiles
    if (node.executionTarget && (input.expectedSessionId!==node.orcaSessionId || queueId || input.steer ||
        input.answerQuestion || input.workflow || input.subagentLaunch || input.questionRelay || input.dispatchedBy ||
        input.targetWorkDir || hasFiles || input.questionId!=null || !input.promptOverride?.trim() || /^\s*\//.test(input.promptOverride)))
      throw Error('接力首发请核对原会话并发送普通文本')
    const steer=steering.prepare(node,input,queueId)
    if (steer) input={...input,expectedTurnId:steer.turn,expectedSessionId:node.orcaSessionId}
    const command=direct ? userCommand(input) : ''
    const instruction = String(input.promptOverride || (attached ? '' : node.prompt) || '').trim()
    routing.check(node,input,instruction)
    if (!instruction && !attached) throw new Error('请填写任务指令')

    const lockKey = `${page.id}::${node.id}`
    const source=dispatchSource(page,node,input.dispatchedBy)
    const liveMap=collectLiveSessionMap()
    const live=liveMap.get(node.orcaSessionId)
    assertAvailable(st,node.orcaSessionId)
    const locked=runningNodeLocks.has(lockKey) || dispatchJobToWorker.busy(node.orcaSessionId)
    if (source && !queueId && !input.steer && shouldQueue(node,live,locked)) {
      const result=await messageQueue.mutateHub(dispatchQueueInput(input,source))
      if (result.dispatchReplay) return {...buildSnapshot(),dispatchReplay:result.dispatchReplay,dispatchQueued:result.dispatchQueued}
      return {...buildSnapshot(),dispatchQueued:true}
    }
    if (source && live?.hasPendingQuestion) throw Error('请先答复子代理问题')
    if (locked) throw busy()
    if (queueId && !node.messageQueue?.some(q=>q.id===queueId)) throw Error('该排队消息已发送或不存在')
    const claim=messageQueue.claimDelegation(input,source,queueId)
    if (claim?.replay) return {...buildSnapshot(),dispatchReplay:claim.replay,dispatchQueued:claim.replay==='queued'}
    runningNodeLocks.add(lockKey)

    try {
      const latestLiveMsg =
        (node.orcaSessionId && liveMap.get(node.orcaSessionId)?.lastAssistantMessage) ||
        node.lastAssistantMessage ||
        ''

      const owner = resolveSessionOwnerHost(node, liveMap)
      requireCurrentPrompt(instruction)
      if (steer) {
        const host=steer.worker.id
        const payload=steering.bind(input,steer,page.id,node,queueId)
        dispatchHosts.set(lockKey,host)
        claim?.attempt()
        const result=await dispatchJobToWorker(host,'runNode',payload,CHAT_JOB_MS)
        steering.confirm(payload,result,host)
        claim?.finish()
        broadcastChanged()
        return buildSnapshot()
      }
      if (node.executionTarget) {
        const pin=node.executionTarget
        dispatchHosts.set(lockKey,pin.workerId)
        const receipt=await execution.launch(input,pin,instruction,claim)
        saveState(state=>{
          const page=state.pages.find(p=>p.id===input.pageId)
          const current=page?.nodes.find(n=>n.id===input.nodeId)
          execution.commit(state,page,current,pin,receipt)
          recordSender(current,source)
          current.prompt=instruction
          dispatchedProgress(state,current,pin.workerId)
          return state
        })
        claim?.finish()
        const target=workers.get(pin.workerId)
        const activeSid=receipt.result.orcaSessionId
        if (target && !target.agents.some(a=>a.orcaSessionId===activeSid))
          target.agents.unshift({orcaSessionId:activeSid,dispatchAt:Date.now(),state:'working',
            agent:pin.agent ?? 'codex',model:pin.model,effort:pin.effort,folderPath:receipt.result.execWorkDir,
            title:node.title,updatedAt:Date.now()})
        if (node.parentId) questions.arm(activeSid)
        broadcastChanged()
        return buildSnapshot()
      }
      const answer=questionReply(node,input)
      if (answer) {
        const bound=resolveSessionOwnerHost(node,new Map())
        if (!['auto','local',owner].includes(bound)) throw Error('提问所属设备已变化，请核对原会话')
        if (attached) throw Error('问题答复仅支持文本')
        if (!input.promptOverride?.trim()) throw Error('请提供明确答复')
        if (owner==='local' && !liveMap.has(node.orcaSessionId)) throw Error('无法确认提问所属设备，请刷新')
        dispatchHosts.set(lockKey,owner)
        const send=(host,type,payload)=>dispatchJobToWorker(host,type,{...payload,requestId:input.requestId})
        const receipt=await dispatchQuestionAnswer(send,owner,page,node,input.promptOverride,input.questionId)
        return {...buildSnapshot(),...receipt}
      }
      const automatic=!node.host || ['local','auto'].includes(node.host)
      const targetHost=automatic ? (node.orcaSessionId && owner!=='local' ? owner : 'auto') : node.host
      const target=targetHost==='auto' ? pickAutoWorker() : workers.get(targetHost)
      if (nativeOnly) policy.requireOnline(isWorkerOnline(target) && freshHeartbeat(target),policy.host(targetHost))
      if (nativeOnly && node.orcaSessionId && direct) {
        const bound=resolveSessionOwnerHost(node,new Map())
        if (!bound || ['auto','local'].includes(bound) || bound!==target?.id)
          throw Error('原会话设备未确认，请刷新后重试')
        routing.owner(node.orcaSessionId,bound)
      }
      const crossHost=Boolean(owner && !['local','auto',targetHost].includes(owner))
      if (direct && node.orcaSessionId && crossHost) throw Error('直连会话仅可在原设备续接，请新建节点接力')
      const {modelChanged,chatHandoff,launching}=launchPolicy({...node,runtime:runtimeOf(node)},{answer,crossHost,models:target?.models,
        live:liveMap.get(node.orcaSessionId),forceNewLaunch:input.forceNewLaunch})

      const compatibility=!nativeOnly && !direct && chatHandoff && isWorkerOnline(target) &&
        (legacy.pending(st,target.id,node.orcaSessionId) || target.legacyHandoff)
      if (chatHandoff && isWorkerOnline(target) && !target.chatHandoff && !compatibility) {
        throw Error('「'+target.label+'」不支持对话接力，请更新该设备 Worker 后重试，原会话已保留')
      }
      if (hasImages && isWorkerOnline(target) && target.pasteImages !== true) {
        throw Error('「'+target.label+'」尚未升级图片接收能力，请先更新该设备 worker 或切换其他设备')
      }
      if (input.files?.some(f=>f.localPath && f.host && f.host!==target?.id)) {
        throw Error('附件路径属于另一台设备，请切回原设备或重新添加附件')
      }
      if (hasFiles && isWorkerOnline(target) && target.pasteFiles !== true) {
        throw Error('「'+target.label+'」尚未升级文件附件接收能力，请先更新该设备 worker 或切换其他设备')
      }
      let workDir = node.workDir || page.workDir
      const {needsProject,modelMissing} = launchOptions(page,node,owner,target,isWorkerOnline)
      if (!direct && launching && modelMissing) {
        throw Error('「'+target.label+'」未列出模型 '+node.model+'，请重新选择模型')
      }
      if (direct && launching && input.targetWorkDir) workDir=input.targetWorkDir
      else if (launching && needsProject) {
        const match = target.projects?.find(p=>p.workDir && p.workDir===input.targetWorkDir)
        if (direct && !match) throw Error('请指定目标设备上的直连工作目录')
        if (!match) throw Error('请先选择「'+target.label+'」上的 Orca 项目，跨设备不会同步本地文件')
        workDir = match.workDir
      }
      const team = resolveNodeTeam(buildSnapshot(),{pageId:page.id,nodeId:node.id})
      const inputs = taskInputs(page,node)
      const prefix = teamPromptPrefix(team,launching)
      const body = instruction || (hasImages && !hasFiles ? '请查看附图。' : '请查看并处理所附文件。')
      const taskHandoff=node.handoffFrom ? await routing.load(lockKey,page,node,target) : null
      bots.beginTurn(input,st)
      dispatchHosts.set(lockKey,target?.id || targetHost)
      const payload = {
        [taskScope]:{pageId:page.id,nodeId:node.id,expectedSessionId:node.orcaSessionId || '',fresh:!!compatibility,queueId},
        workDir,
        ...(direct && typeof node.backgroundBrowser==='boolean' && {
          backgroundBrowser:node.backgroundBrowser && !source && !command && !input.workflow && !input.questionRelay &&
            !input.subagentLaunch && !taskHandoff && !chatHandoff && !answer && !!input.promptOverride?.trim()}),
        pageTitle: page.title,
        requestId:claim?.itemId || input.requestId || queueId || (!direct ? crypto.randomUUID() : undefined),
        ...(!direct && {allowRetry:!queueId && !input.questionRelay && !input.workflow && !input.subagentLaunch &&
          Boolean(attached || input.promptOverride?.trim())}),
        ...(direct && {browserPrompt:source || command || input.subagentLaunch || input.questionRelay || input.workflow?'':input.promptOverride || ''}),
        ...(command && {command}),
        ...(taskHandoff && {taskHandoff,pageId:page.id}),
        images: input.images,
        files: input.files,
        steer: Boolean(input.steer && !direct),
        node: {
          ...execution.publicNode(node),
          inputs: target?.managedInputs ? inputs : compactInputs(inputs),
          previousInputs: st.contextUpdates?.[JSON.stringify([target?.id,node.orcaSessionId])]?.previousInputs,
          teamRoster: launching ? prefix : '',
          prompt: command || launching || !prefix ? instruction : prefix + body,
          lastAssistantMessage: latestLiveMsg
        },
        modelChanged, chatHandoff,
        forceNewLaunch: Boolean(!answer && input.forceNewLaunch)
      }
      if (mobile && hasImages) execution.guardImages(payload,input,target?.id)
      if (queueId) routing.guardQueue(payload,page.id,node,queueId,input.steer)
      if (source) routing.guardDelegation(payload,page.id,node,source)
      claim?.attempt()
      const relay=compatibility ? await legacy.run(lockKey,page.id,target,payload) : null
      const execRes=relay ? relay.result : await dispatchJobToWorker(target?.id || targetHost,'runNode',payload,CHAT_JOB_MS)

      if (chatHandoff && (!execRes?.orcaSessionId || execRes.orcaSessionId===node.orcaSessionId)) throw Error('未确认接力会话，原绑定已保留')
      const afterSave=onGroupReceipt?.(execRes)
      const activeSid = execRes?.orcaSessionId || node.orcaSessionId
      if (!activeSid && node.extraParentIds?.length) throw Error('未确认共享任务会话，请核对后再继续')
      saveState((s) => {
        relay?.commit(s)
        const p = s.pages.find((x) => x.id === input.pageId)
        const n = p?.nodes?.find((x) => x.id === input.nodeId)
        if (direct && (!n || (n.orcaSessionId || '')!==(node.orcaSessionId || '')))
          throw Error('回执到达时任务会话已变化，结果未知，请核对原会话')
        if (n) {
          recordSender(n,source)
          n.prompt = instruction || (hasImages && !hasFiles ? '［附图］' : '［附件］')
          if (latestLiveMsg) n.lastAssistantMessage = latestLiveMsg
          const first=!n.orcaSessionId && !node.orcaSessionId
          if (nativeOnly && first && direct && n.runtime!=='direct')
            Object.assign(n,{runtime:'direct',agent:node.agent,model:node.model,effort:node.effort || ''})
          bindLaunchedSession(s,p,n,execRes?.orcaSessionId)
          if (first) messageQueue.firstLaunch(n,execRes?.workerId)
          if (taskHandoff && n.orcaSessionId) delete n.handoffFrom
          if (!answer && execRes?.workerId) n.host = execRes.workerId
          if (launching && (needsProject || direct)) {
            n.workDir = execRes?.execWorkDir || workDir
            n.workDirHost = target.id
          }
          if (launching || (direct && !command)) {
            n.launchedAgent = node.agent
            n.launchedModel = node.model
            n.launchedHost = n.host
            n.launchedEffort = execRes?.launchedEffort ?? node.effort ?? ''
            if (n.effort===node.effort) n.effort=n.launchedEffort
          }
          if (activeSid && activeSid===n.orcaSessionId) dispatchedProgress(s,n,target?.id)
        }
        if (p) p.selectedNodeId = node.id
        if (s.activePageId === input.pageId) {
          s.selectedNodeId = node.id
        }
        return s
      },afterSave)
      claim?.finish()
      if ((launching || source) && node.parentId) questions.arm(activeSid)
      if (activeSid && target) {
        target.agents = Array.isArray(target.agents) ? target.agents : []
        const existingAgent = target.agents.find((a) => a?.orcaSessionId === activeSid)
        if (existingAgent) {
          existingAgent.dispatchAt = Date.now()
          existingAgent.state = 'working'
          existingAgent.updatedAt = Date.now()
        } else {
          target.agents.unshift({
            orcaSessionId: activeSid,dispatchAt:Date.now(),
            agent: node.agent,
            model: node.model,
            title: node.title,
            state: 'working',
            worktreeId: workDir ? `repo::${workDir}` : '',
            updatedAt: Date.now()
          })
        }
      }

      if ((launching || source) && node.parentId) queueMicrotask(()=>void questions.observe(readState().pages,collectLiveSessionMap()))
      broadcastChanged()
      if (!onGroupReceipt) return buildSnapshot()
    } catch (error) {
      claim?.finish(error)
      if (!node.orcaSessionId && node.extraParentIds?.length) messageQueue.setPaused(input,true)
      throw error
    } finally {
      dispatchHosts.delete(lockKey)
      runningNodeLocks.delete(lockKey)
    }
  }

  const drainMessageQueues=routing.queueDrain({
    disabled:process.env.MINDFLOW_DISABLE_QUEUE_DRAIN==='1',messageQueue,taskWorker,
    locked:(key,sid)=>runningNodeLocks.has(key) || dispatchJobToWorker.busy(sid)
  })
  inbox=attachFeishuInbox(server,{dataDir,file:botFile,read:()=>readState(false),workers,submit:submitJob,
    runNode:(input,confirm)=>executeNodeRun(input,undefined,confirm),channelFactory:feishuChannelFactory,secrets:[authToken,adminToken],pendingJobs})
  function claimJobs(entry) {
    const jobs=routing.claim(entry)
    return inbox ? inbox.checkClaims(jobs,entry.id) : jobs
  }
  const planTimer=setInterval(()=>{ plans.tick(); void drainMessageQueues() },2000)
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
