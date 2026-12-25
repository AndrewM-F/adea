import { describe, expect, test } from 'bun:test'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import { MutationObserver, QueryClient, QueryObserver } from '@tanstack/solid-query'
import { agentMutationOptions, agentQueryKeys, agentQueryOptions } from '../../src'

const agent = {
  createdAt: 'now',
  id: 'agent-1',
  lifecycleState: 'active' as const,
  name: 'Ada',
  presentationMetadata: {},
  profile: { id: 'engineer', state: 'available' as const, version: '1' },
  updatedAt: 'now',
  workspaceId: 'workspace-1',
}
const client = {
  createAgent: async () => ({ agent }),
  listAgents: async () => [agent],
} as unknown as AgentHqApiClient

describe('Agent query contracts', () => {
  test('keeps Agent caches workspace scoped and primes identity after creation', async () => {
    expect(agentQueryOptions.list(client, 'workspace-1').queryKey).toEqual([
      'workspaces',
      'workspace-1',
      'agents',
      'list',
    ])
    const queryClient = new QueryClient()
    const mutation = agentMutationOptions.create(client, queryClient, 'workspace-1')
    const result = await mutation.mutationFn({
      name: 'Ada',
      profileId: 'engineer',
      profileVersion: '1',
    })
    await mutation.onSuccess(result)
    expect(queryClient.getQueryData(agentQueryKeys.detail('workspace-1', agent.id))).toEqual({
      agent,
    })
  })

  test('sends a create’s idempotency key as the request’s, never in the Agent', async () => {
    const calls: unknown[] = []
    const mutation = agentMutationOptions.create(
      {
        createAgent: async (...args: unknown[]) => {
          calls.push(args)
          return { agent }
        },
      } as unknown as AgentHqApiClient,
      new QueryClient(),
      'workspace-1'
    )
    const input = { name: 'Ada', profileId: 'engineer', profileVersion: '1' }
    await mutation.mutationFn({ ...input, idempotencyKey: 'create-1' })
    expect(calls).toEqual([['workspace-1', input, 'create-1']])
  })

  test('reads the Agents again after one was refused, so the next opening is current', async () => {
    let name = 'Ada'
    const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000 } } })
    const refusing = {
      listAgents: async () => [{ ...agent, name }],
      updateAgentPresentation: async () => {
        throw new Error('AGENT_REVISION_CONFLICT')
      },
    } as unknown as AgentHqApiClient
    const list = new QueryObserver(queryClient, agentQueryOptions.list(refusing, 'workspace-1'))
    const stop = list.subscribe(() => undefined)
    await list.refetch()
    name = 'Renamed elsewhere'
    const save = new MutationObserver(
      queryClient,
      agentMutationOptions.presentation(refusing, queryClient, 'workspace-1')
    )
    const input = { agentId: agent.id, presentation: { expectedRevision: 0, name: 'Mine' } }
    await expect(save.mutate(input)).rejects.toThrow('AGENT_REVISION_CONFLICT')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(list.getCurrentResult().data?.[0]?.name).toBe('Renamed elsewhere')
    stop()
  })
})
