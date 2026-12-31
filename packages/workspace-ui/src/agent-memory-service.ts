// The workspace client's Agent memory routes, as the memory section uses them (#440). Kept apart
// from the section so the shell can hand it over without loading the section's UI.
import type {
  AgentHqApiClient,
  ApiAgentMemoryEntry,
  ApiAgentMemoryResponse,
} from '@adea-ai/api-client'

import { createSignal } from 'solid-js'

import type { AgentMemoryService, AgentMemoryView } from './agent-memory-section'

// What an Agent proposed is asked in its chat, in Customize and in Needs you. Deciding it in one of
// them has the others read again.
const [agentMemoryDecisions, setDecisions] = createSignal(0)
export { agentMemoryDecisions }
export const agentMemoryDecided = (): void => void setDecisions((count) => count + 1)

const NO_PROPOSALS: readonly ApiAgentMemoryEntry[] = []

/** An older host answers facts only: nothing of it waits for review. */
export const agentMemoryViewOf = (response: ApiAgentMemoryResponse): AgentMemoryView => ({
  memory: response.memory,
  proposals: response.proposals ?? NO_PROPOSALS,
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
    review: async (agentId, entryId, review) => {
      const reviewed = await client.reviewAgentMemory(workspaceId(), agentId, entryId, review)
      agentMemoryDecided()
      return agentMemoryViewOf(reviewed)
    },
    reset: async (agentId) => {
      const emptied = await client.resetAgentMemory(workspaceId(), agentId)
      agentMemoryDecided()
      return agentMemoryViewOf(emptied)
    },
  }
}
