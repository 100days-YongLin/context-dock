export function dispatchHubAction(
  action: string,
  payload?: Record<string, unknown>,
  extra?: {
    orcaProjects?: unknown[]
    orcaWorkspaces?: unknown[]
  }
): Promise<unknown>
