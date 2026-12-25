// The chats Roam takes the place of. In this computer's own workspace that is each one-to-one chat
// with Octy: it can still be read under Earlier conversations, and is written to no more.
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { ChannelSummary, TaskSummary } from '@adea-ai/types'
import { type Accessor, createEffect, createMemo, createSignal } from 'solid-js'

export type ReplacedChats = Readonly<{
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
    /** Roam is on for the workspace. */
    roam: Accessor<boolean>
    lead: Accessor<string | undefined>
    tasks: Accessor<readonly Pick<TaskSummary, 'conversation'>[]>
  }>
): ReplacedChats {
  // What this machine serves is not read from a signal, so a change of it asks again.
  const [served, setServed] = createSignal(0)
  createEffect(input.client, (client) =>
    client.onLocalAgentChange(() => setServed((count) => count + 1))
  )
  const on = createMemo(() => {
    served()
    const workspaceId = input.workspaceId()
    return Boolean(
      workspaceId && input.roam() && input.client().localAgentPort(workspaceId) !== undefined
    )
  })
  // A task's chat goes on where the task runs.
  const ofTasks = createMemo(
    () => new Set(on() ? input.tasks().map(({ conversation }) => conversation.channelId) : [])
  )
  return {
    on,
    known: () => input.lead() !== undefined,
    has: (channel) =>
      on() &&
      input.lead() !== undefined &&
      channel?.kind === 'direct_agent' &&
      channel.agentId === input.lead() &&
      !channel.taskId &&
      !ofTasks().has(channel.id),
    startsWith: (agentId) => on() && (agentId === undefined || agentId === input.lead()),
  }
}
