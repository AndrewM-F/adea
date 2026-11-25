import { describe, expect, test } from 'bun:test'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import { QueryClient } from '@tanstack/solid-query'

import {
  controlPlaneMutationOptions,
  controlPlaneQueryKeys,
  controlPlaneQueryOptions,
  PI_HOST_STARTING_POLL_MS,
} from '../../src/control-plane'

function recordingClient() {
  const calls: unknown[][] = []
  const record =
    (name: string) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args])
      return {}
    }
  const api = {
    createProviderKey: record('create'),
    listProviderKeys: record('connections'),
    revokeProviderKey: record('revoke'),
    rotateProviderKey: record('rotate'),
  } as unknown as AgentHqApiClient
  return { api, calls }
}

function recordingQueryClient() {
  const queryClient = new QueryClient()
  const invalidated: unknown[] = []
  queryClient.invalidateQueries = (async (filters: { queryKey: unknown }) => {
    invalidated.push(filters.queryKey)
  }) as QueryClient['invalidateQueries']
  return { invalidated, queryClient }
}

describe('control plane query contracts', () => {
  test('keys sit under the workspace prefix so leaving a workspace releases them', async () => {
    const { api, calls } = recordingClient()
    expect(controlPlaneQueryKeys.providerKeys('w')).toEqual([
      'workspaces',
      'w',
      'control-plane',
      'provider-keys',
    ])
    expect(controlPlaneQueryOptions.providerKeys(api, undefined).enabled).toBe(false)
    expect(controlPlaneQueryOptions.providerKeys(api, 'w', false).enabled).toBe(false)
    // A refusal (unconfigured deployment, missing route) is a state, not a retry loop.
    expect(controlPlaneQueryOptions.providerKeys(api, 'w').retry).toBe(false)
    // Except while the machine's Pi host says it is starting: then it is read again shortly.
    const poll = controlPlaneQueryOptions.providerKeys(api, 'w').refetchInterval
    expect(
      poll({ state: { error: { code: 'pi_device_unavailable', reason: 'host_starting' } } })
    ).toBe(PI_HOST_STARTING_POLL_MS)
    expect(poll({ state: { error: { code: 'pi_device_unavailable', reason: 'idle' } } })).toBe(
      false
    )
    expect(poll({ state: { error: null } })).toBe(false)
    await controlPlaneQueryOptions.providerKeys(api, 'w').queryFn()
    expect(calls).toEqual([['connections', 'w']])
  })

  test('mutations mint idempotency keys and refresh only the list they change', async () => {
    const { api, calls } = recordingClient()
    const { invalidated, queryClient } = recordingQueryClient()

    const create = controlPlaneMutationOptions.createProviderKey(api, queryClient, 'w')
    await create.mutationFn({
      connectorRef: 'openai:default',
      provider: 'openai',
      secret: 's3cr3t-value',
    })
    await create.onSuccess()
    const rotate = controlPlaneMutationOptions.rotateProviderKey(api, queryClient, 'w')
    await rotate.mutationFn({
      credentialId: 'crd_1',
      input: { expectedRevision: 1, secret: 's3cr3t-value' },
    })
    const revoke = controlPlaneMutationOptions.revokeProviderKey(api, queryClient, 'w')
    await revoke.mutationFn({ credentialId: 'crd_1' })
    await revoke.onSuccess()

    expect(calls[0]).toEqual([
      'create',
      'w',
      {
        connectorRef: 'openai:default',
        idempotencyKey: expect.stringMatching(/^adea-[0-9a-f-]{36}$/u),
        provider: 'openai',
        secret: 's3cr3t-value',
      },
    ])
    expect(calls[1]?.slice(0, 3)).toEqual(['rotate', 'w', 'crd_1'])
    expect(calls[2]).toEqual(['revoke', 'w', 'crd_1', { idempotencyKey: expect.any(String) }])
    expect(invalidated).toEqual([
      controlPlaneQueryKeys.providerKeys('w'),
      controlPlaneQueryKeys.providerKeys('w'),
    ])
    // Mutations carrying a secret are not kept in the mutation cache.
    expect(create.gcTime).toBe(0)
    expect(rotate.gcTime).toBe(0)
    // No query key ever carries secret material.
    expect(JSON.stringify(invalidated)).not.toContain('s3cr3t')
  })
})
