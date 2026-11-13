import { remoteClient } from './remote-client'

/**
 * Where this browser stands with one workspace's machines. `connected`: sealed content opens and
 * turns run on a machine. `needs_approval`: the main machine has not approved this browser yet.
 * `no_machine`: approved, but no machine can run turns from here right now.
 */
export type RemoteWorkspaceAccess = 'connected' | 'needs_approval' | 'no_machine'

const connected = new Map<string, Promise<RemoteWorkspaceAccess>>()

/**
 * Connects the shared client to one workspace's machine over the relay, once this browser is
 * approved there. A browser that never asked stays quiet: no key is sent and nothing is requested.
 * A workspace that connected stays connected for the page's life, so a refresh reads from the same
 * relay instead of opening its sealed history again; one that did not is tried again each time.
 */
export function connectRemoteWorkspace(
  workspace: Readonly<{ id: string; isPersonal?: boolean; canDelete?: boolean }>
): Promise<RemoteWorkspaceAccess> {
  const existing = connected.get(workspace.id)
  if (existing) return existing
  const attempt = connect(workspace)
  connected.set(workspace.id, attempt)
  void attempt.then(
    (access) => {
      if (access !== 'connected') connected.delete(workspace.id)
    },
    () => connected.delete(workspace.id)
  )
  return attempt
}

async function connect(
  workspace: Readonly<{ id: string; isPersonal?: boolean; canDelete?: boolean }>
): Promise<RemoteWorkspaceAccess> {
  const client = remoteClient()
  const { connectMachine, machineRelaySession } =
    await import('@adea-ai/workspace-ui/machine-relay')
  const session = await machineRelaySession(client, workspace.id)
  if (!(await session.pinned()) || (await session.approval()).state !== 'approved')
    return 'needs_approval'
  const connection = await connectMachine({
    client,
    workspaceId: workspace.id,
    canManage: async () => Boolean(workspace.isPersonal || workspace.canDelete),
    session,
  })
  return connection.choice?.machine ? 'connected' : 'no_machine'
}
