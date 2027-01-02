import type { AgentHqApiClient } from '@adea-ai/api-client'
import { invoke as bridgeInvoke } from './desktop-bridge'
import type { DevScopeCredential } from './desktop-dev-scope'

export type PendingWorkspaceCleanup = Readonly<{
  operationId: string
  workspaceId: string
  state: string
}>

const alwaysCurrent = () => true
const ignoreFailure = () => undefined
const isLocalComplete = (record: PendingWorkspaceCleanup) => record.state === 'local_complete'
const cleanupCodePattern = /(?:workspace_cleanup_[a-z_]+|memory_unavailable)/

/** Shell errors are usually just the bare code, so read those without a regex match. */
function cleanupFailureCode(message: string): string | undefined {
  switch (message) {
    case 'workspace_cleanup_completion_unverified':
    case 'workspace_cleanup_running_work':
    case 'workspace_cleanup_managed_worktrees_pending':
    case 'workspace_cleanup_legacy_data_pending':
    case 'workspace_cleanup_ambiguous_data':
    case 'workspace_cleanup_additional_scope':
    case 'memory_unavailable':
      return message
  }
  return cleanupCodePattern.exec(message)?.[0]
}

function refusalMessage(code?: string): string {
  switch (code) {
    case 'workspace_cleanup_completion_unverified':
      return 'Can’t verify cleanup yet. Workspace kept.'
    case 'workspace_cleanup_running_work':
      return 'Stop running sessions first.'
    case 'workspace_cleanup_managed_worktrees_pending':
      return 'Clean up worktrees first.'
    case 'workspace_cleanup_legacy_data_pending':
      return 'Legacy device data can’t be cleaned up yet.'
    case 'workspace_cleanup_ambiguous_data':
    case 'workspace_cleanup_additional_scope':
    case 'memory_unavailable':
      return 'Couldn’t verify this device’s data. Workspace kept.'
    default:
      return 'Couldn’t verify device cleanup. Stay online and retry. Workspace kept.'
  }
}

class WorkspaceCleanupRefusal extends Error {
  constructor(code?: string) {
    super(refusalMessage(code))
    this.name = 'WorkspaceCleanupRefusal'
  }
}

class WorkspaceCleanupPending extends Error {
  constructor() {
    super('Cleanup pending. Workspace kept.')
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
  async function refreshPending(isCurrent: () => boolean = alwaysCurrent) {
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
  async function resume(isCurrent: () => boolean = alwaysCurrent) {
    const proof = credential()
    const records = await refreshPending(isCurrent)
    if (!isCurrent()) return records
    for (let index = 0; index < records.length; index += 1) {
      if (!isCurrent()) break
      const receipt = records[index]!
      const operationId = receipt.operationId
      try {
        await invoke('desktop_identity_workspace_cleanup_commit', {
          operationId,
          credential: proof,
        })
      } catch {
        if (!isCurrent()) break
        // Only a fresh owner proof of an existing workspace can cancel a
        // prepared operation. An uncertain/deleted outcome stays fenced.
        await invoke('desktop_identity_workspace_cleanup_cancel', {
          operationId,
          credential: proof,
        }).catch(ignoreFailure)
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
          const code = error instanceof Error ? cleanupFailureCode(error.message) : undefined
          throw new WorkspaceCleanupRefusal(code)
        }
        try {
          await client.prepareWorkspaceDeletion(workspaceId, input)
        } catch (error) {
          await invoke('desktop_identity_workspace_cleanup_cancel', {
            operationId: receipt.operationId,
            credential: proof,
          }).catch(ignoreFailure)
          try {
            await refreshPending()
          } catch {
            options.pending([{ ...receipt, workspaceId, state: 'prepared' }])
          }
          throw error
        }
        options.pending([{ ...receipt, workspaceId, state: 'deleting' }])
        try {
          await invoke('desktop_identity_workspace_cleanup_commit', {
            operationId: receipt.operationId,
            credential: proof,
          })
        } catch {
          try {
            await refreshPending()
          } catch {
            options.pending([{ ...receipt, workspaceId, state: 'failed' }])
          }
          throw new WorkspaceCleanupPending()
        }
        const result = await cloudDelete(workspaceId, input)
        // The second owner proof observes the final cloud receipt and only then
        // forgets the native identity. A late failure remains a visible retry.
        await invoke('desktop_identity_workspace_cleanup_commit', {
          operationId: receipt.operationId,
          credential: proof,
        }).catch(ignoreFailure)
        await refreshPending().catch(ignoreFailure)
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
  if (pending.length === 0) return isCurrent()
  const localComplete = pending.filter(isLocalComplete)
  for (let index = 0; index < localComplete.length; index += 1) {
    const receipt = localComplete[index]!
    if (!isCurrent()) return false
    // Reuse the same workspace ID for the read and the delete after the await.
    const workspaceId = receipt.workspaceId
    const { workspace } = await client.getWorkspace(workspaceId)
    if (!isCurrent()) return false
    await client.deleteWorkspace(workspaceId, {
      confirmationName: workspace.name,
      expectedVersion: workspace.version,
    })
    if (!isCurrent()) return false
  }
  return isCurrent()
}
