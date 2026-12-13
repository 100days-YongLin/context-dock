export function discoverOrcaCatalog(force?: boolean): Promise<unknown>
export function readMindflowRaw(vaultDir?: string): unknown
export function saveMindflowRaw(vaultDir: string, updater: unknown): unknown
export function getMindflowSnapshot(
  vaultDir?: string,
  opts?: { forceCatalog?: boolean }
): Promise<unknown>
export function runOrSteerMindflowNode(
  vaultDir?: string,
  opts?: {
    pageId: string
    nodeId: string
    promptOverride?: string
    forceNewLaunch?: boolean
  }
): Promise<unknown>
export function readMindflowNodeChat(
  vaultDir?: string,
  opts?: { pageId: string; nodeId: string }
): Promise<unknown>
export function focusNativeOrcaSession(
  vaultDir?: string,
  opts?: { pageId: string; nodeId: string }
): Promise<unknown>
export function mutateMindflowGraph(
  vaultDir?: string,
  opts?: { op: string; payload?: Record<string, unknown> }
): Promise<unknown>
