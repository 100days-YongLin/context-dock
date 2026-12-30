import {quotaHost,safeQuota,localQuota} from './direct-quota-rpc.mjs'
import {standaloneInput} from './standalone.mjs'
import { requireManaged, requireCurrentPrompt } from './codex-native.mjs'
import { canvasAction, saveCanvasFile, inspectCanvasDoc } from './images.mjs'
import * as canvasFeishu from './feishu-sync.mjs'
import { execFile } from 'node:child_process'
import os from 'node:os'
import { executable } from './direct-catalog-cli.mjs'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  bindFeishuUrlToContext,
  convertAllUnboundMdsToFeishu,
  convertLocalMdToFeishuDoc,
  syncFeishuContextsIfChanged
} from './feishu-sync.mjs'
import {
  launchAiContextBootstrap,
  launchWithContext,
  openPathTarget,
  pickMacPath, pickMacFiles,
  queryOrcaProjectsAndWorkspaces
} from './macos-bridge.mjs'
import {
  localBots, previewLocalBotCard, localFileRoute,
  focusNativeOrcaSession,
  getMindflowSnapshot,
  manageLocalMindflowQueue,
  mutateMindflowGraph,
  readMindflowNodeChat,
  readMindflowImage, downloadMindflowFile,
  runLocalMindflowPlan,
  stopMindflowNode,
  pollLocalQuestions, runOrSteerMindflowNode,
  spawnLocalMindflowSubagent
} from './mindflow-core.mjs'
import { resolveDroppedFilesLocal, readClipboardFilesLocal, listWorkspaceFilesLocal, readTaskFile, resolveTaskPath } from './attachments-local.mjs'
import {
  callRemoteHubIfEnabled as requestRemoteHub, bridgedFileDirectory,
  readRemoteHubConfig,
  getHubConfig,
  setHubConfig,
  triggerEmbeddedHeartbeat
} from './remote-hub-bridge.mjs'

const execFileAsync = promisify(execFile)
import {
  addFileContext,
  clearSelections,
  compileActiveContext,
  copyNodeContexts,
  createNode,
  deleteContextItem,
  deleteNode,
  ensureSessionNode,
  getFullSnapshot,
  getMountedVaultDir,
  listDirectoryEntries,
  pasteNodeContexts,
  recordTaskOutput,
  saveVaultState,
  selectNodeWithAncestors,
  setFocusedNode,
  setMountedVaultDir,
  syncOrcaProjects,
  toggleContextKey,
  toggleGlobalPin,
  updateNodeWorkDir,
  upsertMarkdownContext
} from './vault-core.mjs'

export async function callRemoteHubIfEnabled(vaultDir,action,input={},options) {
  try {
    return await requestRemoteHub(vaultDir,action,input,options)
  } catch (err) {
    if (!String(err?.message).includes('Hub action not supported: '+action)) throw err
    // Only an explicit unsupported-action reply is safe to retry. Never resolve a
    // remote bot ID against local storage or forward a masked credential.
    if (action==='mindflow.testBotTarget') {
      const supplied=input.mode==='app'?input.appSecret:input.webhookUrl || input.hookToken
      if (typeof supplied==='string' && supplied.trim() && !/[•*]/.test(supplied)) {
        const {botId,id,...draft}=input
        return localBots(vaultDir).test(draft)
      }
    }
    throw Error('远端 Hub 服务版本较旧，请重启/更新远端 Hub 后重试（'+action+'）')
  }
}

function localFileDirectory(vaultDir,input,extra) {
  if (extra.localDashboard===false) throw Error('仅限本机 Dashboard 打开文件')
  const {host,sessionHost,pageId,nodeId,workDir=''}=input
  // Old chat links and resource cards sent only a path and optional directory.
  if (!host && !sessionHost && !pageId && !nodeId && !input.expectedSessionId) return workDir
  const cfg=getHubConfig(vaultDir)
  function checkHost(value) {
    if (value && value!==cfg.workerId && !['local','auto'].includes(value)) throw Error('仅可在文件所属设备打开')
  }
  checkHost(host)
  checkHost(sessionHost)
  if (!pageId && !nodeId && !input.expectedSessionId) return workDir
  if (cfg.enabled) return bridgedFileDirectory(vaultDir,cfg,input)
  const route=localFileRoute(vaultDir,input)
  checkHost(route.host)
  return route.workDir
}

// Only the strict same-origin Dashboard route supplies the login flag.
async function dashboardLogin(vaultDir,input,extra) {
  const denied=()=>Object.assign(Error('仅限本机 Dashboard 登录，请在目标设备运行 agy login'),{statusCode:403})
  if (extra.localDashboard!==true || extra.directLogin!==true || extra.clientOnly || extra.workerHub) throw denied()
  if (!input || typeof input!=='object' || Array.isArray(input) || Object.keys(input).length!==2 ||
      !Object.hasOwn(input,'agent') || !Object.hasOwn(input,'host') || input.agent!=='antigravity' ||
      typeof input.host!=='string' || !input.host || input.host==='auto') throw Error('无效的登录请求')
  const cfg=getHubConfig(vaultDir)
  if (input.host!==(cfg.enabled ? cfg.workerId : 'local')) throw denied()

  // Match the catalog, but never launch a custom PATH wrapper or a command from the request.
  const file=executable('agy')
  if (process.platform!=='darwin' || !file || !path.isAbsolute(file) ||
      ![path.join(os.homedir(),'.local/bin/agy'),'/opt/homebrew/bin/agy','/usr/local/bin/agy'].includes(file))
    throw Error('无法打开本机登录，请在目标设备运行 agy login')
  const script=`on run argv
  set cli to quoted form of (item 1 of argv)
  tell application id "com.apple.Terminal"
    do script (cli & " login")
    activate
  end tell
end run`
  try {
    await execFileAsync('/usr/bin/osascript',['-e',script,file],{
      env:{PATH:'/usr/bin:/bin'},timeout:30000
    })
  } catch {
    throw Error('无法确认终端已打开，请检查终端或在目标设备运行 agy login')
  }
  return {opened:true}
}

async function dashboardExecution(vaultDir,action,input,extra) {
  if (extra.localDashboard!==true || extra.clientOnly || extra.workerHub)
    throw Object.assign(Error('仅限本机 Dashboard 选择执行设备'),{statusCode:403})
  if (action==='mindflow.getLocalQuota') {
    if (!input || Array.isArray(input) || Object.keys(input).length!==2 ||
        !Object.hasOwn(input,'host') || !Object.hasOwn(input,'agent') ||
        !['codex','antigravity'].includes(input.agent)) throw Error('请选择本机额度引擎')
    const host=quotaHost({host:input.host}),agent=input.agent
    const cfg=readRemoteHubConfig(vaultDir)
    if (cfg.enabled ? host==='local' || host!==cfg.workerId : host!=='local')
      throw Object.assign(Error('仅可查询本机执行设备'),{statusCode:403})
    const result=await localQuota(agent)
    const current=readRemoteHubConfig(vaultDir)
    if (getMountedVaultDir()!==vaultDir || ['enabled','hubUrl','token','workerId'].some(k=>cfg[k]!==current[k]))
      throw Error('工作区或连接已切换，请刷新')
    return {host,[agent]:safeQuota(result)[agent]}
  }
  if (action==='mindflow.getQuota') {
    const host=quotaHost(input)
    const cfg=readRemoteHubConfig(vaultDir)
    if (host==='local' && cfg.enabled) throw Error('请选择 Hub 执行设备')
    if (host!=='local' && (!cfg.enabled || !cfg.token)) throw Error('需要 Hub 管理连接')
    try {
      const result=host==='local' ? await localQuota()
        : await requestRemoteHub(vaultDir,action,{host},{localDashboard:true,clientOnly:true,workerHub:cfg})
      const current=readRemoteHubConfig(vaultDir)
      if (getMountedVaultDir()!==vaultDir || ['enabled','hubUrl','token','workerId'].some(k=>cfg[k]!==current[k]) ||
          (host!=='local' && result?.host!==host)) throw Error()
      return {host,...safeQuota(result)}
    } catch { return {host,...safeQuota()} }
  }
  const write=action==='mindflow.configureExecution'
  const fields=['pageId','nodeId','expectedSessionId','includeChildren','agent']
  if (write) fields.push('workerId','model','effort','backgroundBrowser')
  const id=value=>typeof value==='string' && value.length>0 && value.length<=256 && value.trim()===value
  if (!input || typeof input!=='object' || Array.isArray(input) || Object.keys(input).some(k=>!fields.includes(k)) ||
      !id(input.pageId) || !id(input.nodeId) || (input.expectedSessionId!=='' && !id(input.expectedSessionId)) ||
      (input.includeChildren!==undefined && typeof input.includeChildren!=='boolean') ||
      (input.agent!==undefined && (!['codex','antigravity'].includes(input.agent) ||
        input.includeChildren===true || (write && input.includeChildren!==false))) ||
      (write && (!id(input.workerId) || !id(input.model) ||
        (input.effort!==undefined && typeof input.effort!=='string') ||
        (input.backgroundBrowser!==undefined && typeof input.backgroundBrowser!=='boolean'))))
    throw Error('请核对任务、会话和执行设备选项')

  const cfg=readRemoteHubConfig(vaultDir)
  if (!cfg.enabled || !cfg.hubUrl || !cfg.token) throw Error('请先配置 Hub 管理连接')
  // Pin the configured connection. Never start a Worker, retry a write, or
  // return Hub diagnostics, connection metadata or arbitrary nested fields.
  try {
    const result=await requestRemoteHub(vaultDir,action,input,{clientOnly:true,workerHub:cfg})
    if (getMountedVaultDir()!==vaultDir) throw Error()
    const current=readRemoteHubConfig(vaultDir)
    if (['enabled','hubUrl','token','workerId'].some(k=>cfg[k]!==current[k]) ||
        !Array.isArray(result?.workers) || !result.effective || (write && result.effective.workerId!==input.workerId) ||
        (write && input.agent!==undefined && result.effective.agent!==input.agent))
      throw Error()
    const safeText=value=>{
      if (typeof value!=='string') return false
      if (value.includes(cfg.token)) throw Error()
      return true
    }
    const pick=(row,keys)=>Object.fromEntries(keys.filter(k=>typeof row[k]==='boolean' || safeText(row[k]))
      .map(k=>[k,row[k]]))
    const workers=result.workers.map(w=>({
      ...pick(w,['workerId','label','online','ready','reason','backgroundBrowser','accessMode']),
      models:(w.models || []).map(m=>({...pick(m,['id','label','isDefault','defaultEffort']),
        efforts:(m.efforts || []).filter(safeText)}))
    }))
    const effective=pick(result.effective,['workerId','agent','model','effort','backgroundBrowser'])
    return {workers,effective,affectedCount:Number.isSafeInteger(result.affectedCount)?result.affectedCount:1}
  } catch {
    throw Error(write?'设备切换未确认，请刷新核对后再发送':'无法读取执行设备，请检查 Hub 管理连接和会话绑定')
  }
}

export async function dispatchHubAction(action, payload = {}, extra = {}) {
  payload=standaloneInput(action,payload)
  let vaultDir = getMountedVaultDir()

  switch (action) {
    case 'mindflow.loginDirect':
      return dashboardLogin(vaultDir,payload,extra)
    case 'mindflow.getLocalQuota':
    case 'mindflow.getQuota':
    case 'mindflow.executionCatalog':
    case 'mindflow.configureExecution':
      return dashboardExecution(vaultDir,action,payload,extra)

    case 'vault.getSnapshot': {
      return getFullSnapshot(vaultDir)
    }

    case 'vault.syncOrca': {
      const orcaProjects = extra.orcaProjects
      const orcaWorkspaces = extra.orcaWorkspaces
      if (Array.isArray(orcaProjects)) {
        return syncOrcaProjects(vaultDir, orcaProjects, orcaWorkspaces || [])
      }
      const queried = await queryOrcaProjectsAndWorkspaces()
      return syncOrcaProjects(vaultDir, queried.projects, queried.workspaces)
    }

    case 'vault.switchMount': {
      let nextPath = payload?.vaultDir || ''
      if (!nextPath && payload?.pickNative) {
        const picked = await pickMacPath({
          mode: 'folder',
          prompt: '选择 ContextDock 统一挂载主目录 (ContextVault)',
          defaultDir: path.dirname(vaultDir)
        })
        if (picked.cancelled || !picked.path) {
          return getFullSnapshot(vaultDir)
        }
        nextPath = picked.path
      }
      if (nextPath) {
        vaultDir = setMountedVaultDir(nextPath)
      }
      return getFullSnapshot(vaultDir)
    }

    case 'vault.pickFolder': {
      return await pickMacPath({
        mode: payload?.mode === 'file' ? 'file' : 'folder',
        prompt: payload?.prompt || '选择目录或文件',
        defaultDir: payload?.defaultDir || vaultDir
      })
    }

    case 'node.focus': {
      return setFocusedNode(
        vaultDir,
        payload?.nodeId || '_global',
        payload?.workspaceId || '',
        payload?.workDir || ''
      )
    }

    case 'node.create': {
      if (!payload?.title || !String(payload.title).trim()) {
        throw new Error('请输入节点名称')
      }
      return createNode(vaultDir, {
        parentNodeId: payload.parentNodeId || '',
        title: String(payload.title),
        workDir: payload.workDir || ''
      })
    }

    case 'node.update': {
      return updateNodeWorkDir(vaultDir, {
        nodeId: payload.nodeId,
        workDir: payload.workDir,
        title: payload.title
      })
    }

    case 'node.delete': {
      return deleteNode(vaultDir, { nodeId: payload.nodeId })
    }

    case 'node.selectWithAncestors': {
      return selectNodeWithAncestors(vaultDir, { nodeId: payload.nodeId })
    }

    case 'context.upsertMd': {
      if (!payload?.title || !String(payload.title).trim()) {
        throw new Error('请输入上下文标题')
      }
      const targetNodeId = String(payload.nodeId || '_global')
      if (targetNodeId.startsWith('session/')) {
        ensureSessionNode(vaultDir, {
          nodeId: targetNodeId,
          title: payload.sessionTitle ? String(payload.sessionTitle) : '',
          workDir: payload.workDir ? String(payload.workDir) : ''
        })
      }
      return upsertMarkdownContext(vaultDir, {
        nodeId: targetNodeId,
        title: String(payload.title),
        oldFileName: payload.oldFileName || '',
        content: String(payload.content || ''),
        autoPin: payload.autoPin,
        checked: payload.checked !== false
      })
    }

    case 'context.addFile': {
      const targetNodeId = String(payload?.nodeId || '_global')
      if (targetNodeId.startsWith('session/')) {
        ensureSessionNode(vaultDir, {
          nodeId: targetNodeId,
          title: payload?.sessionTitle ? String(payload.sessionTitle) : '',
          workDir: payload?.workDir ? String(payload.workDir) : ''
        })
      }
      let targetPath = payload?.filePath || ''
      if (!targetPath && payload?.pickNative) {
        const snap = getFullSnapshot(vaultDir)
        const node = snap.nodes.find((n) => n.id === targetNodeId)
        const picked = await pickMacPath({
          mode: payload.pickMode === 'folder' ? 'folder' : 'file',
          prompt: `为「${node?.title || '本对话'}」选择上下文文件`,
          defaultDir: payload?.workDir || node?.workDir || vaultDir
        })
        if (picked.cancelled || !picked.path) {
          return snap
        }
        targetPath = picked.path
      }
      if (!targetPath) {
        throw new Error('请选择或输入有效的文件路径')
      }
      return addFileContext(vaultDir, {
        nodeId: targetNodeId,
        filePath: targetPath,
        label: payload.label || '',
        note: payload.note || '',
        copyToVault: Boolean(payload.copyToVault),
        checked: payload.checked !== false
      })
    }

    case 'context.browseWorkDir': {
      const snap = getFullSnapshot(vaultDir)
      const node = snap.nodes.find((n) => n.id === payload?.nodeId)
      const baseDir = payload?.baseDir || node?.workDir || vaultDir
      return listDirectoryEntries(baseDir, payload?.subRel || '')
    }

    case 'context.toggle': {
      return toggleContextKey(vaultDir, {
        key: payload.key,
        checked: payload.checked
      })
    }

    case 'context.togglePin': {
      return toggleGlobalPin(vaultDir, { key: payload.key })
    }

    case 'context.delete': {
      const snap = deleteContextItem(vaultDir, { key: payload.key })
      await triggerEmbeddedHeartbeat(vaultDir).catch(() => {})
      return snap
    }

    case 'context.clear': {
      return clearSelections(vaultDir, {
        keepGlobalPins: payload?.keepGlobalPins !== false
      })
    }

    case 'context.previewCompiled': {
      return compileActiveContext(vaultDir, {
        nodeId: payload?.nodeId || '',
        includeInlineTextFiles: false
      })
    }

    case 'file.open': {
      const targetPath = String(payload?.filePath || payload?.path || '').trim()
      if (!targetPath) {
        throw new Error('缺少要打开的文件路径')
      }
      return await openPathTarget({
        filePath: targetPath,
        fromChat:payload.fromChat===true || Boolean(payload.nodeId),
        mode: payload?.mode ?? 'orca',
        workDir: localFileDirectory(vaultDir,payload,extra)
      })
    }

    case 'clipboard.copy': {
      const text = String(payload?.text || '')
      await new Promise((resolve, reject) => {
        const proc = execFile('/usr/bin/pbcopy', [], (err) => {
          if (err) reject(err)
          else resolve(null)
        })
        proc.stdin?.end(text, 'utf8')
      })
      return { ok: true }
    }

    case 'mindflow.downloadTaskFile': {
      const remote=await callRemoteHubIfEnabled(vaultDir,action,payload,extra)
      if (remote) return remote
      if (getHubConfig(vaultDir).enabled) throw Error('远端未返回交付文件')
      return downloadMindflowFile(vaultDir,payload)
    }
    case 'mindflow.readTaskFile': {
      const remote=await callRemoteHubIfEnabled(vaultDir,action,payload,{clientOnly:true})
      if (remote) return remote
      if (getHubConfig(vaultDir).enabled) throw Error('远端未返回文件内容')
      if (payload.host && !['auto','local',getHubConfig(vaultDir).workerId].includes(payload.host)) throw Error('目标设备未接入 Hub，无法读取文件')
      return readTaskFile(payload)
    }
    case 'file.readText': {
      const workDir=localFileDirectory(vaultDir,payload,extra)
      if (payload.pathOnly===true) return {filePath:resolveTaskPath(payload.filePath,workDir)}
      return readTaskFile({...payload,workDir})
    }

    case 'output.record': {
      const res = recordTaskOutput(vaultDir, payload)
      return res.snapshot
    }

    case 'agent.launch': {
      requireManaged({agent:payload?.target})
      requireCurrentPrompt(payload?.prompt)
      await syncFeishuContextsIfChanged(vaultDir, { onlySelected: true }).catch(() => {})
      return await launchWithContext({
        vaultDir,
        nodeId: payload?.nodeId || '',
        target: payload?.target || 'orca-antigravity',
        prompt: payload?.prompt || '',
        focus: payload?.focus !== false
      })
    }

    case 'session.copy': {
      return copyNodeContexts(vaultDir, {
        nodeId: String(payload?.nodeId || ''),
        keys: Array.isArray(payload?.keys) ? payload.keys : []
      })
    }

    case 'session.paste': {
      return pasteNodeContexts(vaultDir, {
        targetNodeId: payload?.targetNodeId ? String(payload.targetNodeId) : '',
        tabId: payload?.tabId ? String(payload.tabId) : '',
        title: payload?.title ? String(payload.title) : '',
        workDir: payload?.workDir ? String(payload.workDir) : '',
        workspaceId: payload?.workspaceId ? String(payload.workspaceId) : ''
      })
    }

    case 'feishu.addUrl': {
      const targetNodeId = String(payload?.nodeId || '_global')
      if (targetNodeId.startsWith('session/')) {
        ensureSessionNode(vaultDir, {
          nodeId: targetNodeId,
          title: payload?.sessionTitle ? String(payload.sessionTitle) : '',
          workDir: payload?.workDir ? String(payload.workDir) : ''
        })
      }
      const bound = await bindFeishuUrlToContext(vaultDir, {
        nodeId: targetNodeId,
        url: String(payload?.url || ''),
        customTitle: payload?.customTitle ? String(payload.customTitle) : '',
        autoPin: typeof payload?.autoPin === 'boolean' ? payload.autoPin : undefined,
        checked: payload?.checked !== false
      })
      // 若已接入远端 Hub，立即推送最新素材架心跳，确保画布刷新即刻可见、零延迟
      await triggerEmbeddedHeartbeat(vaultDir).catch(() => {})
      return bound
    }

    case 'feishu.convertOne': {
      return await convertLocalMdToFeishuDoc(vaultDir, {
        key: String(payload?.key || ''),
        parentToken: payload?.parentToken ? String(payload.parentToken) : ''
      })
    }

    case 'feishu.convertAll': {
      return await convertAllUnboundMdsToFeishu(vaultDir, {
        nodeId: payload?.nodeId ? String(payload.nodeId) : '',
        onlySelected: Boolean(payload?.onlySelected),
        parentToken: payload?.parentToken ? String(payload.parentToken) : ''
      })
    }

    case 'feishu.syncChanged': {
      return await syncFeishuContextsIfChanged(vaultDir, {
        onlySelected: Boolean(payload?.onlySelected),
        nodeId: payload?.nodeId ? String(payload.nodeId) : '',
        force: Boolean(payload?.force),
        minCheckIntervalMs: payload?.force ? 0 : 3000
      })
    }

    case 'feishu.openUrl': {
      const url = String(payload?.url || '').trim()
      if (!url.startsWith('https://') && !url.startsWith('http://')) {
        throw new Error('无效的飞书文档链接')
      }
      await execFileAsync('/usr/bin/open', [url])
      return { ok: true }
    }

    case 'mindflow.getHubConfig': {
      return getHubConfig(vaultDir)
    }

    case 'mindflow.setHubConfig': {
      return await setHubConfig(vaultDir, payload || {})
    }

    case 'mindflow.getSnapshot': {
      try {
        const remote = await callRemoteHubIfEnabled(vaultDir, 'mindflow.getSnapshot', payload || {}, extra)
        if (remote) return remote
      } catch (err) {
        if (payload?.refreshDirect || payload?.forceCatalog) throw err
        // The desktop reconnect overlay retains its own last remote graph.
        // Avoid local catalog discovery and graph writes on that failure path.
        const localFallback = extra.localDashboard
          ? {hubMode:'remote-bridged',pages:[],plans:[],orcaSessions:[],catalog:{hosts:[],models:[],projects:[]}}
          : await getMindflowSnapshot(vaultDir,{notifyBots:false})
        return {
          ...localFallback,
          remoteUnavailable: true,
          hubConfig: {
            ...getHubConfig(vaultDir),
            connected: false,
            lastError: err instanceof Error ? err.message : String(err)
          }
        }
      }
      const localSnap = await getMindflowSnapshot(vaultDir, {
        forceCatalog: Boolean(payload?.forceCatalog),refreshDirect:payload?.refreshDirect===true,host:payload?.host
      })
      return {
        ...localSnap,
        hubConfig: getHubConfig(vaultDir)
      }
    }

    case 'mindflow.plan': {
      const remote = await callRemoteHubIfEnabled(vaultDir,'mindflow.plan',payload || {},extra)
      return remote || runLocalMindflowPlan(vaultDir,payload || {})
    }
    case 'mindflow.readImage': {
      const remote=await callRemoteHubIfEnabled(vaultDir,'mindflow.readImage', payload || {}, extra)
      return remote || readMindflowImage(vaultDir,payload || {})
    }
    case 'mindflow.previewBotCard':
    case 'mindflow.sendBotNotification': {
      const remote=await callRemoteHubIfEnabled(vaultDir,action,payload,{clientOnly:true})
      if (remote) return remote
      if (action==='mindflow.previewBotCard') return previewLocalBotCard(vaultDir,payload)
      return localBots(vaultDir).sendManual(payload)
    }
    case 'mindflow.testBotTarget': {
      const remote=await callRemoteHubIfEnabled(vaultDir,action,payload)
      return remote || localBots(vaultDir).test(payload)
    }
    case 'mindflow.mutate': {
      requireManaged(payload.payload || payload)
      const remote=await callRemoteHubIfEnabled(vaultDir,'mindflow.mutate',payload || {},extra)
      if (remote) return remote
      const localSnap = await mutateMindflowGraph(vaultDir, {
        op: String(payload?.op || ''),
        payload: (payload?.payload && typeof payload.payload === 'object'
          ? payload.payload
          : payload) || {}
      })
      return { ...localSnap, hubConfig: getHubConfig(vaultDir) }
    }

    case 'mindflow.spawnSubagent': {
      requireManaged(payload)
      const remote = await callRemoteHubIfEnabled(vaultDir, 'mindflow.spawnSubagent', payload || {}, extra)
      const result = remote || await spawnLocalMindflowSubagent(vaultDir, payload || {})
      // The child already exists. A failed watcher notification must not invite a second launch.
      try { saveVaultState(vaultDir, {}) }
      catch { console.warn('子代理已派发，资料库刷新通知失败，请手动刷新画布。') }
      return remote || {
        ...result,
        snapshot: { ...result.snapshot, hubConfig: getHubConfig(vaultDir) }
      }
    }

    case 'vault.pickFiles':
      return pickMacFiles(payload)
    case 'clipboard.resolveDroppedFiles':
    case 'clipboard.readFiles': {
      const config=getHubConfig(vaultDir)
      const host=config.enabled?config.workerId:'local'
      if (config.enabled && payload.host && !['local','auto',host].includes(payload.host)) {
        const remote=await callRemoteHubIfEnabled(vaultDir,action,payload,{clientOnly:true})
        if (!remote) throw Error('目标设备不可用')
        return remote
      }
      const result=action==='clipboard.readFiles'?await readClipboardFilesLocal(payload):await resolveDroppedFilesLocal(payload)
      return {...result,host}
    }

    case 'mindflow.createCanvasFileNode':
    case 'mindflow.inspectFeishuResource': {
      const remote = await callRemoteHubIfEnabled(vaultDir,action,payload || {},extra)
      if (remote) return remote
      return canvasAction(action,payload,{
        snapshot:await getMindflowSnapshot(vaultDir),
        mutate:async(op,payload)=>({...await mutateMindflowGraph(vaultDir,{op,payload}),hubConfig:getHubConfig(vaultDir)}),
        job:(type,data)=>type==='saveCanvasFile' ? {...saveCanvasFile(data.file,{vaultDir}),host:'local'} : inspectCanvasDoc(data.url,canvasFeishu)
      })
    }
    case 'mindflow.listWorkspaceFiles': {
      const remote = await callRemoteHubIfEnabled(vaultDir, 'mindflow.listWorkspaceFiles', payload || {})
      if (remote) return remote
      return await listWorkspaceFilesLocal({ workDir: payload?.workDir || '' })
    }

    case 'mindflow.stopNode':
    case 'mindflow.queue': {
      const remote = await callRemoteHubIfEnabled(vaultDir, action, payload || {}, extra)
      if (remote) return remote
      const localOut = await (action==='mindflow.stopNode' ? stopMindflowNode : manageLocalMindflowQueue)(vaultDir, payload || {})
      return {
        ...localOut,
        snapshot: { ...localOut.snapshot, hubConfig: getHubConfig(vaultDir) }
      }
    }

    case 'mindflow.replyChildQuestion': {
      const remote=await callRemoteHubIfEnabled(vaultDir,'mindflow.replyChildQuestion',payload,extra)
      return remote || pollLocalQuestions(vaultDir,payload)
    }
    case 'mindflow.runNode': {
      requireManaged(payload)
      const remote = await callRemoteHubIfEnabled(vaultDir, 'mindflow.runNode', payload || {}, extra)
      if (remote) return remote
      if (extra.localDashboard && payload?.answerQuestion && !payload.questionId)
        throw Error('缺少原问题标识，请刷新后再答复')
      const localSnap = await runOrSteerMindflowNode(vaultDir, {
        pageId: String(payload?.pageId || ''),
        nodeId: String(payload?.nodeId || ''),
        promptOverride: payload?.promptOverride || '',
        subagentLaunch:payload?.subagentLaunch,
        workflow:payload?.workflow,
        questionRelay:payload?.questionRelay,
        images: payload?.images,
        files: payload?.files,
        steer: payload?.steer ?? false,
        expectedTurnId: payload?.expectedTurnId,
        targetWorkDir: payload?.targetWorkDir,
        runtime: payload?.runtime,
        requestId: payload?.requestId,
        questionId: payload?.questionId,
        answerQuestion: payload?.answerQuestion===true,
        expectedSessionId: payload?.expectedSessionId,
        dispatchedBy: payload?.dispatchedBy,
        forceNewLaunch: Boolean(payload?.forceNewLaunch)
      })
      return { ...localSnap, hubConfig: getHubConfig(vaultDir) }
    }

    case 'mindflow.readLocalChat':
      if (extra.localDashboard!==true || extra.clientOnly || extra.workerHub)
        throw Object.assign(Error('仅限本机 Dashboard 读取历史'),{statusCode:403})
      return requestRemoteHub(vaultDir,action,payload,extra)
    case 'mindflow.readChat': {
      const remote = await callRemoteHubIfEnabled(vaultDir, 'mindflow.readChat', payload || {}, extra)
      if (remote) return remote
      return await readMindflowNodeChat(vaultDir, {
        localDashboard:extra.localDashboard,cursor:payload?.cursor, expectedSessionId:payload?.expectedSessionId,
        pageId: String(payload?.pageId || ''),
        nodeId: String(payload?.nodeId || '')
      })
    }

    case 'mindflow.focusNative': {
      const remote = await callRemoteHubIfEnabled(vaultDir, 'mindflow.focusNative', payload || {}, extra)
      if (remote) return remote
      return await focusNativeOrcaSession(vaultDir, {
        pageId: String(payload?.pageId || ''),
        nodeId: String(payload?.nodeId || '')
      })
    }

    case 'context.aiPopulate': {
      return await launchAiContextBootstrap({
        vaultDir,
        nodeId: payload?.nodeId || '',
        scope: payload?.scope || 'self',
        agent: payload?.agent || 'antigravity',
        focus: Boolean(payload?.focus)
      })
    }

    default:
      throw new Error(`Unsupported ContextDock action: ${action}`)
  }
}
