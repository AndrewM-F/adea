import type { QueryClient } from '@tanstack/solid-query'

/**
 * Workspaces this client archived and has not reopened. Their reads answer 404 from the moment the
 * archive commits, but the shell only moves off the workspace once the refreshed workspace list
 * reaches its views, a task or more later. Until then views can still mount, or re-run their
 * options, with the archived workspace's ID; a read for it must not reach the server.
 */
const retired = new WeakMap<QueryClient, Set<string>>()

/** Whether a query key reads from the workspace with this ID. */
export function readsWorkspace(queryKey: readonly unknown[], workspaceId: string): boolean {
  return (
    (queryKey[0] === 'workspaces' &&
      (queryKey[1] === workspaceId || (queryKey[1] === 'detail' && queryKey[2] === workspaceId))) ||
    (queryKey[0] === 'dev-runtime' && queryKey[2] === workspaceId)
  )
}

export function retireWorkspace(queryClient: QueryClient, workspaceId: string): void {
  const ids = retired.get(queryClient) ?? new Set<string>()
  ids.add(workspaceId)
  retired.set(queryClient, ids)
}

export function restoreWorkspace(queryClient: QueryClient, workspaceId: string): void {
  retired.get(queryClient)?.delete(workspaceId)
}

/** Whether a query key reads from a workspace this client archived. */
export function readsRetiredWorkspace(
  queryClient: QueryClient,
  queryKey: readonly unknown[]
): boolean {
  const ids = retired.get(queryClient)
  if (!ids?.size) return false
  for (const id of ids) if (readsWorkspace(queryKey, id)) return true
  return false
}
