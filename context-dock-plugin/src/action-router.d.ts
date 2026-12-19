export function dispatchHubAction(
  action: string,
  payload?: Record<string, unknown>,
  extra?: {
    clientOnly?: boolean
    localDashboard?: boolean
    orcaProjects?: unknown[]
    orcaWorkspaces?: unknown[]
  }
): Promise<unknown>
