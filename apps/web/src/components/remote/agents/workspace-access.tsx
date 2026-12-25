import { createEffect, onCleanup } from 'solid-js'
import { Link } from '@tanstack/solid-router'
import { toast } from '@adea-ai/ui/components/ui/toast'
import { chosenMachine } from '@adea-ai/workspace-ui/machine-selection'

import { createAsyncResource } from '@adea-ai/state/async-resource'
import { reconnectCount } from '../../../lib/offline/status'
import { remoteClient } from '../../../lib/remote-client'
import { connectRemoteWorkspace } from '../../../lib/remote-relay'

/**
 * A workspace and this browser's access to its machine, connected before anything is read or sent.
 * Until the main machine approves the browser its messages stay sealed: a toast says so while that
 * holds and `shown` is true, and goes when it ends.
 */
export function useWorkspaceAccess(workspaceId: () => string | undefined, shown: () => boolean) {
  const client = remoteClient()
  const [workspace, { refetch: refetchWorkspace }] = createAsyncResource(
    workspaceId,
    async (id) => (await client.listWorkspaces()).find((entry) => entry.id === id) ?? null
  )
  const [access] = createAsyncResource(
    () => {
      const entry = workspace()
      // Connected again when the server comes back.
      return entry
        ? { entry, deviceId: chosenMachine(entry.id), reconnects: reconnectCount() }
        : undefined
    },
    ({ entry }) => connectRemoteWorkspace(entry).catch(() => 'no_machine' as const)
  )

  let approvalToast: number | undefined
  const dismissApprovalToast = () => {
    if (approvalToast !== undefined) toast.dismiss(approvalToast)
    approvalToast = undefined
  }
  createEffect(
    () => access() === 'needs_approval' && shown(),
    (needsApproval) => {
      dismissApprovalToast()
      if (!needsApproval) return
      approvalToast = toast.show({
        title: 'Approve this browser to read and send',
        tone: 'info',
        persistent: true,
        action: () => (
          <Link to="/approvals" class="text-primary text-sm font-medium">
            Ask your devices
          </Link>
        ),
      })
    }
  )
  onCleanup(dismissApprovalToast)

  /**
   * Settled, one way or the other. Messages read before this stay sealed on the page, so nothing
   * is read until then.
   */
  const ready = () =>
    access() !== undefined || workspace() === null || Boolean(workspace.error ?? access.error)
  return { workspace, refetchWorkspace, access, ready }
}
