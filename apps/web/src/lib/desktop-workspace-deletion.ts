import type { AgentHqApiClient } from '@adea-ai/api-client'
import { invoke as bridgeInvoke } from './desktop-bridge'
import type { DevScopeCredential } from './desktop-dev-scope'

export type PendingWorkspaceCleanup = Readonly<{
  operationId: string
  workspaceId: string
  state: string
}>
class WorkspaceCleanupRefusal extends Error {
  constructor(code?: string) {
    super(
      code === 'workspace_cleanup_completion_unverified'
        ? 'Adea cannot verify workspace cleanup completion yet. The workspace and its remaining data have been kept.'
        : code === 'workspace_cleanup_running_work'
          ? 'Stop running workspace sessions before deleting this workspace. The workspace has been kept.'
          : code === 'workspace_cleanup_managed_worktrees_pending'
            ? 'Finish managed worktree cleanup before deleting this workspace. The workspace has been kept.'
            : code === 'workspace_cleanup_legacy_data_pending'
              ? 'This workspace has retained legacy device data whose cleanup is not supported yet. The workspace has been kept.'
              : [
                    'workspace_cleanup_ambiguous_data',
                    'workspace_cleanup_additional_scope',
                    'memory_unavailable',
                  ].includes(code ?? '')
                ? 'Device resource ownership could not be verified. Resolve local data recovery before deleting this workspace; the workspace has been kept.'
                : 'Adea could not verify device cleanup. Keep this device online and retry with an app that supports workspace cleanup. The workspace has been kept.'
    )
    this.name = 'WorkspaceCleanupRefusal'
  }
}

class WorkspaceCleanupPending extends Error {
  constructor() {
    super(
      'Workspace cleanup is pending. The workspace has been kept. Retry deletion after resolving local cleanup.'
    )
    this.name = 'WorkspaceCleanupPending'
  }
}

/** The signed shell proves ownership and fences work before cloud deletion. */
export function desktopWorkspaceDeletion(options: {
  credential(): DevScopeCredential | undefined
  pending(records: readonly PendingWorkspaceCleanup[]): void
  invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>
}) {
  const invoke = options.invoke ?? bridgeInvoke
  const attached = new WeakSet<AgentHqApiClient>()
  async function refreshPending(isCurrent: () => boolean = () => true) {
    const records = await invoke<PendingWorkspaceCleanup[]>(
      'desktop_identity_workspace_cleanup_pending'
    )
    if (isCurrent()) options.pending(records)
    return records
  }
  function credential() {
    const value = options.credential()
    if (!value) throw new WorkspaceCleanupRefusal()
    return value
  }
  async function resume(isCurrent: () => boolean = () => true) {
    const proof = credential()
    const records = await refreshPending(isCurrent)
    if (!isCurrent()) return records
    for (const receipt of records) {
      if (!isCurrent()) break
      try {
        await invoke('desktop_identity_workspace_cleanup_commit', {
          operationId: receipt.operationId,
          credential: proof,
        })
      } catch {
        if (!isCurrent()) break
        // Only a fresh owner proof of an existing workspace can cancel a
        // prepared operation. An uncertain/deleted outcome stays fenced.
        await invoke('desktop_identity_workspace_cleanup_cancel', {
          operationId: receipt.operationId,
          credential: proof,
        }).catch(() => undefined)
      }
    }
    if (!isCurrent()) return records
    return refreshPending(isCurrent)
  }
  return {
    refreshPending,
    resume,
    attach(client: AgentHqApiClient) {
      if (attached.has(client)) return client
      attached.add(client)
      const cloudDelete = client.deleteWorkspace.bind(client)
      client.deleteWorkspace = async (workspaceId, input) => {
        const proof = credential()
        let receipt: { operationId: string }
        try {
          receipt = await invoke('desktop_identity_workspace_cleanup_prepare', {
            workspaceId,
            credential: proof,
          })
        } catch (error) {
          const code =
            error instanceof Error
              ? /(?:workspace_cleanup_[a-z_]+|memory_unavailable)/.exec(error.message)?.[0]
              : undefined
          throw new WorkspaceCleanupRefusal(code)
        }
        try {
          await client.prepareWorkspaceDeletion(workspaceId, input)
        } catch (error) {
          await invoke('desktop_identity_workspace_cleanup_cancel', {
            operationId: receipt.operationId,
            credential: proof,
          }).catch(() => undefined)
          await refreshPending().catch(() =>
            options.pending([{ ...receipt, workspaceId, state: 'prepared' }])
          )
          throw error
        }
        options.pending([{ ...receipt, workspaceId, state: 'deleting' }])
        try {
          await invoke('desktop_identity_workspace_cleanup_commit', {
            operationId: receipt.operationId,
            credential: proof,
          })
        } catch {
          await refreshPending().catch(() =>
            options.pending([{ ...receipt, workspaceId, state: 'failed' }])
          )
          throw new WorkspaceCleanupPending()
        }
        const result = await cloudDelete(workspaceId, input)
        // The second owner proof observes the final cloud receipt and only then
        // forgets the native identity. A late failure remains a visible retry.
        await invoke('desktop_identity_workspace_cleanup_commit', {
          operationId: receipt.operationId,
          credential: proof,
        }).catch(() => undefined)
        await refreshPending().catch(() => undefined)
        return result
      }
      return client
    },
  }
}

/** Runs the cloud half of pending cleanup only while its captured identity is current. */
export async function retryPendingWorkspaceCloudCleanup(
  client: AgentHqApiClient | undefined,
  pending: readonly PendingWorkspaceCleanup[],
  isCurrent: () => boolean
): Promise<boolean> {
  if (!client) return isCurrent()
  for (const receipt of pending.filter((item) => item.state === 'local_complete')) {
    if (!isCurrent()) return false
    const { workspace } = await client.getWorkspace(receipt.workspaceId)
    if (!isCurrent()) return false
    await client.deleteWorkspace(receipt.workspaceId, {
      confirmationName: workspace.name,
      expectedVersion: workspace.version,
    })
    if (!isCurrent()) return false
  }
  return isCurrent()
}
