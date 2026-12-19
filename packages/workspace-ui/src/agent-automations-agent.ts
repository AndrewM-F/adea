/*
 * Agent view › Automations (adea#441): which agent the shown conversation is with, and whether its
 * automations are the ones this computer's agent host keeps. Kept apart from the panel and its
 * model so the shell can name the agent without loading either.
 */
import type { AgentSummary, ChannelSummary } from '@adea-ai/types'

/** The agent Agent view shows, as far as automations care. */
export type AutomationsAgent = Readonly<{
  id: string
  name: string
  /**
   * Whether this agent's automations are the ones this computer's agent host keeps: true for the
   * workspace's lead (Octy), which the host runs. Every other agent has none here.
   */
  ownsHostAutomations: boolean
}>

/**
 * The agent of the conversation Agent view shows, for its Automations: the direct conversation's
 * agent in this workspace, or none (no conversation, a group, or lists not read yet).
 */
export function automationsAgentFor(
  input: Readonly<{
    workspaceId: string | undefined
    channelId: string | null
    channels: readonly Pick<ChannelSummary, 'id' | 'kind' | 'agentId' | 'workspaceId'>[]
    agents: readonly Pick<
      AgentSummary,
      'id' | 'name' | 'isWorkspaceLead' | 'workspaceId' | 'lifecycleState'
    >[]
  }>
): AutomationsAgent | undefined {
  const { workspaceId, channelId } = input
  if (!workspaceId || !channelId) return undefined
  const channel = input.channels.find(
    (entry) => entry.id === channelId && entry.workspaceId === workspaceId
  )
  if (channel?.kind !== 'direct_agent' || !channel.agentId) return undefined
  const agent = input.agents.find(
    (entry) => entry.id === channel.agentId && entry.workspaceId === workspaceId
  )
  if (!agent) return undefined
  return {
    id: agent.id,
    name: agent.name,
    ownsHostAutomations: agent.isWorkspaceLead === true && agent.lifecycleState === 'active',
  }
}
