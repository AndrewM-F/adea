// The Pi Roam conversations of the person's own machines, beside those of their workspaces
// (adea#472). They are read from each machine while a list of conversations is on screen, and kept
// only in memory: their names are as private as what is said in them.
import { createSignal, type Accessor } from 'solid-js'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamSessionOps } from '@adea-ai/types/roam/sessions'

import type { RemoteConversation } from './remote-chat'

export type RoamSessionRef = Readonly<{ machineId: string; session: string }>

const ROAM_CHANNEL = /^roam\.([^.]+)\.(.+)$/

/** A Roam session's place in Octy's addresses: `/agents/<workspace>/roam.<machine>.<session>`. */
export function roamChannelId({ machineId, session }: RoamSessionRef): string {
  return `roam.${machineId}.${session}`
}

/** The Roam session an address names, or undefined for a conversation of the workspace itself. */
export function roamSessionAt(channelId: string): RoamSessionRef | undefined {
  const match = ROAM_CHANNEL.exec(channelId)
  return match ? { machineId: match[1]!, session: match[2]! } : undefined
}

/** In place of a session: one that is not made yet. */
export const NEW_ROAM_SESSION = 'new'

/** Both kinds in one list, most recently active first. */
export function withRoamConversations(
  conversations: readonly RemoteConversation[],
  roam: readonly RemoteConversation[]
): RemoteConversation[] {
  return [...conversations, ...roam].toSorted(
    (left, right) =>
      Date.parse(right.updatedAt) - Date.parse(left.updatedAt) ||
      left.title.localeCompare(right.title)
  )
}

type Workspace = Readonly<{ id: string; name: string }>
type Sources = Readonly<{
  workspaces: () => Promise<readonly Workspace[]>
  /** The machines of a workspace that offer this device their Roam. */
  machines: (workspaceId: string) => Promise<readonly Readonly<{ machineId: string }>[]>
  connect: (workspaceId: string, machineId: string) => Promise<RoamConnection<RoamSessionOps>>
}>

export function createRoamConversations(sources: Sources): Readonly<{
  /** What was read last. A machine that went offline keeps its conversations in the list. */
  rows: Accessor<readonly RemoteConversation[]>
  /** Keeps `rows` current until the returned function is called. */
  follow: () => () => void
  rename: (conversation: RemoteConversation, name: string) => Promise<void>
  /** For good, with the files its agents made on that machine. */
  remove: (conversation: RemoteConversation) => Promise<void>
}> {
  const read = new Map<string, readonly RemoteConversation[]>()
  const [rows, setRows] = createSignal<readonly RemoteConversation[]>([], { ownedWrite: true })
  const publish = () => setRows([...read.values()].flat())
  let followers = 0
  let stops: (() => void)[] = []
  let round = 0

  async function followMachine(workspace: Workspace, machineId: string, mine: number) {
    const roam = await sources.connect(workspace.id, machineId)
    if (mine !== round) return
    const key = `${workspace.id}\n${machineId}`
    stops.push(
      roam.watch(
        'sessions.list',
        {},
        {
          onEvent({ sessions }) {
            read.set(
              key,
              sessions.map(({ id, name, touchedAt, status }) => ({
                workspaceId: workspace.id,
                workspaceName: workspace.name,
                channelId: roamChannelId({ machineId, session: id }),
                title: name,
                savedTitle: name,
                kind: 'direct_agent',
                updatedAt: new Date(touchedAt).toISOString(),
                // Roam's changes name no version.
                version: 0,
                unread: status === 'unread',
              }))
            )
            publish()
          },
          onEnd(error) {
            // This device may no longer read them, or Roam is off there: they leave the list.
            if (error?.code !== 'forbidden' && error?.code !== 'off') return
            read.delete(key)
            publish()
          },
        }
      )
    )
  }

  async function start(mine: number) {
    const workspaces = await sources.workspaces()
    await Promise.allSettled(
      workspaces.map(async (workspace) => {
        // A workspace whose machines this browser cannot reach has none to show.
        const machines = await sources.machines(workspace.id)
        await Promise.allSettled(
          machines.map(({ machineId }) => followMachine(workspace, machineId, mine))
        )
      })
    )
  }

  async function on(conversation: RemoteConversation) {
    const at = roamSessionAt(conversation.channelId)
    if (!at) throw new Error('Not a Pi Roam conversation')
    const roam = await sources.connect(conversation.workspaceId, at.machineId)
    return { roam, session: at.session }
  }

  return {
    rows,
    async rename(conversation, name) {
      const { roam, session } = await on(conversation)
      await roam.call('sessions.rename', { session, name })
    },
    async remove(conversation) {
      const { roam, session } = await on(conversation)
      await roam.call('sessions.remove', { session })
    },
    follow() {
      followers += 1
      if (followers === 1) {
        round += 1
        void start(round).catch(() => undefined)
      }
      let following = true
      return () => {
        if (!following) return
        following = false
        followers -= 1
        if (followers > 0) return
        round += 1
        for (const stop of stops.splice(0)) stop()
      }
    },
  }
}
