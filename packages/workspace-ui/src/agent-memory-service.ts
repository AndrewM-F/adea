// The workspace client's Agent memory routes, as the memory section uses them (#440). Kept apart
// from the section so the shell can hand it over without loading the section's UI.
import type { AgentHqApiClient, ApiAgentMemoryResponse } from '@adea-ai/api-client'

import type { AgentMemoryService, AgentMemoryView } from './agent-memory-section'

/** An older host answers facts only: nothing of it waits for review. */
export const agentMemoryViewOf = (response: ApiAgentMemoryResponse): AgentMemoryView => ({
  memory: response.memory,
  proposals: response.proposals ?? [],
})

export function agentMemoryService(
  client: Pick<
    AgentHqApiClient,
    | 'listAgentMemory'
    | 'saveAgentMemory'
    | 'forgetAgentMemory'
    | 'editAgentMemory'
    | 'reviewAgentMemory'
    | 'resetAgentMemory'
  >,
  workspaceId: () => string
): AgentMemoryService {
  return {
    list: async (agentId) =>
      agentMemoryViewOf(await client.listAgentMemory(workspaceId(), agentId)),
    save: async (agentId, text, requestId) =>
      agentMemoryViewOf(await client.saveAgentMemory(workspaceId(), agentId, { text }, requestId)),
    forget: async (agentId, entryId) =>
      agentMemoryViewOf(await client.forgetAgentMemory(workspaceId(), agentId, entryId)),
    edit: async (agentId, entryId, text, expectedRevision) =>
      agentMemoryViewOf(
        await client.editAgentMemory(workspaceId(), agentId, entryId, { text, expectedRevision })
      ),
    review: async (agentId, entryId, review) =>
      agentMemoryViewOf(await client.reviewAgentMemory(workspaceId(), agentId, entryId, review)),
    reset: async (agentId) =>
      agentMemoryViewOf(await client.resetAgentMemory(workspaceId(), agentId)),
  }
}
