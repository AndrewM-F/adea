import type { AgentSummary, ChannelSummary } from '@adea-ai/types'
import type { ApiMessageResponse } from '@adea-ai/api-client'

/**
 * Whether a conversation takes lead turns: an active direct conversation with the workspace's lead,
 * or with a named agent that answers its conversations itself on the same host (`runsLeadTurns`).
 * Direct/project sessions never inherit lead admission from an unrelated Agent.
 */
export function isWorkspaceLeadConversation(
  channel: ChannelSummary | undefined,
  agent: AgentSummary | undefined
): boolean {
  return Boolean(
    channel?.kind === 'direct_agent' &&
    channel.lifecycleState === 'active' &&
    agent?.lifecycleState === 'active' &&
    (agent.isWorkspaceLead === true || agent.runsLeadTurns === true) &&
    channel.agentId === agent.id &&
    channel.workspaceId === agent.workspaceId
  )
}

/**
 * Whether a conversation is an active direct chat with an agent that lives with an external
 * provider (Grok Bot, OpenAI dot). Unlike local lead agents, external agents in cloud workspaces do
 * not set `runsLeadTurns`, so delivery status and waiting indicators follow this check directly.
 */
export function isExternalAgentConversation(
  channel: ChannelSummary | undefined,
  agent: AgentSummary | undefined
): boolean {
  return Boolean(
    channel?.kind === 'direct_agent' &&
    channel.lifecycleState === 'active' &&
    agent?.lifecycleState === 'active' &&
    agent.external &&
    channel.agentId === agent.id &&
    channel.workspaceId === agent.workspaceId
  )
}

export function messageSubmissionOutcome(
  response: ApiMessageResponse,
  stillCurrent: boolean
): Readonly<{ clearDraft: boolean }> {
  // Once the server has the message it is in the transcript, lead turn or not. A lead turn
  // blocked for setup is started from its own controls, so keeping the draft only invites
  // Enter to post the same message again.
  return { clearDraft: stillCurrent && Boolean(response.message?.id) }
}

/**
 * Whether a conversation's header offers "Add people or agents": an active direct conversation, in a
 * project or not. Adding people turns it into a group in place, and a project-filed one keeps its
 * project. The server decides whether the person may.
 */
export function canAddPeopleToConversation(
  channel: Pick<ChannelSummary, 'kind' | 'lifecycleState'> | undefined
): boolean {
  return channel?.kind === 'direct_agent' && channel.lifecycleState === 'active'
}
