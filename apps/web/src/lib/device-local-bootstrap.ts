import type { AgentHqApiClient, ApiWorkspaceBootstrapResponse } from '@adea-ai/api-client'

type WorkspaceMembershipClient = Pick<AgentHqApiClient, 'bootstrapWorkspace' | 'listWorkspaces'>

/**
 * A Home that lives only on this device has no hosted workspace behind it, so its bootstrap and
 * workspace list are this device's own answer. The shared workspace queries re-read both whenever
 * their cache goes stale (Agent view mounting after a while in Dev view, for one); sent to Adea, a
 * guest's read is refused and the workspace shows "Something interrupted the workspace". Until the
 * returned function runs, `client` answers both reads from `bootstrap` and makes no request.
 */
export function answerWorkspaceMembershipLocally(
  client: WorkspaceMembershipClient,
  bootstrap: () => ApiWorkspaceBootstrapResponse | undefined
): () => void {
  const read = () => {
    const local = bootstrap()
    // Never fall back to the hosted route: a device-local Home is not a hosted workspace.
    if (!local) throw new Error('This device’s workspace is not open yet.')
    return local
  }
  const localBootstrap: WorkspaceMembershipClient['bootstrapWorkspace'] = async () => read()
  const localList: WorkspaceMembershipClient['listWorkspaces'] = async () => read().workspaces
  const restore = [
    replaceMethod(client, 'bootstrapWorkspace', localBootstrap),
    replaceMethod(client, 'listWorkspaces', localList),
  ]
  return () => {
    for (const undo of restore) undo()
  }
}

function replaceMethod<K extends keyof WorkspaceMembershipClient>(
  client: WorkspaceMembershipClient,
  key: K,
  replacement: WorkspaceMembershipClient[K]
): () => void {
  const own = Object.getOwnPropertyDescriptor(client, key)
  client[key] = replacement
  return () => {
    // Someone replaced it after us; theirs stays.
    if (client[key] !== replacement) return
    if (own) Object.defineProperty(client, key, own)
    else delete (client as Partial<WorkspaceMembershipClient>)[key]
  }
}
