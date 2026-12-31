import type { AgentSummary, ChannelSummary } from '@adea-ai/types'
import {
  automationsAgentFor,
  type AutomationsAgent,
} from '@adea-ai/workspace-ui/agent-automations-agent'
import { conversationDisplayLabel } from '@adea-ai/workspace-ui/workspace-model'

export type WorkspaceNavigationIndex = Readonly<{
  /** The automation agent for a shown conversation, by workspace and channel id. */
  agentForChannel(
    workspaceId: string | undefined,
    channelId: string | null
  ): AutomationsAgent | undefined
  /** The workspace lead's direct conversation, when there is one to attach suggestions to. */
  taskSuggestions(
    workspaceId: string | undefined,
    readOnly: boolean | undefined
  ):
    | Readonly<{
        agent: Readonly<{ id: string; name: string }>
        channelId: string
      }>
    | undefined
  /** The name Agent view gives a conversation, for the draft-conflict dialog. */
  conversationName(channelId: string): string
}>

type WorkspaceBucket = {
  channels: Map<string, ChannelSummary>
  agents: Map<string, AgentSummary>
  lead?: AgentSummary
  leadChannel?: ChannelSummary
}

/**
 * Builds the lookups the workspace shell reads for its shown conversation and draft conflicts.
 * The channel, agent and direct-conversation scans happen once per list identity instead of on
 * every getter read or selection change.
 */
export function createWorkspaceNavigationIndex(
  channels: readonly ChannelSummary[],
  agents: readonly AgentSummary[]
): WorkspaceNavigationIndex {
  const workspaces = new Map<string, WorkspaceBucket>()
  const channelsById = new Map<string, ChannelSummary>()
  const agentsById = new Map<string, AgentSummary>()
  let lastWorkspace: string | undefined
  let lastBucket: WorkspaceBucket | undefined
  const bucketFor = (workspaceId: string) => {
    if (lastBucket && lastWorkspace === workspaceId) return lastBucket
    let bucket = workspaces.get(workspaceId)
    if (!bucket) {
      bucket = { channels: new Map(), agents: new Map() }
      workspaces.set(workspaceId, bucket)
    }
    lastWorkspace = workspaceId
    lastBucket = bucket
    return bucket
  }

  for (const agent of agents) {
    const { id, workspaceId, isWorkspaceLead } = agent
    // The display map keeps the last copy, as the previous `new Map(agents.map(...))` did.
    agentsById.set(id, agent)
    const bucket = bucketFor(workspaceId)
    if (bucket.agents.get(id) === undefined) bucket.agents.set(id, agent)
    if (isWorkspaceLead && !bucket.lead) bucket.lead = agent
  }
  for (const channel of channels) {
    const { id, workspaceId, kind, agentId } = channel
    if (channelsById.get(id) === undefined) channelsById.set(id, channel)
    const bucket = bucketFor(workspaceId)
    if (bucket.channels.get(id) === undefined) bucket.channels.set(id, channel)
    if (
      kind === 'direct_agent' &&
      agentId !== undefined &&
      bucket.lead?.id === agentId &&
      !bucket.leadChannel
    )
      bucket.leadChannel = channel
  }

  return {
    agentForChannel(workspaceId, channelId) {
      const bucket = workspaceId === undefined ? undefined : workspaces.get(workspaceId)
      const channel = bucket?.channels.get(channelId ?? '')
      const agent =
        channel?.kind === 'direct_agent' && channel.agentId !== undefined
          ? bucket?.agents.get(channel.agentId)
          : undefined
      // Keep automationsAgentFor as the authority for the result's fields and checks.
      return automationsAgentFor({
        workspaceId,
        channelId,
        channels: channel ? [channel] : [],
        agents: agent ? [agent] : [],
      })
    },
    taskSuggestions(workspaceId, readOnly) {
      if (readOnly || workspaceId === undefined) return undefined
      const bucket = workspaces.get(workspaceId)
      if (!bucket?.lead || !bucket.leadChannel) return undefined
      return {
        agent: { id: bucket.lead.id, name: bucket.lead.name },
        channelId: bucket.leadChannel.id,
      }
    },
    conversationName(channelId) {
      const channel = channelsById.get(channelId)
      if (!channel) return 'another conversation'
      return conversationDisplayLabel(channel, agentsById)
    },
  }
}
