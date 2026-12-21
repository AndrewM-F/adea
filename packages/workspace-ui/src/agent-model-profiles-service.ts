// The workspace client's named model profile routes (#437), as the Profile picker uses them. Kept
// apart from the dialog so the shell can hand it over without loading the dialog's UI.
import type { AgentHqApiClient } from '@adea-ai/api-client'

import type { AgentModelProfilesService } from './agent-model-profile-dialog'

export function agentModelProfilesService(
  client: Pick<
    AgentHqApiClient,
    | 'listAgentModelProfiles'
    | 'createAgentModelProfile'
    | 'updateAgentModelProfile'
    | 'deleteAgentModelProfile'
    | 'listModelConnections'
  >,
  workspaceId: () => string
): AgentModelProfilesService {
  return {
    list: () => client.listAgentModelProfiles(workspaceId()),
    models: async () => {
      const [{ projectSelectableModels }, inventory] = await Promise.all([
        import('./lead-model-state'),
        client.listModelConnections(workspaceId()),
      ])
      return projectSelectableModels(inventory)
    },
    create: (input) => client.createAgentModelProfile(workspaceId(), input),
    update: (profileId, input) => client.updateAgentModelProfile(workspaceId(), profileId, input),
    remove: (profileId) => client.deleteAgentModelProfile(workspaceId(), profileId),
  }
}
