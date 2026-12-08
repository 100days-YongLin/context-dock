import fs from 'node:fs'
import type { OrcaWorkerApi } from 'orca/worker'
import { dispatchHubAction } from './action-router.mjs'
import { ensureDashboardServer, stopDashboardServer } from './dashboard-server.mjs'
import { openOrcaBrowserTab } from './macos-bridge.mjs'
import './protocol'
import {
  getFullSnapshot,
  getMountedVaultDir,
  resolveNodeForWorkspace,
  setFocusedNode,
  syncOrcaProjects,
  type VaultSnapshotDto
} from './vault-core.mjs'

let diskWatcher: fs.FSWatcher | null = null
let debounceTimer: ReturnType<typeof setTimeout> | null = null

interface CachedWorkspaceInfo {
  id: string
  name: string
  path: string
  hostId: string | null
  projectId: string | null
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

export default function activate(orca: OrcaWorkerApi): void {
  async function updateStatusBar(snap?: VaultSnapshotDto): Promise<void> {
    try {
      const current = snap || getFullSnapshot(getMountedVaultDir())
      const nodeLabel =
        current.focusedNodeId === '_global'
          ? '全局'
          : current.focusedNodeId.split('/').pop() || 'ContextDock'
      await orca.host.call('statusBar.update', {
        id: 'active-context',
        text: `ContextDock · ${nodeLabel} (${current.selectedItems.length})`,
        tone: current.selectedItems.length > 0 ? 'accent' : 'neutral',
        tooltip: `当前焦点: ${current.focusedNodeId} | 已激活 ${current.selectedItems.length} 项上下文 (点击打开全宽总控台)`
      })
    } catch {
      // statusBar is desktop-only; ignore in headless test runners
    }
  }

  function notifyAllSurfaces(): void {
    try {
      const snap = getFullSnapshot(getMountedVaultDir())
      orca.panels.post('vault.changed', snap)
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
        if (filename && String(filename).includes('.tmp-')) return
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
      const [projRes, wsRes] = await Promise.all([
        orca.host.call('project.list'),
        orca.host.call('workspace.list')
      ])
      workspaceCache.clear()
      for (const ws of wsRes.workspaces || []) {
        workspaceCache.set(ws.id, {
          id: ws.id,
          name: ws.name,
          path: ws.path,
          hostId: ws.hostId,
          projectId: ws.projectId ?? null
        })
      }
      const snap = syncOrcaProjects(
        getMountedVaultDir(),
        projRes.projects || [],
        wsRes.workspaces || []
      )
      await updateStatusBar(snap)
      return snap
    } catch {
      const snap = getFullSnapshot(getMountedVaultDir())
      await updateStatusBar(snap)
      return snap
    }
  }

  async function openFullConsole(): Promise<{ url: string; openedInOrcaTab: boolean }> {
    const { url } = await ensureDashboardServer({
      preferredPort: 18960,
      onVaultChange: () => notifyAllSurfaces()
    })

    // First try opening ContextDock.contextdock directly in Orca's CustomEditor if inside a known workspace
    const snap = getFullSnapshot(getMountedVaultDir())
    for (const ws of workspaceCache.values()) {
      if (
        (!ws.hostId || ws.hostId === 'local') &&
        snap.entryFilePath.startsWith(ws.path + '/')
      ) {
        try {
          await orca.host.call('editor.open', {
            workspaceId: ws.id,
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
    const snap = getFullSnapshot(getMountedVaultDir())
    void updateStatusBar(snap)
    return snap
  })

  orca.panels.handle('hub.action', async ({ name, input }) => {
    if (name === 'vault.syncOrca') {
      const snap = await syncFromOrcaHost()
      orca.panels.post('vault.changed', snap)
      return snap
    }

    // Prefer native Orca host editor.open when opening a file inside the focused workspace
    if (name === 'file.open' && (!input?.mode || input?.mode === 'orca') && input?.filePath) {
      const filePath = String(input.filePath)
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
    }
    notifyAllSurfaces()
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
    orca.panels.post('vault.changed', snap)
    return `已同步 ${snap.nodes.length - 1} 个项目节点至 ${snap.displayVaultDir}`
  })

  // Events: follow Orca's focused workspace in real time
  orca.events.on('workspace.changed', ({ context }) => {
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
      orca.panels.post('vault.changed', snap)
      void updateStatusBar(snap)
    }
  })

  orca.events.on('workspace.created', () => {
    void syncFromOrcaHost().then((snap) => orca.panels.post('vault.changed', snap))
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
}

export function deactivate(): void {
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
  stopDashboardServer()
}
