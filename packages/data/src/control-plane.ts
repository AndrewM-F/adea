import type {
  AgentHqApiClient,
  ApiProviderKeyCreateInput,
  ApiProviderKeyRotateInput,
} from '@adea-ai/api-client'
import { type QueryClient, useQueryClient } from '@tanstack/solid-query'
import { useMutation, useQuery } from './use-query'

/**
 * Workspace provider keys, answered by the desktop app on the workspace's
 * machine. Keys sit under the workspace prefix so leaving a workspace releases
 * them with the rest of its cache. Every mutation mints its
 * own idempotency key unless the caller supplies one, and refreshes the list
 * it changed.
 *
 * Provider key secrets pass through `mutationFn` once and are never part of a
 * query key, cached result or invalidation.
 */
export const controlPlaneQueryKeys = {
  all: (workspaceId: string) => ['workspaces', workspaceId, 'control-plane'] as const,
  providerKeys: (workspaceId: string) =>
    ['workspaces', workspaceId, 'control-plane', 'provider-keys'] as const,
}

/** A fresh key per user action; retries of that action reuse it. */
export function controlPlaneIdempotencyKey(): string {
  return `adea-${crypto.randomUUID()}`
}

export const controlPlaneQueryOptions = {
  providerKeys: (client: AgentHqApiClient, workspaceId?: string, enabled = true) => ({
    enabled: Boolean(workspaceId) && enabled,
    queryFn: () => client.listProviderKeys(workspaceId!),
    queryKey: controlPlaneQueryKeys.providerKeys(workspaceId ?? ''),
    retry: false,
  }),
}

type WithOptionalKey<T extends { idempotencyKey: string }> = Omit<T, 'idempotencyKey'> &
  Readonly<{ idempotencyKey?: string }>

export const controlPlaneMutationOptions = {
  createProviderKey: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) => ({
    // The variables carry the write-only secret: drop the finished mutation
    // from the cache at once instead of keeping it for the default window.
    gcTime: 0,
    mutationFn: (input: WithOptionalKey<ApiProviderKeyCreateInput>) =>
      client.createProviderKey(workspaceId, {
        ...input,
        idempotencyKey: input.idempotencyKey ?? controlPlaneIdempotencyKey(),
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: controlPlaneQueryKeys.providerKeys(workspaceId),
      })
    },
  }),
  revokeProviderKey: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) => ({
    mutationFn: (variables: Readonly<{ credentialId: string; idempotencyKey?: string }>) =>
      client.revokeProviderKey(workspaceId, variables.credentialId, {
        idempotencyKey: variables.idempotencyKey ?? controlPlaneIdempotencyKey(),
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: controlPlaneQueryKeys.providerKeys(workspaceId),
      })
    },
  }),
  rotateProviderKey: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) => ({
    // The variables carry the write-only secret: drop the finished mutation
    // from the cache at once instead of keeping it for the default window.
    gcTime: 0,
    mutationFn: (
      variables: Readonly<{
        credentialId: string
        input: WithOptionalKey<ApiProviderKeyRotateInput>
      }>
    ) =>
      client.rotateProviderKey(workspaceId, variables.credentialId, {
        ...variables.input,
        idempotencyKey: variables.input.idempotencyKey ?? controlPlaneIdempotencyKey(),
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: controlPlaneQueryKeys.providerKeys(workspaceId),
      })
    },
  }),
}

type Accessor<T> = () => T

export function useProviderKeysQuery(
  client: AgentHqApiClient,
  workspaceId: Accessor<string | undefined>
) {
  return useQuery(() => controlPlaneQueryOptions.providerKeys(client, workspaceId()))
}

export function useCreateProviderKeyMutation(
  client: AgentHqApiClient,
  workspaceId: Accessor<string>
) {
  const queryClient = useQueryClient()
  return useMutation(() =>
    controlPlaneMutationOptions.createProviderKey(client, queryClient, workspaceId())
  )
}

export function useRotateProviderKeyMutation(
  client: AgentHqApiClient,
  workspaceId: Accessor<string>
) {
  const queryClient = useQueryClient()
  return useMutation(() =>
    controlPlaneMutationOptions.rotateProviderKey(client, queryClient, workspaceId())
  )
}

export function useRevokeProviderKeyMutation(
  client: AgentHqApiClient,
  workspaceId: Accessor<string>
) {
  const queryClient = useQueryClient()
  return useMutation(() =>
    controlPlaneMutationOptions.revokeProviderKey(client, queryClient, workspaceId())
  )
}
