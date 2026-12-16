export function pickMacPath(opts?: {
  mode?: 'file' | 'folder'
  prompt?: string
  defaultDir?: string
}): Promise<{ cancelled: boolean; path: string }>

export function openPathTarget(opts: {
  filePath: string
  mode?: 'orca' | 'diff' | 'finder' | 'system'
  fromChat?: boolean
  workDir?: string
}): Promise<{ ok: boolean; mode: string }>

export function queryOrcaProjectsAndWorkspaces(): Promise<{
  projects: {
    id: string
    name: string
    kind: 'git' | 'folder'
    hostId: string | null
    path: string
    hidden: boolean
  }[]
  workspaces: {
    id: string
    name: string
    projectId: string
    path: string
    hostId: string | null
  }[]
}>

export function launchWithContext(opts: {
  vaultDir: string
  nodeId?: string
  target?: string
  prompt?: string
  focus?: boolean
}): Promise<{
  ok: boolean
  target: string
  agentId?: string
  workDir: string
  nodeId: string
  briefPath: string
  message: string
}>

export function openOrcaBrowserTab(url: string): Promise<boolean>

export function launchAiContextBootstrap(opts: {
  vaultDir: string
  nodeId?: string
  scope?: 'self' | 'group-children'
  agent?: string
  focus?: boolean
}): Promise<{
  ok: boolean
  nodeId: string
  agentId: string
  scope: string
  message: string
}>
