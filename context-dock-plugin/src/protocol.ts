import type { VaultSnapshotDto } from './vault-core.mjs'

export type { VaultSnapshotDto }

declare module 'orca' {
  interface PluginRequests {
    'hub.getSnapshot': {
      input?: { syncHost?: boolean }
      output: VaultSnapshotDto
    }
    'hub.action': {
      input: { name: string; input?: Record<string, unknown> }
      output: unknown
    }
    'hub.openFullDashboard': {
      input?: Record<string, never>
      output: { url: string; openedInOrcaTab: boolean }
    }
  }
  interface PluginPanelEvents {
    'vault.changed': VaultSnapshotDto
  }
}
