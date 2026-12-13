export interface FeishuBindingDto {
  url: string
  docToken: string
  docType: string
  title?: string
  latestModifyTime: string
  revisionId: number
  lastCheckedAt: number
  lastSyncedAt: number
}

export interface ContextItemDto {
  key: string
  nodeId: string
  nodeTitle: string
  kind: 'md' | 'file' | 'folder'
  source?: 'vault' | 'external'
  refId?: string
  title: string
  fileName: string
  filePath: string
  displayPath: string
  preview: string
  content?: string
  feishu?: FeishuBindingDto | null
  note?: string
  exists?: boolean
  autoPin: boolean
  checked: boolean
  updatedAt: number
}

export interface OutputFileChipDto {
  key: string
  name: string
  filePath: string
  displayPath: string
  exists: boolean
  checked: boolean
}

export interface OutputRunDto {
  id: string
  nodeId: string
  title: string
  agent: string
  status: string
  summary: string
  createdAt: number
  runDir: string
  resultMdPath: string | null
  briefMdPath: string | null
  files: OutputFileChipDto[]
}

export interface FeishuFolderDto {
  type?: 'wiki' | 'drive'
  spaceId?: string
  token: string
  name?: string
  title?: string
  url: string
  parentToken?: string
}

export interface VaultNodeDto {
  id: string
  title: string
  kind: string
  workDir: string
  displayWorkDir: string
  orcaProjectId: string
  orcaWorkspaceId: string
  defaultTarget: string
  autoPins: string[]
  feishuFolder?: FeishuFolderDto | null
  nodeDir: string
  depth: number
  parentId: string | null
  items: ContextItemDto[]
  outputs: OutputRunDto[]
  checkedCount: number
  liveState?: 'working' | 'permission' | null
  runningCount?: number
}

export interface RunningWorkspaceDto {
  workspaceId: string
  name: string
  projectTitle: string
  nodeId: string
  state: 'working' | 'permission'
}

export interface FocusedDialogDto {
  workspaceId: string
  workspaceName: string
  branch: string
  tabId: string
  tabTitle: string
  tabKind: string
  agent: string | null
  state: 'working' | 'permission' | 'idle'
  nodeId: string
  nodeBreadcrumb: string
  totalTabs: number
}

export interface SelectedBasketItemDto {
  key: string
  nodeId: string
  nodeTitle: string
  kind: 'md' | 'file' | 'folder' | 'output-file'
  title: string
  filePath: string
  displayPath: string
  autoPin: boolean
}

export interface ContextClipboardItemDto {
  kind: 'md' | 'file' | 'folder'
  title: string
  content?: string
  feishu?: FeishuBindingDto | null
  filePath?: string
  note?: string
}

export interface ContextClipboardDto {
  fromNodeId: string
  fromTitle: string
  copiedAt: number
  items: ContextClipboardItemDto[]
}

export interface VaultSnapshotDto {
  vaultDir: string
  displayVaultDir: string
  entryFilePath: string
  focusedNodeId: string
  dashboardPort: number | null
  workspaceNodeMap: Record<string, string>
  contextClipboard?: ContextClipboardDto | null
  feishuRootFolder?: FeishuFolderDto | null
  nodes: VaultNodeDto[]
  selectedItems: SelectedBasketItemDto[]
  runningWorkspaces?: RunningWorkspaceDto[]
  focusedDialog?: FocusedDialogDto | null
}

export function sessionTabIdToNodeId(tabId: string): string
export function ensureSessionNode(
  vaultDir: string,
  opts?: {
    tabId?: string
    nodeId?: string
    title?: string
    workDir?: string
    workspaceId?: string
    agent?: string
  }
): string
export function copyNodeContexts(
  vaultDir: string,
  opts: { nodeId: string; keys?: string[] }
): { copiedCount: number; snapshot: VaultSnapshotDto }
export function pasteNodeContexts(
  vaultDir: string,
  opts: {
    targetNodeId?: string
    tabId?: string
    title?: string
    workDir?: string
    workspaceId?: string
  }
): { pastedCount: number; fromTitle: string; snapshot: VaultSnapshotDto }
export function resolveActiveConversationNode(
  vaultDir?: string,
  opts?: {
    nodeId?: string
    tabId?: string
    title?: string
    workspaceId?: string
    cwd?: string
    agent?: string
  }
): string

export function readOrcaActiveTabForPath(opts?: {
  workDir?: string
  workspaceId?: string
  agent?: string
}): {
  worktreeId?: string
  workDir?: string
  tabId: string
  sessionNodeId?: string
  tabTitle: string
  tabKind: string
  agent: string | null
  totalTabs: number
} | null

export function getMountedVaultDir(): string
export function setMountedVaultDir(nextVaultDir: string): string
export function ensureVault(vaultDir?: string): string
export function saveVaultState(vaultDir: string, patch: Record<string, unknown>): Record<string, unknown>
export function getFullSnapshot(vaultDir?: string): VaultSnapshotDto
export function syncOrcaProjects(
  vaultDir: string,
  orcaProjects?: unknown[],
  orcaWorkspaces?: unknown[]
): VaultSnapshotDto
export function resolveNodeForWorkspace(
  vaultDir: string,
  opts?: { workspaceId?: string; workspaceName?: string; cwd?: string }
): string
export function setFocusedNode(
  vaultDir: string,
  nodeId: string,
  workspaceId?: string,
  workDir?: string
): VaultSnapshotDto
export function createNode(
  vaultDir: string,
  opts: { parentNodeId?: string; title: string; workDir?: string }
): VaultSnapshotDto
export function updateNodeWorkDir(
  vaultDir: string,
  opts: { nodeId: string; workDir?: string; title?: string }
): VaultSnapshotDto
export function deleteNode(vaultDir: string, opts: { nodeId: string }): VaultSnapshotDto
export function upsertMarkdownContext(
  vaultDir: string,
  opts: {
    nodeId: string
    title: string
    oldFileName?: string
    content?: string
    autoPin?: boolean
    checked?: boolean
  }
): VaultSnapshotDto
export function addFileContext(
  vaultDir: string,
  opts: {
    nodeId: string
    filePath: string
    label?: string
    note?: string
    copyToVault?: boolean
    checked?: boolean
  }
): VaultSnapshotDto
export function deleteContextItem(vaultDir: string, opts: { key: string }): VaultSnapshotDto
export function toggleContextKey(
  vaultDir: string,
  opts: { key: string; checked?: boolean }
): VaultSnapshotDto
export function toggleGlobalPin(vaultDir: string, opts: { key: string }): VaultSnapshotDto
export function setNodeFeishuBinding(
  vaultDir: string,
  opts: { nodeId: string; fileName: string; binding: FeishuBindingDto | null }
): VaultSnapshotDto
export function setNodeFeishuFolder(
  vaultDir: string,
  opts: { nodeId: string; folder: FeishuFolderDto | null }
): VaultSnapshotDto
export function clearSelections(
  vaultDir: string,
  opts?: { keepGlobalPins?: boolean }
): VaultSnapshotDto
export function selectNodeWithAncestors(
  vaultDir: string,
  opts: { nodeId: string }
): VaultSnapshotDto
export function listDirectoryEntries(
  targetDir: string,
  subRel?: string
): {
  baseDir: string
  displayBaseDir?: string
  currentRel: string
  entries: {
    name: string
    relPath: string
    absPath: string
    displayPath: string
    isDir: boolean
  }[]
}
export function resolveProjectRootNode(
  nodes: VaultNodeDto[],
  targetNode?: VaultNodeDto | null
): VaultNodeDto | null | undefined
export function isNodeInActiveScope(
  node: VaultNodeDto,
  targetNode: VaultNodeDto | null | undefined,
  allNodes: VaultNodeDto[]
): boolean
export function compileActiveContext(
  vaultDir?: string,
  opts?: {
    nodeId?: string
    tabId?: string
    workspaceId?: string
    cwd?: string
    agent?: string
    includeInlineTextFiles?: boolean
  }
): {
  vaultDir: string
  targetNodeId: string
  targetNodeTitle: string
  workDir: string
  mdCount: number
  fileCount: number
  compiledMarkdown: string
}
export function recordTaskOutput(
  vaultDir?: string,
  opts?: {
    nodeId?: string
    tabId?: string
    workspaceId?: string
    cwd?: string
    title?: string
    agent?: string
    summary?: string
    detailsMarkdown?: string
    files?: (string | { path: string; label?: string })[]
    status?: string
  }
): {
  runId: string
  nodeId: string
  workDir: string
  runDir: string
  resultPath: string
  briefPath: string
  snapshot: VaultSnapshotDto
}
