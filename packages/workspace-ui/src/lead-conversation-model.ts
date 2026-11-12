import type { AgentSummary, ChannelSummary } from '@adea-ai/types'
import type { ApiMessageResponse } from '@adea-ai/api-client'

/** Direct/project sessions never inherit lead admission from an unrelated Agent. */
export function isWorkspaceLeadConversation(
  channel: ChannelSummary | undefined,
  agent: AgentSummary | undefined
): boolean {
  return Boolean(
    channel?.kind === 'direct_agent' &&
    channel.lifecycleState === 'active' &&
    agent?.lifecycleState === 'active' &&
    agent.isWorkspaceLead === true &&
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
