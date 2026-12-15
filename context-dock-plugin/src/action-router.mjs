import {desktopBindings} from './team.mjs'
import { computerPin } from './handoff.mjs'
import {nativeSessions,authorizeImport,openDesktop} from './codex-native.mjs'
import { canvasAction, saveCanvasFile, inspectCanvasDoc } from './images.mjs'
import * as canvasFeishu from './feishu-sync.mjs'
import { execFile } from 'node:child_process'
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
  readMindflowRaw, localBots, previewLocalBotCard,
  focusNativeOrcaSession,
  getMindflowSnapshot,
  manageLocalMindflowQueue,
  mutateMindflowGraph,
  readMindflowNodeChat,
  readMindflowImage,
  runLocalMindflowPlan,
  stopMindflowNode,
  pollLocalQuestions, runOrSteerMindflowNode,
  spawnLocalMindflowSubagent
} from './mindflow-core.mjs'
import { resolveDroppedFilesLocal, readClipboardFilesLocal, listWorkspaceFilesLocal, readTaskFile } from './attachments-local.mjs'
import {
  callRemoteHubIfEnabled as requestRemoteHub,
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
    throw Error('远端 Ubuntu Hub 服务版本较旧，请重启/更新远端 Hub 后重试（'+action+'）')
  }
}

export async function dispatchHubAction(action, payload = {}, extra = {}) {
  let vaultDir = getMountedVaultDir()

  switch (action) {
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
        fromChat:payload.fromChat===true,
        mode: payload?.mode || 'orca',
        workDir: payload?.workDir || ''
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

    case 'mindflow.readTaskFile': {
      const remote=await callRemoteHubIfEnabled(vaultDir,action,payload,{clientOnly:true})
      if (remote) return remote
      if (getHubConfig(vaultDir).enabled) throw Error('远端未返回文件内容')
      if (payload.host && !['auto','local',getHubConfig(vaultDir).workerId].includes(payload.host)) throw Error('目标设备未接入 Hub，无法读取文件')
      return readTaskFile(payload)
    }
    case 'file.readText':
      return readTaskFile(payload)

    case 'output.record': {
      const res = recordTaskOutput(vaultDir, payload)
      return res.snapshot
    }

    case 'agent.launch': {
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
      // 若已接入远端 Ubuntu Hub，立即推送最新素材架心跳，确保画布刷新即刻可见、零延迟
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
        const localFallback = await getMindflowSnapshot(vaultDir, {
          notifyBots:false,
          forceCatalog: Boolean(payload?.forceCatalog)
        })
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
        forceCatalog: Boolean(payload?.forceCatalog)
      })
      return {
        ...localSnap,
        hubConfig: getHubConfig(vaultDir)
      }
    }

    case 'mindflow.plan': {
      const remote = await callRemoteHubIfEnabled(vaultDir,'mindflow.plan',payload || {})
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
    case 'mindflow.nativeSessions': {
      if (!extra.localDashboard) throw Error('请从所属本机 Dashboard 选择 Codex 会话')
      const snapshot=await callRemoteHubIfEnabled(vaultDir,'mindflow.getSnapshot',{},extra) || readMindflowRaw(vaultDir)
      const desktop=desktopBindings(snapshot.pages)
      return (await nativeSessions()).map(t=>desktop.has(t.orcaSessionId)?{...t,agent:'codex-desktop',model:'desktop'}:t)
    }
    case 'mindflow.openDesktop':
      if (!extra.localDashboard) throw Error('请从所属本机 Dashboard 打开 Codex')
      return openDesktop(await dispatchHubAction('mindflow.getSnapshot',{},extra),payload)
    case 'mindflow.mutate': {
      const desktop=payload.agent==='codex-desktop' && ['addNode','importSession'].includes(payload.op)
      const importing=payload.op==='importSession' && (desktop || payload.agent==='codex-native')
      if (payload.payload?.agent==='codex-desktop' || desktop && (!extra.localDashboard || payload.payload)) throw Error('仅限本机 Dashboard 操作 Codex Desktop')
      let desktopHost
      if (desktop || importing) {
        const cfg=getHubConfig(vaultDir)
        const host=cfg.enabled?cfg.workerId:'local'
        if (desktop && payload.host && payload.host!==host) throw Error('桌面节点所属设备已变化')
        if (desktop && (payload.files?.length || payload.images?.length)) throw Error('Codex Desktop 不支持附件')
        if (desktop) desktopHost=host
        const t=importing ? await authorizeImport(payload.orcaSessionId,{desktopOnly:desktop}) : null
        payload={...payload,host,workDir:t?.cwd || '',model:desktop?'desktop':payload.model || t.model || 'desktop'}
      }
      const remote = await callRemoteHubIfEnabled(vaultDir,desktop?'mindflow.desktopMutate':'mindflow.mutate',payload || {},extra)
      if (remote) {
        if (importing) {
          await triggerEmbeddedHeartbeat(vaultDir).catch(()=>{})
          void triggerEmbeddedHeartbeat(vaultDir).catch(()=>{})
        }
        return remote
      }
      if (desktopHost && desktopHost!=='local') throw Error('桌面节点所属设备已变化')
      const localSnap = await mutateMindflowGraph(vaultDir, {
        desktopHost:desktopHost || (extra.localDashboard && payload.op==='updateNode'?'local':undefined),
        op: String(payload?.op || ''),
        payload: (payload?.payload && typeof payload.payload === 'object'
          ? payload.payload
          : payload) || {}
      })
      return { ...localSnap, hubConfig: getHubConfig(vaultDir) }
    }

    case 'mindflow.spawnSubagent': {
      if (payload.agent==='codex-desktop' || String(payload.modelQuery).startsWith('codex-desktop::')) throw Error('Codex Desktop 不支持自动派发子任务')
      const remote = await callRemoteHubIfEnabled(vaultDir, 'mindflow.spawnSubagent', payload || {}, extra)
      if (remote) {
        saveVaultState(vaultDir, {})
        return remote
      }
      const localRes = await spawnLocalMindflowSubagent(vaultDir, payload || {})
      saveVaultState(vaultDir, {})
      return {
        ...localRes,
        snapshot: { ...localRes.snapshot, hubConfig: getHubConfig(vaultDir) }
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
      const pin=computerPin(payload || {})
      if (pin) {
        const cfg=getHubConfig(vaultDir)
        const worker=cfg.mode==='remote-bridged' ? cfg.workerId : 'local'
        if (pin.host!==worker) throw Error('电脑操控本机设备已变化，请重新核对')
      }
      const remote = await callRemoteHubIfEnabled(vaultDir, 'mindflow.runNode', payload || {}, extra)
      if (remote) return remote
      if (pin && pin.host!=='local') throw Error('无法确认电脑操控派发结果，请核对原设备')
      const localSnap = await runOrSteerMindflowNode(vaultDir, {
        computerTarget:pin,
        pageId: String(payload?.pageId || ''),
        nodeId: String(payload?.nodeId || ''),
        promptOverride: payload?.promptOverride ? String(payload.promptOverride) : '',
        images: payload?.images,
        files: payload?.files,
        steer: Boolean(payload?.steer),
        answerQuestion: payload?.answerQuestion===true,
        expectedSessionId: payload?.expectedSessionId,
        forceNewLaunch: Boolean(payload?.forceNewLaunch)
      })
      return { ...localSnap, hubConfig: getHubConfig(vaultDir) }
    }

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
