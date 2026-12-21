// The model an Agent's named profile asks for (#437), when the person picked none in the chat.
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { AgentSummary } from '@adea-ai/types'

import type { LeadRequestedChoices } from './lead-model-request'

/**
 * The turn's choices with the Agent's profile model and effort as its lead model. A profile that
 * is gone leaves the choices as they were (the workspace default); one that names a model the
 * machine no longer offers is still asked for, so the turn says so instead of running elsewhere.
 */
export async function withAgentModelProfile(
  client: Pick<AgentHqApiClient, 'listAgentModelProfiles'>,
  workspaceId: string,
  agent: Pick<AgentSummary, 'modelProfileId'>,
  choices: LeadRequestedChoices
): Promise<LeadRequestedChoices> {
  if (choices.lead || !agent.modelProfileId) return choices
  const profile = (await client.listAgentModelProfiles(workspaceId)).find(
    (candidate) => candidate.id === agent.modelProfileId
  )
  if (!profile) return choices
  return {
    ...choices,
    lead: {
      connectionRef: profile.connectionRef,
      providerModel: profile.providerModel,
      ...(profile.thinkingLevel ? { thinkingLevel: profile.thinkingLevel } : {}),
    },
  }
}
