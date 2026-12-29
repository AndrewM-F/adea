// Pi Roam on the person's own machines, from the web and the phone (adea#472). The views are the
// desktop's: they take a RoamConnection, and this gives them one that goes through the encrypted
// relay to a named machine. A machine offers Roam only while it is in use there and only to a
// device its person allowed; one that is offline is never replaced by another.
import type { RoamConversationOps } from '@adea-ai/types/roam/conversation'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamPlaceOps } from '@adea-ai/types/roam/place'
import type { RoamSessionOps } from '@adea-ai/types/roam/sessions'
import type { AccountPeerLink } from '@adea-ai/workspace-ui/account-peer-link'
import { createSignal } from 'solid-js'

import { remoteClient } from './remote-client'
import { peerLink } from './remote-dev'
import { createRoamConversations } from './remote-roam-conversations'

/** What the conversation view and the lists of conversations use. */
export type RemoteRoamOps = RoamConversationOps & RoamPlaceOps & RoamSessionOps

type RemoteRoamMachine = Readonly<{ machineId: string; name: string }>

/**
 * `offline`: it answers again by itself. `closed`: it is there, but Roam is off on it or this device
 * may not use it. `asking`: its person is being asked about this device, by the code it shows.
 * `unknown`: this device may reach no such machine, or could not ask.
 */
type RemoteRoamStanding =
  | Readonly<{ state: 'asking'; name: string; code: string }>
  | Readonly<{ state: 'open' | 'offline' | 'closed'; name: string }>
  | Readonly<{ state: 'unknown' }>

/** The computer itself did not answer. */
const AWAY: ReadonlySet<string> = new Set(['host_offline', 'unreachable'])
const UNREACHED: ReadonlySet<string> = new Set([...AWAY, 'busy', 'outcome_unknown'])

const following = () => document.visibilityState === 'visible' && navigator.onLine

const shownWaiters = new Set<() => void>()
let listeningForShown = false

function stopListeningForShown() {
  if (!listeningForShown) return
  listeningForShown = false
  document.removeEventListener('visibilitychange', wakeShownWaiters)
  window.removeEventListener('online', wakeShownWaiters)
}

function wakeShownWaiters() {
  if (!following()) return
  stopListeningForShown()
  for (const resolve of shownWaiters) resolve()
  shownWaiters.clear()
}

/** The page is on screen and has a network. A phone in a pocket, or without signal, asks nothing. */
export function pageShown(): Promise<void> {
  if (following()) return Promise.resolve()
  if (!listeningForShown) {
    listeningForShown = true
    document.addEventListener('visibilitychange', wakeShownWaiters)
    window.addEventListener('online', wakeShownWaiters)
  }
  return new Promise((resolve) => shownWaiters.add(resolve))
}

const keyOf = (workspaceId: string, machineId: string) => `${workspaceId}\n${machineId}`

export function createRemoteRoam(
  input: Readonly<{
    link: (workspaceId: string) => Promise<AccountPeerLink>
    shown: () => Promise<void>
    /** The code a machine shows for this device. */
    ownCode: (workspaceId: string) => Promise<string>
  }>
) {
  const connections = new Map<string, RoamConnection<RemoteRoamOps>>()
  const [away, setAway] = createSignal<ReadonlySet<string>>(new Set())
  /** Views follow a machine quietly, so this says when it stopped answering, and when it is back. */
  const heard = (key: string, answered: boolean) =>
    setAway((now) => {
      if (now.has(key) !== answered) return now
      const next = new Set(now)
      if (answered) next.delete(key)
      else next.add(key)
      return next
    })

  return {
    /** Whether the machine stopped answering a conversation that is open here. */
    away: (workspaceId: string, machineId: string) => away().has(keyOf(workspaceId, machineId)),

    /** How one machine stands towards this device, and whether its Roam opens here. */
    async standing(workspaceId: string, machineId: string): Promise<RemoteRoamStanding> {
      const link = await input.link(workspaceId)
      const machine = (await link.machines()).find((entry) => entry.machineId === machineId)
      if (!machine) return { state: 'unknown' }
      const { name } = machine
      if (machine.state === 'offline') return { state: 'offline', name }
      const answer = await link.send(machineId, { v: 1, operation: 'peer.hello', body: {} })
      if (answer.kind === 'refused' && answer.reason === 'pending')
        return { state: 'asking', name, code: await input.ownCode(workspaceId) }
      if (answer.kind === 'refused')
        return UNREACHED.has(answer.reason) ? { state: 'offline', name } : { state: 'closed', name }
      const { parsePeerHello } = await import('@adea-ai/types/peer-dev')
      const hello = answer.status === 200 ? parsePeerHello(answer.body) : undefined
      return { state: hello?.roam ? 'open' : 'closed', name }
    },

    /** The machines of a workspace that offer this device their Roam now. */
    async machines(workspaceId: string): Promise<readonly RemoteRoamMachine[]> {
      const link = await input.link(workspaceId)
      const standings = await Promise.all(
        (await link.machines()).map(async ({ machineId, name }) => {
          const { state } = await this.standing(workspaceId, machineId)
          return state === 'open' ? { machineId, name } : undefined
        })
      )
      return standings.filter((offer) => offer !== undefined)
    },

    /** One machine's Roam. The same connection is given each time, so its watches share a stream. */
    async connect(workspaceId: string, machineId: string): Promise<RoamConnection<RemoteRoamOps>> {
      const key = keyOf(workspaceId, machineId)
      const { createPeerRoamConnection } = await import('@adea-ai/api-client/roam-peer')
      const held = connections.get(key)
      if (held) return held
      const connection = createPeerRoamConnection({
        send: async (request) => {
          const answer = await (await input.link(workspaceId)).send(machineId, request)
          if (answer.kind === 'answered') heard(key, true)
          else if (AWAY.has(answer.reason)) heard(key, false)
          return answer
        },
        shown: input.shown,
      }) as unknown as RoamConnection<RemoteRoamOps>
      connections.set(key, connection)
      return connection
    },
  }
}

export const remoteRoam = createRemoteRoam({
  link: peerLink,
  shown: pageShown,
  ownCode: async (workspaceId) => {
    const { pairingSession } = await import('./remote-pairing')
    return (await (await pairingSession(workspaceId)).identity()).fingerprint
  },
})

const workspaces = async () =>
  (await remoteClient().listWorkspaces()).filter((workspace) => !workspace.deletionPending)

export type RemoteRoamPlace = RemoteRoamMachine &
  Readonly<{ workspaceId: string; workspaceName: string }>

/** Every machine a conversation can be started on from here. */
export async function loadRoamPlaces(): Promise<readonly RemoteRoamPlace[]> {
  const places = await Promise.allSettled(
    (await workspaces()).map(async ({ id, name }) =>
      (await remoteRoam.machines(id)).map((machine) => ({
        ...machine,
        workspaceId: id,
        workspaceName: name,
      }))
    )
  )
  // A workspace whose machines this browser cannot reach has none to offer.
  return places.flatMap((place) => (place.status === 'fulfilled' ? place.value : []))
}

/** The Pi Roam conversations every list of conversations shows. */
export const roamConversations = createRoamConversations({
  workspaces,
  machines: (workspaceId) => remoteRoam.machines(workspaceId),
  connect: remoteRoam.connect,
})
