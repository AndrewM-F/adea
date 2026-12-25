import { createEffect, createSignal, onCleanup, untrack } from 'solid-js'
import { Link } from '@tanstack/solid-router'
import { toast } from '@adea-ai/ui/components/ui/toast'
import { chosenMachine } from '@adea-ai/workspace-ui/machine-selection'

import { createAsyncResource } from '@adea-ai/state/async-resource'
import { onReconnect } from '../../../lib/offline/refetch'
import { offlineNow, reconnectCount } from '../../../lib/offline/status'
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
    async (id) => {
      const found = (await client.listWorkspaces()).find((entry) => entry.id === id)
      // The list kept here may be older than the workspace: only the server says it is gone.
      if (!found && offlineNow()) throw new Error('The workspace could not be looked for')
      return found ?? null
    }
  )
  // Not found without the server: looked for again once it is back.
  onReconnect(() => {
    if (untrack(() => workspace.error || workspace() === null)) refetchWorkspace()
  })
  // Only the newest connection, made with the server there throughout, says which machine there is.
  const [machineRead, setMachineRead] = createSignal(false)
  let connecting = 0
  const [access] = createAsyncResource(
    () => {
      const entry = workspace()
      // Connected again when the server comes back.
      return entry
        ? { entry, deviceId: chosenMachine(entry.id), reconnects: reconnectCount() }
        : undefined
    },
    ({ entry }) => {
      const connection = ++connecting
      const online = !offlineNow()
      const read = (machine: boolean) => {
        if (connection === connecting) setMachineRead(machine && online && !offlineNow())
      }
      return connectRemoteWorkspace(entry).then(
        (connected) => {
          read(true)
          return connected
        },
        () => {
          read(false)
          return 'no_machine' as const
        }
      )
    }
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
  return { workspace, refetchWorkspace, access, ready, machineRead }
}
