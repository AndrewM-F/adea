// The workspace client's named model profile routes (#437), as the Profile picker uses them. Kept
// apart from the dialog so the shell can hand it over without loading the dialog's UI.
import type { AgentHqApiClient } from '@adea-ai/api-client'
import { notifyError } from '@adea-ai/app-ui/lib/notify'
import type { AgentSummary } from '@adea-ai/types'

import type { AgentModelProfilesService } from './agent-model-profile-dialog'
import type { SelectableModel } from './lead-model-state'

// One lazy module load for every dialog opening after the first; the projection is
// pure over an immutable machine response, so an unchanged response object reuses it.
let leadModelState: Promise<typeof import('./lead-model-state')> | undefined
const loadLeadModelState = () =>
  (leadModelState ??= import('./lead-model-state').catch((error: unknown) => {
    // Not remembered: the next opening asks for the file again.
    leadModelState = undefined
    throw error
  }))
const modelProjections = new WeakMap<object, readonly SelectableModel[]>()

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
        loadLeadModelState(),
        client.listModelConnections(workspaceId()),
      ])
      if (inventory && typeof inventory === 'object') {
        const cached = modelProjections.get(inventory)
        if (cached) return cached
        const models = projectSelectableModels(inventory)
        modelProjections.set(inventory, models)
        return models
      }
      return projectSelectableModels(inventory)
    },
    create: (input) => client.createAgentModelProfile(workspaceId(), input),
    update: (profileId, input) => client.updateAgentModelProfile(workspaceId(), profileId, input),
    remove: (profileId) => client.deleteAgentModelProfile(workspaceId(), profileId),
  }
}

type AgentCreateInput = Parameters<AgentHqApiClient['createAgent']>[1] &
  Readonly<{ idempotencyKey?: string }>

/** Makes an Agent, then sets the named model profile picked for it (#437), which needs it to exist. */
export async function createAgentWithModelProfile(
  deps: Readonly<{
    client: Pick<AgentHqApiClient, 'setAgentModelProfile'>
    workspaceId: string
    create(input: AgentCreateInput): Promise<AgentSummary>
    refresh(): Promise<unknown>
  }>,
  { modelProfileId, ...input }: AgentCreateInput & Readonly<{ modelProfileId?: string }>
): Promise<void> {
  const created = await deps.create(input)
  if (!modelProfileId) return
  try {
    await deps.client.setAgentModelProfile(deps.workspaceId, created.id, modelProfileId)
  } catch {
    // The Agent exists: failing the create would have the person make a second one.
    notifyError(`${created.name} was created without its profile. Choose it in Customize.`, {
      key: 'agent-create-error',
    })
  }
  await deps.refresh()
}
