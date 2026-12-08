export function ensureDashboardServer(opts?: {
  preferredPort?: number
  onVaultChange?: () => void
}): Promise<{ port: number; url: string }>

export function stopDashboardServer(): void
export function broadcastVaultSnapshot(): void
