import type { AgentHqApiClient } from '@adea-ai/api-client'
import { useQueryClient } from '@tanstack/solid-query'
import { createEffect, createSignal, on, onCleanup } from 'solid-js'

import type { connectMachine, readMachineSelection } from './machine-relay'
import {
  chosenMachine,
  machineSelection,
  publishMachineSelection,
  publishSyncedLibrary,
} from './machine-selection'

/** How often presence is read again for the machine picker and the map's machine state. */
const MACHINE_PRESENCE_MS = 30_000

/**
 * Connects this browser to the machine that runs a workspace, for every surface that shows or
 * drives it (Agent view and Virtual view): once this browser's relay is approved, the workspace
 * runs on the person's chosen machine, or the primary device by default, and its model connections
 * come from that machine, which holds its provider keys. Messages listed before the content key
 * arrived are read again, so their sealed bodies open. Choosing another machine connects again;
 * nothing moves on its own. The result is published to `machineSelection`.
 *
 * Presence is read again every 30 seconds. Only a change to which machine can serve the choice (it
 * was removed, or became able to run turns) connects again.
 */
export function createMachineConnection(options: {
  client: AgentHqApiClient
  workspaceId: () => string | undefined
  userId: () => string | undefined
  /** Replaces the relay calls and the timer interval in tests. */
  deps?: {
    connectMachine: typeof connectMachine
    readMachineSelection: typeof readMachineSelection
    presenceMs: number
  }
}): void {
  // The relay code loads on first use: the surfaces that mount this keep it out of their first load.
  const connect: typeof connectMachine = async (input) =>
    (options.deps?.connectMachine ?? (await import('./machine-relay')).connectMachine)(input)
  const readSelection: typeof readMachineSelection = async (input) =>
    (options.deps?.readMachineSelection ?? (await import('./machine-relay')).readMachineSelection)(
      input
    )
  const presenceMs = options.deps?.presenceMs ?? MACHINE_PRESENCE_MS
  const queryClient = useQueryClient()
  const [route, setRoute] = createSignal(0)

  createEffect(
    on([options.workspaceId, options.userId], ([workspaceId, userId]) => {
      if (!workspaceId || !userId) return
      const timer = setInterval(() => {
        void readSelection({
          client: options.client,
          workspaceId,
          chosenDeviceId: chosenMachine(workspaceId),
        })
          .then((read) => {
            if (!read) return
            const before = machineSelection(workspaceId)?.choice?.machine?.deviceId ?? null
            const after = read.choice?.machine?.deviceId ?? null
            if (before !== after) setRoute((count) => count + 1)
            else publishMachineSelection(workspaceId, read)
          })
          .catch(() => undefined)
      }, presenceMs)
      onCleanup(() => clearInterval(timer))
    })
  )

  createEffect(
    on(
      [
        options.workspaceId,
        options.userId,
        () => {
          const workspaceId = options.workspaceId()
          return workspaceId ? chosenMachine(workspaceId) : null
        },
        route,
      ],
      ([workspaceId, userId, chosenDeviceId]) => {
        if (!workspaceId || !userId) return
        const canManage = async () =>
          (await import('./project-share-model')).canManageSharing(
            (await options.client.listWorkspaceMembers(workspaceId)).members,
            userId
          )
        void connect({ client: options.client, workspaceId, chosenDeviceId, canManage })
          .then((connection) => {
            publishMachineSelection(workspaceId, {
              machines: connection.machines,
              choice: connection.choice,
            })
            publishSyncedLibrary(workspaceId, connection.synced)
            if (connection.historyOpens)
              void queryClient.invalidateQueries({
                queryKey: ['workspaces', workspaceId, 'channels'],
              })
          })
          .catch(() => undefined)
      }
    )
  )
}
