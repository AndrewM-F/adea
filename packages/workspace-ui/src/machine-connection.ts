import type { AgentHqApiClient } from '@adea-ai/api-client'
import { channelQueryKeys, messageKeyChannel } from '@adea-ai/data'
import { useQueryClient } from '@tanstack/solid-query'
import { createEffect, createSignal, on, onCleanup } from 'solid-js'

import type { approveOwnRelaySession, connectMachine, readMachineSelection } from './machine-relay'
import {
  chosenMachine,
  machineSelection,
  type MachineSelection,
  publishMachineSelection,
  publishSyncedLibrary,
} from './machine-selection'
import type { SelfRelaySessionService } from './platform'

/** The one machine a local workspace runs on: this one, always the primary and always present. */
const LOCAL_MACHINE_SELECTION: MachineSelection = {
  machines: [
    {
      runtimeNodeId: 'local',
      deviceId: 'local',
      name: 'This computer',
      primary: true,
      state: 'online',
      lastSeenAt: null,
    },
  ],
  choice: {
    machine: {
      runtimeNodeId: 'local',
      deviceId: 'local',
      name: 'This computer',
      primary: true,
      state: 'online',
      lastSeenAt: null,
    },
    reason: 'primary',
  },
}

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
  /**
   * The desktop app on the workspace's main machine: its window approves its own relay session
   * (no second screen), lists the workspace's machines, and drives the chosen one over the relay.
   * A signed-in desktop has no local agent port, so the main machine is driven over the relay too,
   * the same way a browser drives it.
   */
  selfRelaySession?: SelfRelaySessionService
  /** Replaces the relay calls and the timer interval in tests. */
  deps?: {
    approveOwnRelaySession?: typeof approveOwnRelaySession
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
  const approveOwn: typeof approveOwnRelaySession = async (input) =>
    (
      options.deps?.approveOwnRelaySession ??
      (await import('./machine-relay')).approveOwnRelaySession
    )(input)
  const presenceMs = options.deps?.presenceMs ?? MACHINE_PRESENCE_MS
  const queryClient = useQueryClient()
  const [route, setRoute] = createSignal(0)
  // Only message pages hold sealed bodies that a newly arrived content key opens. The channel list,
  // transcripts and addressed turns read the same either way, so they are left alone.
  const refetchSealedMessages = (workspaceId: string) =>
    queryClient.invalidateQueries({
      queryKey: channelQueryKeys.all(workspaceId),
      predicate: (query) => messageKeyChannel(query.queryKey) !== undefined,
    })
  // A slower connect for a workspace or machine the person has since left must not publish over
  // the newer one.
  let connectGeneration = 0

  // A workspace served by this machine itself needs no account, no relay and no presence: its
  // content key, turns, events and model connections are the machine's own, registered once.
  createEffect(
    on([options.workspaceId], ([workspaceId]) => {
      if (!workspaceId) return
      const port = options.client.localAgentPort(workspaceId)
      if (!port) return
      void import('@adea-ai/api-client/local-agent').then(({ localAgentDrivers }) => {
        if (options.client.localAgentPort(workspaceId) !== port) return
        const drivers = localAgentDrivers(port)
        options.client.useMachineContent(workspaceId, drivers.content)
        options.client.useMachineLeadTurns(workspaceId, drivers.turns)
        options.client.useMachineLeadEvents(workspaceId, drivers.events)
        options.client.useMachineModelConnections(workspaceId, drivers.models)
        publishMachineSelection(workspaceId, LOCAL_MACHINE_SELECTION)
        publishSyncedLibrary(workspaceId, null)
        void refetchSealedMessages(workspaceId)
      })
    })
  )

  createEffect(
    on([options.workspaceId, options.userId], ([workspaceId, userId]) => {
      if (!workspaceId || !userId) return
      if (options.client.hasLocalAgent(workspaceId)) return
      const timer = setInterval(() => {
        // A hidden window shows no picker; the next read after it is shown again catches up.
        if (globalThis.document?.visibilityState === 'hidden') return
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
        if (options.client.hasLocalAgent(workspaceId)) return
        const generation = ++connectGeneration
        const canManage = async () =>
          (await import('./project-share-model')).canManageSharing(
            (await options.client.listWorkspaceMembers(workspaceId)).members,
            userId
          )
        const service = options.selfRelaySession
        void (
          service
            ? approveOwn({ client: options.client, workspaceId, service }).catch(() => false)
            : Promise.resolve(false)
        )
          .then(() =>
            connect({
              client: options.client,
              workspaceId,
              chosenDeviceId,
              canManage,
            })
          )
          .then((connection) => {
            if (generation !== connectGeneration) return
            publishMachineSelection(workspaceId, {
              machines: connection.machines,
              choice: connection.choice,
            })
            publishSyncedLibrary(workspaceId, connection.synced)
            if (connection.historyOpens) void refetchSealedMessages(workspaceId)
          })
          .catch(() => undefined)
      }
    )
  )
}
