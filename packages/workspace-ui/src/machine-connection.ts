import type { AgentHqApiClient } from '@adea-ai/api-client'
import { messageKeyChannel } from '@adea-ai/data'
import { modelConnectionsQueryKeys } from '@adea-ai/data/model-connections'
import { useQueryClient } from '@tanstack/solid-query'
import { notifyInfo } from '@adea-ai/app-ui/lib/notify'
import { onAttentionChange, pageIdle } from '@adea-ai/state/visible-interval'
import { createEffect, createSignal, onCleanup } from 'solid-js'

import type { approveOwnRelaySession, connectMachine, readMachineSelection } from './machine-relay'
import {
  chosenMachine,
  LOCAL_MACHINE_ID,
  machineSelection,
  type MachineSelection,
  memberCanInvoke,
  publishMachineSelection,
  publishOctyHostWriter,
  publishSyncedLibrary,
  subscribeMachineChoice,
  subscribeRelayAccess,
} from './machine-selection'
import { createMembershipHintFlight } from './membership-hint-flight'
import { publishAccountPeerLink } from './account-peer-link'
import type { SelfRelaySessionService } from './platform'
import { holdsUnopened } from './unopened-names'

/**
 * The one machine a local workspace runs on: this one, always present. It reads online only while
 * its agent host answers; offline, nothing runs anywhere else instead.
 */
function localMachineSelection(online: boolean, lastSeenAt: string | null): MachineSelection {
  const machine = {
    runtimeNodeId: LOCAL_MACHINE_ID,
    deviceId: LOCAL_MACHINE_ID,
    name: 'This computer',
    manager: true,
    state: online ? 'online' : 'offline',
    lastSeenAt: online ? null : lastSeenAt,
  } as const
  return { machines: [machine], choice: { machine, reason: 'this_machine' } }
}

/** When each local workspace's agent host last answered, for "offline, last seen 2 min ago". */
const localHostSeenAt = new Map<string, string>()

/**
 * Reads whether this computer's agent host answers now, as the desktop's own readiness probe last
 * saw it, and publishes this computer's state for the workspace. A desktop that cannot say leaves
 * the state as it was. Resolves the state it published, or null when it published nothing.
 */
export async function refreshLocalMachine(
  client: AgentHqApiClient,
  workspaceId: string
): Promise<'online' | 'offline' | null> {
  const port = client.localAgentPort(workspaceId)
  if (!port) return null
  const answer = await port
    .request({
      method: 'GET',
      path: `/v1/workspaces/${encodeURIComponent(workspaceId)}/local-machine`,
    })
    .catch(() => null)
  if (!answer?.handled || answer.status !== 200) return null
  const body = answer.body as { available?: unknown } | null
  if (typeof body?.available !== 'boolean') return null
  if (client.localAgentPort(workspaceId) !== port) return null
  publishLocalMachine(workspaceId, body.available)
  return body.available ? 'online' : 'offline'
}

/** Publishes this computer's state for a local workspace. */
export function publishLocalMachine(workspaceId: string, online: boolean): void {
  if (online) localHostSeenAt.set(workspaceId, new Date().toISOString())
  publishMachineSelection(
    workspaceId,
    localMachineSelection(online, localHostSeenAt.get(workspaceId) ?? null)
  )
}

/** What the person reads when Octy's machine was picked for them (`soleServingMachine`). */
export function autoPickedCopy(name: string): string {
  return `Octy now runs on ${name}, the only machine that can run it.`
}

/** How often presence is read again for the machine picker and the map's machine state. */
const MACHINE_PRESENCE_MS = 30_000

/**
 * How often presence is read while the window is shown but nobody is using it (it does not have
 * focus): a desktop window left open on a second screen, or a browser tab behind another window.
 * Each read was four requests to octy.ink (keyring, machines, presence, Octy host) and is now one
 * (`relay/machines`); a window left open all day at the 30 second cadence was most of octy-web's
 * traffic and of its CPU time on Workers Free (adea#292, Dec 21). Coming back to the window reads
 * again at once.
 */
export const UNATTENDED_PRESENCE_MS = 5 * 60_000

/**
 * Whether the presence timer should read now: never while the window is hidden, every tick while
 * the person is using it, and once per {@link UNATTENDED_PRESENCE_MS} while it is shown but does
 * not have focus.
 */
export function presenceReadDue(input: {
  hidden: boolean
  focused: boolean
  sinceLastReadMs: number
  unattendedMs?: number
}): boolean {
  if (input.hidden) return false
  if (input.focused) return true
  return input.sinceLastReadMs >= (input.unattendedMs ?? UNATTENDED_PRESENCE_MS)
}

/**
 * Whether the person is using this window: it has focus, and was touched in the last ten minutes (a
 * window keeps its focus all night on a computer nobody is at). Focus is true where a document
 * cannot say.
 */
function windowFocused(): boolean {
  if (pageIdle()) return false
  const document = globalThis.document as { hasFocus?: () => boolean } | undefined
  return typeof document?.hasFocus === 'function' ? document.hasFocus() : true
}

/**
 * Connects this browser to the machine that runs a workspace, for every surface that shows or
 * drives it (Agent view and Virtual view): once this browser's relay is approved, the workspace
 * runs on the machine chosen in Settings › Octy, or its first machine by default, and its model connections
 * come from that machine, which holds its provider keys. Messages listed before the content key
 * arrived are read again, so their sealed bodies open. Choosing another machine connects again;
 * nothing moves on its own. The result is published to `machineSelection`.
 *
 * Presence is read again every 30 seconds while the person uses the window, and every 5 minutes
 * while it is shown without focus or nobody has touched it for ten minutes. Only a change to which machine can serve the choice (it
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
    /** Whether the person is using the window; defaults to its focus and recent input. */
    focused?: () => boolean
    /** Told when the page may have become attended or unattended. */
    onAttentionChange?: typeof onAttentionChange
    /** The presence interval while the window does not have focus. */
    unattendedPresenceMs?: number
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
  const unattendedPresenceMs = options.deps?.unattendedPresenceMs ?? UNATTENDED_PRESENCE_MS
  const focused = options.deps?.focused ?? windowFocused
  // Whether the person holds `runtime.invoke` (an owner or admin), read once per connect and
  // reused by the presence reads; a member without it runs group turns on their own machine.
  let invoker: { workspaceId: string; userId: string; read: Promise<boolean | undefined> } | null =
    null
  const canInvoke = (workspaceId: string, userId: string, fresh = false) => {
    if (fresh || invoker?.workspaceId !== workspaceId || invoker.userId !== userId)
      invoker = {
        workspaceId,
        userId,
        read: options.client
          .listWorkspaceMembers(workspaceId)
          .then(({ members }) => memberCanInvoke(members, userId))
          .catch(() => undefined),
      }
    return invoker.read
  }
  const fenceRouting = (workspaceId: string) => {
    options.client.useMachineLeadTurns(workspaceId, null)
    options.client.useMachineModelConnections(workspaceId, null)
  }
  onCleanup(
    subscribeMachineChoice((workspaceId) => {
      if (options.workspaceId() === workspaceId && !options.client.hasLocalAgent(workspaceId))
        fenceRouting(workspaceId)
    })
  )
  const queryClient = useQueryClient()
  const [route, setRoute] = createSignal(0)
  // A browser approved while the page is open got its content key after the page connected: without
  // connecting again its messages stayed blank until a reload.
  onCleanup(
    subscribeRelayAccess((workspaceId) => {
      if (options.workspaceId() === workspaceId && !options.client.hasLocalAgent(workspaceId))
        setRoute((count) => count + 1)
    })
  )
  // Bumped when a workspace starts or stops being served by this machine (a desktop that opens
  // device-local while the cloud is slow, then signs in), so every effect below runs again on the
  // workspace's new route. The client has already dropped the old route's drivers by then. Written
  // in a microtask: the change arrives while the desktop builds its workspace, not from an event.
  const [localRoute, setLocalRoute] = createSignal(0)
  // Every read the workspace holds came from the old route too: conversations listed from this
  // machine's store while the cloud was slow stayed listed after sign-in, and their Delete went to
  // Adea, which never had them ("Conversation could not be deleted.", the rows back on reload).
  // Optional: test doubles of the client predate it.
  const stopLocalRoute = options.client.onLocalAgentChange?.((workspaceId) => {
    if (options.workspaceId() !== workspaceId) return
    queueMicrotask(() => {
      setLocalRoute((count) => count + 1)
      void queryClient.invalidateQueries({ queryKey: ['workspaces', workspaceId] })
    })
  })
  if (stopLocalRoute) onCleanup(stopLocalRoute)
  // A newly arrived content key opens the bodies of message pages, and the names in any list that
  // was read before it (`unopened`). Everything else reads the same either way and is left alone.
  const refetchSealed = (workspaceId: string) =>
    queryClient.invalidateQueries({
      queryKey: ['workspaces', workspaceId],
      predicate: (query) =>
        messageKeyChannel(query.queryKey) !== undefined || holdsUnopened(query.state.data),
    })
  // Model reads that ran before the machine's drivers were registered failed with "machine not
  // connected" and are never retried on their own: read them again once the drivers are in place,
  // so Settings › Agent models and the Agent view's model menus fill in without a manual refresh.
  const refetchModels = (workspaceId: string) =>
    queryClient.invalidateQueries({ queryKey: modelConnectionsQueryKeys.all(workspaceId) })
  // A slower connect for a workspace or machine the person has since left must not publish over
  // the newer one.
  let connectGeneration = 0
  const membership = createMembershipHintFlight()
  // The desktop window's own session is approved by the machine it runs on, which pairs with the
  // workspace only after the person signs in: right after sign-in the workspace may have no keyring
  // yet, and a first pairing can outlast the approval wait. Until a connect comes back approved, the
  // presence round connects again instead of leaving "No machines are available" up for good.
  let awaitingApproval: { workspaceId: string; inFlight: boolean } | null = null

  // A workspace served by this machine itself needs no account, no relay and no presence: its
  // content key, turns, events and model connections are the machine's own, registered once.
  createEffect(
    () => [options.workspaceId(), localRoute()] as const,
    ([workspaceId]) => {
      if (!workspaceId) return
      void connectLocalMachine(options.client, workspaceId).then((connected) => {
        if (!connected) return
        void refetchSealed(workspaceId)
        void refetchModels(workspaceId)
      })
    }
  )

  // Dev View reaches the workspace's other machines over the same relay (adea#315): their Dev
  // Runtimes run what this window's approved session seals to them.
  createEffect(
    () => [options.workspaceId(), options.userId(), localRoute()] as const,
    ([workspaceId, userId]) => {
      if (!workspaceId || !userId || options.client.hasLocalAgent(workspaceId)) return
      publishAccountPeerLink(workspaceId, options.client, options.selfRelaySession)
      return () => publishAccountPeerLink(workspaceId, null)
    }
  )

  // The workspace's Octy host is one choice on Adea; the composer's machine pill changes it here.
  createEffect(
    () => [options.workspaceId(), options.userId(), localRoute()] as const,
    ([workspaceId, userId]) => {
      if (!workspaceId || !userId || options.client.hasLocalAgent(workspaceId)) return
      publishOctyHostWriter(workspaceId, async (host) => {
        const { writeOctyHost } = await import('@adea-ai/api-client/relay-machines')
        const saved = await writeOctyHost(
          (path, init) => options.client.relayJson(path, init),
          workspaceId,
          host
        )
        return saved.host
      })
      return () => publishOctyHostWriter(workspaceId, null)
    }
  )

  // This computer's state follows its agent host on the same presence cadence: the desktop's
  // readiness probe does the asking, and this only reads what it last saw.
  createEffect(
    () => [options.workspaceId(), localRoute()] as const,
    ([workspaceId]) => {
      if (!workspaceId || !options.client.hasLocalAgent(workspaceId)) return
      const timer = setInterval(() => {
        if (globalThis.document?.visibilityState === 'hidden') return
        if (options.workspaceId() !== workspaceId) return
        void refreshLocalMachine(options.client, workspaceId).catch(() => undefined)
      }, presenceMs)
      return () => clearInterval(timer)
    }
  )

  createEffect(
    () => [options.workspaceId(), options.userId(), localRoute()] as const,
    ([workspaceId, userId]) => {
      if (!workspaceId || !userId) return
      if (options.client.hasLocalAgent(workspaceId)) return
      let lastReadAt = Date.now()
      // The desktop window starts Octy's tasks and follow-ups, also while hidden or left alone.
      // One request lost while it connected would leave it without its machine until somebody
      // looks, so while it has none it looks again anyway: at the next tick, then less often, down
      // to the unattended pace.
      const cutOff = () =>
        Boolean(options.selfRelaySession) &&
        options.client.hasMachineLeadTurns?.(workspaceId) === false
      let ticksToLook = 0
      let ticksBetween = 1
      const cutOffLookDue = () => {
        if (!cutOff()) {
          ticksToLook = 0
          ticksBetween = 1
          return false
        }
        if (ticksToLook > 0) {
          ticksToLook -= 1
          return false
        }
        ticksToLook = ticksBetween
        ticksBetween = Math.min(ticksBetween * 2, Math.ceil(unattendedPresenceMs / presenceMs))
        return true
      }
      const readPresence = () => {
        lastReadAt = Date.now()
        void readSelection({
          client: options.client,
          workspaceId,
          chosenDeviceId: chosenMachine(workspaceId),
          canInvoke: () => canInvoke(workspaceId, userId),
        })
          .then((read) => {
            if (!read || options.workspaceId() !== workspaceId || options.userId() !== userId)
              return
            const shown = machineSelection(workspaceId)?.choice?.machine
            const before = shown?.deviceId ?? null
            const after = read.choice?.machine?.deviceId ?? null
            if (before !== after || (after && cutOff())) {
              fenceRouting(workspaceId)
              setRoute((count) => count + 1)
              return
            }
            // Presence says nothing about that offer, so the one the connection read stays.
            const offered = machineSelection(workspaceId)?.ownMachineOffered
            publishMachineSelection(workspaceId, {
              ...read,
              ...(offered && !read.choice?.machine ? { ownMachineOffered: true } : {}),
            })
            // The chosen machine came back: model reads that failed while it was offline are
            // read again now, so "Couldn't load models" clears without a reload (Dec 3 VPS run).
            if (shown?.state !== 'online' && read.choice?.machine?.state === 'online')
              void refetchModels(workspaceId)
          })
          .catch(() => undefined)
      }
      const timer = setInterval(() => {
        const lookAgain = cutOffLookDue()
        // A hidden window shows no picker; the next read after it is shown again catches up.
        const hidden = globalThis.document?.visibilityState === 'hidden'
        if (hidden && !lookAgain) return
        if (options.selfRelaySession && awaitingApproval?.workspaceId === workspaceId) {
          if (!awaitingApproval.inFlight) setRoute((count) => count + 1)
          return
        }
        if (
          !lookAgain &&
          !presenceReadDue({
            hidden,
            focused: focused(),
            sinceLastReadMs: Date.now() - lastReadAt,
            unattendedMs: unattendedPresenceMs,
          })
        )
          return
        readPresence()
      }, presenceMs)
      // Coming back to a window that sat unattended reads presence at once, so the picker never
      // shows a state older than one interval while the person is looking at it.
      const onFocus = () => {
        if (Date.now() - lastReadAt >= presenceMs) readPresence()
      }
      const target = globalThis as {
        addEventListener?: (type: string, listener: () => void) => void
        removeEventListener?: (type: string, listener: () => void) => void
      }
      target.addEventListener?.('focus', onFocus)
      // So does the first touch of a window that kept its focus while nobody used it.
      const stopWatching = (options.deps?.onAttentionChange ?? onAttentionChange)(() => {
        if (globalThis.document?.visibilityState !== 'hidden' && focused()) onFocus()
      })
      return () => {
        clearInterval(timer)
        stopWatching()
        target.removeEventListener?.('focus', onFocus)
      }
    }
  )

  createEffect(
    () => {
      const workspaceId = options.workspaceId()
      return [
        workspaceId,
        options.userId(),
        workspaceId ? chosenMachine(workspaceId) : null,
        route(),
        localRoute(),
      ] as const
    },
    ([workspaceId, userId, chosenDeviceId, routeVersion, localRouteVersion]) => {
      const generation = ++connectGeneration
      if (!workspaceId || !userId || options.client.hasLocalAgent(workspaceId)) {
        membership.clear()
        awaitingApproval = null
        return
      }
      const sameScope = () =>
        options.workspaceId() === workspaceId &&
        options.userId() === userId &&
        !options.client.hasLocalAgent(workspaceId)
      const current = () =>
        generation === connectGeneration &&
        sameScope() &&
        chosenMachine(workspaceId) === chosenDeviceId &&
        route() === routeVersion &&
        localRoute() === localRouteVersion
      const shareRead = membership.select(workspaceId, userId)
      const canManage = async () => {
        const { canManageSharing } = await import('./project-share-model')
        if (!current()) return false
        const result = await shareRead(
          async () =>
            sameScope() &&
            canManageSharing(
              (await options.client.listWorkspaceMembers(workspaceId)).members,
              userId
            )
        )
        return current() && result
      }
      const service = options.selfRelaySession
      const attempt = { workspaceId, inFlight: true }
      if (service) awaitingApproval = attempt
      const settleAttempt = (approved: boolean) => {
        if (awaitingApproval !== attempt) return
        if (approved || !current()) awaitingApproval = null
        else attempt.inFlight = false
      }
      void (
        service
          ? approveOwn({ client: options.client, workspaceId, service, current }).catch(() => false)
          : Promise.resolve(false)
      )
        .then(() =>
          current()
            ? connect({
                client: options.client,
                workspaceId,
                chosenDeviceId,
                canManage,
                canInvoke: () => canInvoke(workspaceId, userId, true),
                current,
              })
            : undefined
        )
        .then((connection) => {
          if (!connection || !current()) {
            settleAttempt(false)
            return
          }
          // An approved session opens history; an unapproved one comes back with nothing.
          settleAttempt(connection.historyOpens)
          publishMachineSelection(workspaceId, {
            machines: connection.machines,
            choice: connection.choice,
            ...(connection.ownMachineOffered ? { ownMachineOffered: true } : {}),
          })
          // The saved machine could not run Octy and one approved machine could: it runs Octy
          // now, and the person is told which, so nothing runs somewhere they did not see.
          if (connection.autoPicked)
            notifyInfo(autoPickedCopy(connection.autoPicked.name), {
              key: `machine-auto-picked:${workspaceId}`,
            })
          publishSyncedLibrary(workspaceId, connection.synced)
          if (connection.historyOpens) void refetchSealed(workspaceId)
          if (connection.choice?.machine) void refetchModels(workspaceId)
        })
        .catch(() => settleAttempt(false))
      return () => {
        if (generation === connectGeneration) ++connectGeneration
      }
    }
  )
}

/**
 * Registers this machine's own drivers for a workspace it serves (content key, lead turns and
 * events, model connections); resolves true once they are in place. Idempotent, and a no-op
 * (false) for a workspace without a local agent port. Surfaces that read the machine without
 * mounting {@link createMachineConnection} call it themselves: Settings opens from Dev view,
 * Usage and Home, which never mount the Agent view that connects the machine.
 */
export async function connectLocalMachine(
  client: AgentHqApiClient,
  workspaceId: string
): Promise<boolean> {
  const port = client.localAgentPort(workspaceId)
  if (!port) return false
  const { localAgentDrivers } = await import('@adea-ai/api-client/local-agent')
  if (client.localAgentPort(workspaceId) !== port) return false
  const drivers = localAgentDrivers(port)
  client.useMachineContent(workspaceId, drivers.content)
  client.useMachineLeadTurns(workspaceId, drivers.turns)
  client.useMachineLeadEvents(workspaceId, drivers.events)
  client.useMachineModelConnections(workspaceId, drivers.models)
  // Online until the desktop says otherwise, so a desktop that cannot say keeps working as before.
  if (machineSelection(workspaceId)?.choice?.machine?.deviceId !== LOCAL_MACHINE_ID)
    publishLocalMachine(workspaceId, true)
  publishSyncedLibrary(workspaceId, null)
  void refreshLocalMachine(client, workspaceId).catch(() => undefined)
  return true
}
