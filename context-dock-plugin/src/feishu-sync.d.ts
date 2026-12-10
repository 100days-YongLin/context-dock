import type { VaultSnapshotDto } from './vault-core.mjs'

export const LARK_CLI_BIN: string

export function bindFeishuUrlToContext(
  vaultDir?: string,
  opts?: {
    nodeId?: string
    url: string
    customTitle?: string
    autoPin?: boolean
    checked?: boolean
  }
): Promise<{
  title: string
  url: string
  docToken: string
  snapshot: VaultSnapshotDto
}>

export function convertLocalMdToFeishuDoc(
  vaultDir?: string,
  opts?: {
    key: string
    parentToken?: string
  }
): Promise<{
  alreadyBound: boolean
  title: string
  url: string
  docToken?: string
  snapshot: VaultSnapshotDto
}>

export function convertAllUnboundMdsToFeishu(
  vaultDir?: string,
  opts?: {
    nodeId?: string
    onlySelected?: boolean
    parentToken?: string
  }
): Promise<{
  convertedCount: number
  createdDocs: { nodeId: string; title: string; url: string }[]
  snapshot: VaultSnapshotDto
}>

export function syncFeishuContextsIfChanged(
  vaultDir?: string,
  opts?: {
    onlySelected?: boolean
    nodeId?: string
    force?: boolean
    minCheckIntervalMs?: number
  }
): Promise<{
  checkedCount: number
  updatedCount: number
  updatedTitles: string[]
  offlineFallback?: boolean
  error?: string
  snapshot: VaultSnapshotDto
}>
