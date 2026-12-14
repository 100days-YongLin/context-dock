export function ensureDashboardServer(opts?: {
  preferredPort?: number
  onMountChange?: () => void
  onVaultChange?: () => void
}): Promise<{ port: number; url: string }>

export function stopDashboardServer(): void
export const READ_ONLY_ACTIONS: ReadonlySet<string>
export function broadcastVaultSnapshot(snapshot?: unknown): void
