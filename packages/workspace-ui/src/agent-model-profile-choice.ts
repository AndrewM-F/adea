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
  if (choices.lead) return choices
  const profileId = agent.modelProfileId
  if (!profileId) return choices
  const profiles = await client.listAgentModelProfiles(workspaceId)
  let profile: (typeof profiles)[number] | undefined
  const count = profiles.length
  for (let index = 0; index < count; index++) {
    const candidate = profiles[index]!
    if (candidate.id === profileId) {
      profile = candidate
      break
    }
  }
  if (!profile) return choices
  const thinkingLevel = profile.thinkingLevel
  return {
    ...choices,
    lead: {
      connectionRef: profile.connectionRef,
      providerModel: profile.providerModel,
      ...(thinkingLevel ? { thinkingLevel } : {}),
    },
  }
}
