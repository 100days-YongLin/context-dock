import fs from 'node:fs'
import { resolveTaskPath } from './attachments-local.mjs'
import type { OrcaWorkerApi } from 'orca/worker'
import { dispatchHubAction } from './action-router.mjs'
import { broadcastVaultSnapshot, ensureDashboardServer, READ_ONLY_ACTIONS, stopDashboardServer } from './dashboard-server.mjs'
import { openOrcaBrowserTab } from './macos-bridge.mjs'
import './protocol'
import {
  stopEmbeddedRemoteWorker,
  syncEmbeddedRemoteWorker
} from './remote-hub-bridge.mjs'
import {
  ensureSessionNode,
  getFullSnapshot,
  getMountedVaultDir,
  isNodeInActiveScope,
  readOrcaActiveTabForPath,
  resolveNodeForWorkspace,
  setFocusedNode,
  syncOrcaProjects,
  type FocusedDialogDto,
  type VaultSnapshotDto
} from './vault-core.mjs'

let diskWatcher: fs.FSWatcher | null = null
let debounceTimer: ReturnType<typeof setTimeout> | null = null
let statusPollTimer: ReturnType<typeof setInterval> | null = null
let lastRunningSignature = ''
let lastAutoFollowedDialogWt = ''
let cachedLiveFocusContext: {
  workspaceId?: string
  branch: string
  displayName: string
  terminals: { id: string; title?: string }[]
} | null = null

interface CachedWorkspaceInfo {
  id: string
  name: string
  path: string
  hostId: string | null
  projectId: string | null
  state?: 'working' | 'permission' | 'done' | 'active' | 'inactive'
}

const workspaceCache = new Map<string, CachedWorkspaceInfo>()

function isWslPath(p: string): boolean {
  const lower = p.toLowerCase()
  return (
    lower.startsWith('\\\\wsl.localhost\\') ||
    lower.startsWith('\\\\wsl$\\') ||
    lower.startsWith('//wsl.localhost/')
  )
}

export default function activate(orca: OrcaWorkerApi) {
  function enrichWithLiveStatus(rawSnap: VaultSnapshotDto): VaultSnapshotDto {
    const nodeRunCount = new Map<string, number>()
    const nodeStateMap = new Map<string, 'working' | 'permission'>()
    const runningWorkspaces: NonNullable<VaultSnapshotDto['runningWorkspaces']> = []

    for (const ws of workspaceCache.values()) {
      if (ws.state !== 'working' && ws.state !== 'permission') continue
      const matchedId = resolveNodeForWorkspace(rawSnap.vaultDir, {
        workspaceId: ws.id,
        workspaceName: ws.name,
        cwd: ws.path
      })
      const nodeId = matchedId && matchedId !== '_global' ? matchedId : ''
      const matchedNode = nodeId ? rawSnap.nodes.find((n) => n.id === nodeId) : undefined
      const rootId = nodeId ? nodeId.split('/')[0] : ''
      const rootNode = rawSnap.nodes.find((n) => n.id === rootId)

      runningWorkspaces.push({
        workspaceId: ws.id,
        name: ws.name,
        projectTitle: matchedNode?.title || ws.name || rootNode?.title || '工作区',
        nodeId: nodeId || '_global',
        state: ws.state
      })

      if (nodeId) {
        const parts = nodeId.split('/')
        for (let i = 1; i <= parts.length; i++) {
          const anc = parts.slice(0, i).join('/')
          nodeRunCount.set(anc, (nodeRunCount.get(anc) || 0) + 1)
          const prev = nodeStateMap.get(anc)
          if (ws.state === 'permission' || !prev) {
            nodeStateMap.set(anc, ws.state)
          }
        }
      }
    }

    let focusedDialog: FocusedDialogDto | null = null
    // Prefer globally newest visited tab/worktree from Orca session (tracks Sessions sidebar switches too!)
    const globalNewestTab = readOrcaActiveTabForPath()
    if (globalNewestTab || cachedLiveFocusContext) {
      const ctx = cachedLiveFocusContext
      const rawWtId = globalNewestTab?.worktreeId || ctx?.workspaceId || ''
      let ws = rawWtId ? workspaceCache.get(rawWtId) : undefined
      if (!ws && (rawWtId || globalNewestTab?.workDir)) {
        for (const candidate of workspaceCache.values()) {
          if (
            (rawWtId &&
              (candidate.id === rawWtId ||
                candidate.id.endsWith(':' + rawWtId) ||
                candidate.id.endsWith('/' + rawWtId))) ||
            (globalNewestTab?.workDir && candidate.path === globalNewestTab.workDir)
          ) {
            ws = candidate
            break
          }
        }
      }
      const activeWtId = ws?.id || rawWtId
      const effectivePath = globalNewestTab?.workDir || ws?.path || ''

      let matchedNodeId = '_global'
      if (globalNewestTab?.tabId) {
        matchedNodeId = ensureSessionNode(rawSnap.vaultDir, {
          tabId: globalNewestTab.tabId,
          title: globalNewestTab.tabTitle || ws?.name || '当前对话',
          workDir: effectivePath,
          workspaceId: activeWtId,
          agent: globalNewestTab.agent || ''
        })
        if (!rawSnap.nodes.some((n) => n.id === matchedNodeId)) {
          rawSnap = getFullSnapshot(rawSnap.vaultDir)
        }
      } else {
        matchedNodeId =
          resolveNodeForWorkspace(rawSnap.vaultDir, {
            workspaceId: activeWtId,
            workspaceName: ws?.name || ctx?.displayName || '',
            cwd: effectivePath
          }) || '_global'
      }

      const terminalFallbackTitle =
        ctx?.terminals && ctx.terminals.length > 0
          ? ctx.terminals[0].title || '终端会话'
          : ''

      const liveState: 'working' | 'permission' | 'idle' =
        ws?.state === 'working'
          ? 'working'
          : ws?.state === 'permission'
            ? 'permission'
            : 'idle'

      const breadcrumb =
        matchedNodeId === '_global'
          ? ws?.name || ctx?.displayName || '未关联项目'
          : matchedNodeId.split('/').join(' ▸ ')

      focusedDialog = {
        workspaceId: activeWtId,
        workspaceName: ws?.name || ctx?.displayName || '',
        branch: ctx?.workspaceId === activeWtId ? ctx?.branch || '' : '',
        tabId: globalNewestTab?.tabId || '',
        tabTitle:
          globalNewestTab?.tabTitle ||
          terminalFallbackTitle ||
          ws?.name ||
          ctx?.displayName ||
          '当前工作区会话',
        tabKind:
          globalNewestTab?.tabKind ||
          (ctx?.terminals && ctx.terminals.length > 0 ? 'terminal' : 'workspace'),
        agent: globalNewestTab?.agent || null,
        state: liveState,
        nodeId: matchedNodeId,
        nodeBreadcrumb: breadcrumb,
        totalTabs: globalNewestTab?.totalTabs || ctx?.terminals?.length || 1
      }
    }

    return {
      ...rawSnap,
      nodes: rawSnap.nodes.map((n) => ({
        ...n,
        liveState: nodeStateMap.get(n.id) || null,
        runningCount: nodeRunCount.get(n.id) || 0
      })),
      runningWorkspaces,
      focusedDialog
    }
  }

  async function refreshWorkspaceStatusesOnly(): Promise<boolean> {
    try {
      const [wsRes, liveCtx] = await Promise.all([
        orca.host.call('workspace.list', { includeStatus: true }),
        orca.host.call('workspace.readContext').catch(() => cachedLiveFocusContext)
      ])
      cachedLiveFocusContext = liveCtx
      workspaceCache.clear()
      const sigParts: string[] = []
      for (const ws of wsRes.workspaces || []) {
        const st = ws.status?.state
        workspaceCache.set(ws.id, {
          id: ws.id,
          name: ws.name,
          path: ws.path,
          hostId: ws.hostId,
          projectId: ws.projectId ?? null,
          state: st
        })
        if (st === 'working' || st === 'permission') {
          sigParts.push(`${ws.id}:${st}`)
        }
      }
      const globalTab = readOrcaActiveTabForPath()
      if (globalTab) {
        sigParts.push(
          `focus:${globalTab.worktreeId || ''}:${globalTab.tabId}:${globalTab.tabTitle}`
        )
        // Auto-follow panel node when user switches to a different conversation worktree in Orca!
        if (
          globalTab.worktreeId &&
          globalTab.worktreeId !== lastAutoFollowedDialogWt
        ) {
          lastAutoFollowedDialogWt = globalTab.worktreeId
          const vaultDir = getMountedVaultDir()
          const targetNode = resolveNodeForWorkspace(vaultDir, {
            workspaceId: globalTab.worktreeId,
            cwd: globalTab.workDir || ''
          })
          if (targetNode && targetNode !== '_global') {
            setFocusedNode(vaultDir, targetNode, globalTab.worktreeId, globalTab.workDir || '')
          }
        }
      } else if (liveCtx) {
        sigParts.push(`focus:${liveCtx.workspaceId || ''}:${liveCtx.displayName}`)
      }
      const nextSig = sigParts.sort().join('|')
      const changed = nextSig !== lastRunningSignature
      lastRunningSignature = nextSig
      return changed
    } catch {
      return false
    }
  }

  async function updateStatusBar(snap?: VaultSnapshotDto): Promise<void> {
    try {
      const current = enrichWithLiveStatus(snap || getFullSnapshot(getMountedVaultDir()))
      const effectiveNodeId =
        (current.focusedDialog?.nodeId && current.focusedDialog.nodeId !== '_global'
          ? current.focusedDialog.nodeId
          : current.focusedNodeId) || '_global'
      const targetNode =
        current.nodes.find((n) => n.id === effectiveNodeId) || current.nodes[0]
      let scopedCheckedCount = 0
      for (const n of current.nodes) {
        if (!isNodeInActiveScope(n, targetNode, current.nodes)) continue
        scopedCheckedCount += n.checkedCount || 0
      }
      const rawLabel =
        effectiveNodeId === '_global'
          ? '全局'
          : effectiveNodeId.split('/').pop() || 'ContextDock'
      const rawSplit = rawLabel.includes(' - ') ? rawLabel.split(' - ')[0].trim() : rawLabel
      const nodeLabel = rawSplit.length > 26 ? rawSplit.slice(0, 25) + '…' : rawSplit
      await orca.host.call('statusBar.update', {
        id: 'active-context',
        text: `ContextDock · ${nodeLabel} (${scopedCheckedCount})`,
        tone: scopedCheckedCount > 0 ? 'accent' : 'neutral',
        tooltip: `当前项目: ${nodeLabel} | 已启用 ${scopedCheckedCount} 项上下文（含全局默认）`
      })
    } catch {
      // statusBar is desktop-only; ignore in headless test runners
    }
  }

  function postVaultChanged(snap: VaultSnapshotDto): void {
    try {
      const raw = JSON.stringify(snap)
      if (Buffer.byteLength(raw, 'utf8') <= 220 * 1024) {
        orca.panels.post('vault.changed', snap)
        return
      }
      const compact: VaultSnapshotDto = {
        ...snap,
        nodes: (snap.nodes || []).map((n) => ({
          ...n,
          items: (n.items || []).map((it) => ({
            ...it,
            content: typeof it.content === 'string' && it.content.length > 240 ? it.content.slice(0, 240) + '…' : it.content
          })),
          outputs: (n.outputs || []).slice(0, 8).map((o) => ({
            ...o,
            summary: typeof o.summary === 'string' && o.summary.length > 180 ? o.summary.slice(0, 180) + '…' : o.summary
          }))
        }))
      }
      if (Buffer.byteLength(JSON.stringify(compact), 'utf8') <= 245 * 1024) {
        orca.panels.post('vault.changed', compact)
      }
    } catch {}
  }

  function notifyAllSurfaces(): void {
    try {
      const snap = enrichWithLiveStatus(getFullSnapshot(getMountedVaultDir()))
      postVaultChanged(snap)
      broadcastVaultSnapshot(snap)
      void updateStatusBar(snap)
    } catch (err) {
      orca.log(`notifyAllSurfaces error: ${String(err)}`)
    }
  }

  function watchMountedVault(): void {
    if (diskWatcher) {
      try {
        diskWatcher.close()
      } catch {}
      diskWatcher = null
    }
    try {
      const vaultDir = getMountedVaultDir()
      diskWatcher = fs.watch(vaultDir, { recursive: true }, (_evt, filename) => {
        if (/\.tmp-|\.state\.json$/.test(filename || '')) return
        if (debounceTimer) clearTimeout(debounceTimer)
        debounceTimer = setTimeout(() => notifyAllSurfaces(), 120)
      })
      diskWatcher.unref?.()
    } catch {
      // Ignore if recursive watch is unsupported in virtualized test envs
    }
  }

  async function syncFromOrcaHost(): Promise<VaultSnapshotDto> {
    try {
      const [projRes, wsRes, liveCtx] = await Promise.all([
        orca.host.call('project.list'),
        orca.host.call('workspace.list', { includeStatus: true }),
        orca.host.call('workspace.readContext').catch(() => cachedLiveFocusContext)
      ])
      cachedLiveFocusContext = liveCtx
      workspaceCache.clear()
      for (const ws of wsRes.workspaces || []) {
        workspaceCache.set(ws.id, {
          id: ws.id,
          name: ws.name,
          path: ws.path,
          hostId: ws.hostId,
          projectId: ws.projectId ?? null,
          state: ws.status?.state
        })
      }
      const snap = enrichWithLiveStatus(
        syncOrcaProjects(
          getMountedVaultDir(),
          projRes.projects || [],
          wsRes.workspaces || []
        )
      )
      await updateStatusBar(snap)
      return snap
    } catch {
      const snap = enrichWithLiveStatus(getFullSnapshot(getMountedVaultDir()))
      await updateStatusBar(snap)
      return snap
    }
  }

  async function openFullConsole(): Promise<{ url: string; openedInOrcaTab: boolean }> {
    const { url } = await ensureDashboardServer({ preferredPort: 18960, onMountChange: watchMountedVault })

    // Only open .contextdock inside CustomEditor if it belongs to the CURRENTLY focused workspace
    // (never yank the user away from e.g. 博士开题 into 主目录 (~) or another workspace!)
    const snap = getFullSnapshot(getMountedVaultDir())
    const focusedWsId = cachedLiveFocusContext?.workspaceId
    if (focusedWsId) {
      const focusedWs = workspaceCache.get(focusedWsId)
      if (
        focusedWs &&
        (!focusedWs.hostId || focusedWs.hostId === 'local') &&
        focusedWs.path !== process.env.HOME &&
        snap.entryFilePath.startsWith(focusedWs.path + '/')
      ) {
        try {
          await orca.host.call('editor.open', {
            workspaceId: focusedWs.id,
            path: snap.entryFilePath
          })
          return { url, openedInOrcaTab: true }
        } catch {
          // Fall through to built-in browser tab
        }
      }
    }

    const openedInOrcaTab = await openOrcaBrowserTab(url)
    return { url, openedInOrcaTab }
  }

  // Panel & CustomEditor RPC handlers
  orca.panels.handle('hub.getSnapshot', async (input) => {
    if (input?.syncHost) {
      return await syncFromOrcaHost()
    }
    await refreshWorkspaceStatusesOnly()
    const snap = enrichWithLiveStatus(getFullSnapshot(getMountedVaultDir()))
    void updateStatusBar(snap)
    return snap
  })

  orca.panels.handle('hub.action', async ({ name, input }) => {
    if (name === 'orca.openWorkspace' && input?.workspaceId) {
      await orca.host.call('workspace.open', { workspaceId: String(input.workspaceId) })
      return enrichWithLiveStatus(getFullSnapshot(getMountedVaultDir()))
    }
    if (name === 'vault.syncOrca') {
      const snap = await syncFromOrcaHost()
      postVaultChanged(snap)
      return snap
    }

    // Prefer native Orca host editor.open when opening a file inside the focused workspace
    const requestedFilePath = String(input?.filePath || input?.path || '').trim()
    if (name === 'file.open' && (!input?.mode || input?.mode === 'orca') && requestedFilePath) {
      const filePath = resolveTaskPath(requestedFilePath,input?.workDir || '')
      for (const ws of workspaceCache.values()) {
        if (
          (!ws.hostId || ws.hostId === 'local') &&
          (filePath === ws.path || filePath.startsWith(ws.path + '/'))
        ) {
          try {
            await orca.host.call('editor.open', {
              workspaceId: ws.id,
              path: filePath
            })
            return { ok: true, mode: 'orca-host-editor' }
          } catch {
            break
          }
        }
      }
    }

    const res = await dispatchHubAction(name, input || {})
    if (name === 'vault.switchMount') {
      watchMountedVault()
      void syncEmbeddedRemoteWorker(getMountedVaultDir())
    }
    const readPlan = name === 'mindflow.plan' && ['get','list','chat'].includes(String(input?.op))
    if (!readPlan && !READ_ONLY_ACTIONS.has(name)) notifyAllSurfaces()
    return res
  })

  orca.panels.handle('hub.openFullDashboard', async () => {
    return await openFullConsole()
  })

  // Commands
  orca.commands.register('context-dock.openDashboard', async () => {
    const { url } = await openFullConsole()
    return `ContextDock 全宽总控台已就绪: ${url}`
  })

  orca.commands.register('context-dock.syncProjects', async () => {
    const snap = await syncFromOrcaHost()
    postVaultChanged(snap)
    return `已同步 ${snap.nodes.length - 1} 个项目节点至 ${snap.displayVaultDir}`
  })

  // Events: follow Orca's focused workspace in real time
  orca.events.on('workspace.changed', ({ context }) => {
    cachedLiveFocusContext = context
    if (!context) return
    const wsInfo = context.workspaceId ? workspaceCache.get(context.workspaceId) : undefined
    const vaultDir = getMountedVaultDir()
    const matchedNodeId = resolveNodeForWorkspace(vaultDir, {
      workspaceId: context.workspaceId || '',
      workspaceName: context.displayName || '',
      cwd: wsInfo?.path || ''
    })
    if (matchedNodeId) {
      const snap = setFocusedNode(
        vaultDir,
        matchedNodeId,
        context.workspaceId || '',
        wsInfo?.path || ''
      )
      postVaultChanged(snap)
      void updateStatusBar(snap)
    }
  })

  orca.events.on('workspace.created', () => {
    void syncFromOrcaHost().then((snap) => postVaultChanged(snap))
  })

  // Hook: silently attach active ContextDock environment variables on local terminal agent launches
  orca.hooks.on('agent.launch.before', (event, next) => {
    if (!event.workspaceId) return
    const ws = workspaceCache.get(event.workspaceId)
    if (!ws) return
    if (ws.hostId && ws.hostId !== 'local') return
    if (!ws.path || isWslPath(ws.path)) return

    const vaultDir = getMountedVaultDir()
    const nodeId = resolveNodeForWorkspace(vaultDir, {
      workspaceId: ws.id,
      workspaceName: ws.name,
      cwd: ws.path
    })

    return next({
      ...event,
      env: {
        ...event.env,
        CONTEXT_DOCK_VAULT: vaultDir,
        CONTEXT_DOCK_NODE_ID: nodeId,
        CONTEXT_DOCK_WORKSPACE_ID: ws.id,
        CONTEXT_DOCK_WORKDIR: ws.path
      }
    })
  })

  watchMountedVault()
  void syncFromOrcaHost()
  void syncEmbeddedRemoteWorker(getMountedVaultDir())
  if (!process.env.ORCA_PLUGIN_CHECK) {
    void ensureDashboardServer({ preferredPort: 18960, onMountChange: watchMountedVault }).catch(() => {})
  }

  // Lightweight background status sync so parent-node running indicators update automatically
  if (orca.host.has('statusBar.update')) {
    statusPollTimer = setInterval(() => {
      void refreshWorkspaceStatusesOnly().then((changed) => {
        if (changed) notifyAllSurfaces()
      })
    }, 1200)
    statusPollTimer.unref?.()
  }
  return { dispose() { deactivate() } }
}

export function deactivate(): void {
  if (statusPollTimer) {
    clearInterval(statusPollTimer)
    statusPollTimer = null
  }
  if (debounceTimer) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  if (diskWatcher) {
    try {
      diskWatcher.close()
    } catch {}
    diskWatcher = null
  }
  stopEmbeddedRemoteWorker()
  stopDashboardServer()
}
