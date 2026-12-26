// The chats Roam takes the place of. In this computer's own workspace that is each one-to-one chat
// with Octy, once Roam could run one (usable-once.ts): it can still be read under Earlier conversations,
// and is written to no more. Until then, and with Roam off, every chat stays as it is.
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { ChannelSummary, TaskSummary } from '@adea-ai/types'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamProviderOps } from '@adea-ai/types/roam/providers'
import type { RoamSpendOps } from '@adea-ai/types/roam/spend'
import { type Accessor, createEffect, createMemo, createSignal } from 'solid-js'

import type { NewConversationStart } from '../new-conversation'
import { createUsableOnce } from './usable-once'

export type ReplacedChats = Readonly<{
  /** This computer's own workspace, where one rule holds for every chat with Octy. */
  own: Accessor<boolean>
  /** Roam has this workspace's one-to-one chats with Octy. */
  on: Accessor<boolean>
  /** The agents are read, so that `has` can tell Octy's chats from the others. */
  known: Accessor<boolean>
  has(channel: ChannelSummary | undefined): boolean
  /** Whether a conversation with this agent, or with the default one, starts in Roam. */
  startsWith(agentId: string | undefined): boolean
}>

export function createReplacedChats(
  input: Readonly<{
    client: Accessor<Pick<AgentHqApiClient, 'localAgentPort' | 'onLocalAgentChange'>>
    workspaceId: Accessor<string | null | undefined>
    /** The workspace's Roam while it is on. */
    roam: Accessor<RoamConnection<RoamProviderOps & RoamSpendOps> | undefined>
    /** The chat on screen, and what is typed in each. */
    open: Accessor<string | null | undefined>
    drafts: Accessor<Readonly<Record<string, string>>>
    lead: Accessor<string | undefined>
    tasks: Accessor<readonly Pick<TaskSummary, 'conversation'>[]>
  }>
): ReplacedChats {
  // What this machine serves is not read from a signal, so a change of it asks again.
  const [served, setServed] = createSignal(0)
  createEffect(input.client, (client) =>
    client.onLocalAgentChange(() => setServed((count) => count + 1))
  )
  const own = createMemo(() => {
    served()
    const workspaceId = input.workspaceId()
    return Boolean(workspaceId && input.client().localAgentPort(workspaceId) !== undefined)
  })
  const usable = createUsableOnce({
    workspaceId: () => (own() ? (input.workspaceId() ?? undefined) : undefined),
    roam: input.roam,
  })
  const on = createMemo(() => own() && usable() && input.roam() !== undefined)
  // By their words, so that a letter typed does not list every chat again.
  const typed = createMemo(() =>
    JSON.stringify(
      Object.entries(input.drafts())
        .filter(([, text]) => text.trim())
        .map(([id]) => id)
    )
  )
  const unsent = createMemo(() => new Set<string>(JSON.parse(typed())))
  // Roam can take over while a chat is on screen. That one, and each with text not sent yet, can be
  // written to for as long as this window is open: nothing typed or running in it is cut off.
  const goesOn = createMemo<Readonly<{ ids: ReadonlySet<string>; open?: string }>>(
    (before = { ids: new Set() }) => {
      const id = input.open() ?? undefined
      const { ids } = before
      if (!own()) return { ids }
      if (!usable()) return id ? { ids, open: id } : { ids }
      return id && !ids.has(id) && (before.open === id || unsent().has(id))
        ? { ids: new Set([...ids, id]) }
        : { ids }
    }
  )
  // A task's chat goes on where the task runs.
  const ofTasks = createMemo(
    () => new Set(on() ? input.tasks().map(({ conversation }) => conversation.channelId) : [])
  )
  return {
    own,
    on,
    known: () => input.lead() !== undefined,
    has: (channel) =>
      on() &&
      input.lead() !== undefined &&
      channel?.kind === 'direct_agent' &&
      channel.agentId === input.lead() &&
      !channel.taskId &&
      !goesOn().ids.has(channel.id) &&
      !unsent().has(channel.id) &&
      !ofTasks().has(channel.id),
    startsWith: (agentId) => on() && (agentId === undefined || agentId === input.lead()),
  }
}

/** A one-to-one chat that the person pays for: the first of these is what a Roam that is on by default
 * is downloaded for. */
export const needsRoam = (
  start: Pick<NewConversationStart, 'groupAgentIds' | 'leadModel'>
): boolean =>
  !start.groupAgentIds &&
  start.leadModel !== undefined &&
  start.leadModel.fundingSource !== 'hq_managed'
