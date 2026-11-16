import type {
  AgentHqApiClient,
  ApiCatalogLifecycleInput,
  ApiProviderKeyCreateInput,
  ApiProviderKeyRotateInput,
  ApiSkillPublishInput,
} from '@adea-ai/api-client'
import { type QueryClient, useMutation, useQueryClient } from '@tanstack/solid-query'
import { useQuery } from './use-query'

/**
 * Workspace Skills (ADR 0013), served by the Control Plane through Adea's
 * workspace routes, and provider keys, answered by the desktop app on the
 * workspace's machine. Keys sit under the workspace prefix so leaving a
 * workspace releases them with the rest of its cache. Every mutation mints its
 * own idempotency key unless the caller supplies one, and refreshes the list
 * it changed.
 *
 * Provider key secrets pass through `mutationFn` once and are never part of a
 * query key, cached result or invalidation.
 */
export const controlPlaneQueryKeys = {
  all: (workspaceId: string) => ['workspaces', workspaceId, 'control-plane'] as const,
  agentProfiles: (workspaceId: string) =>
    ['workspaces', workspaceId, 'control-plane', 'agent-profiles'] as const,
  providerKeys: (workspaceId: string) =>
    ['workspaces', workspaceId, 'control-plane', 'provider-keys'] as const,
  skills: (workspaceId: string) => ['workspaces', workspaceId, 'control-plane', 'skills'] as const,
}

/** A fresh key per user action; retries of that action reuse it. */
export function controlPlaneIdempotencyKey(): string {
  return `adea-${crypto.randomUUID()}`
}

export const controlPlaneQueryOptions = {
  agentProfiles: (client: AgentHqApiClient, workspaceId?: string, enabled = true) => ({
    enabled: Boolean(workspaceId) && enabled,
    queryFn: () => client.listWorkspaceAgentProfiles(workspaceId!),
    queryKey: controlPlaneQueryKeys.agentProfiles(workspaceId ?? ''),
    retry: false,
  }),
  providerKeys: (client: AgentHqApiClient, workspaceId?: string, enabled = true) => ({
    enabled: Boolean(workspaceId) && enabled,
    queryFn: () => client.listProviderKeys(workspaceId!),
    queryKey: controlPlaneQueryKeys.providerKeys(workspaceId ?? ''),
    retry: false,
  }),
  skills: (client: AgentHqApiClient, workspaceId?: string, enabled = true) => ({
    enabled: Boolean(workspaceId) && enabled,
    queryFn: () => client.listWorkspaceSkills(workspaceId!),
    queryKey: controlPlaneQueryKeys.skills(workspaceId ?? ''),
    retry: false,
  }),
}

type WithOptionalKey<T extends { idempotencyKey: string }> = Omit<T, 'idempotencyKey'> &
  Readonly<{ idempotencyKey?: string }>

export type CatalogLifecycleVariables = Readonly<{
  kind: 'profile' | 'skill'
  id: string
  action: 'deprecate' | 'revoke'
  input: WithOptionalKey<ApiCatalogLifecycleInput>
}>

export const controlPlaneMutationOptions = {
  changeCatalogLifecycle: (
    client: AgentHqApiClient,
    queryClient: QueryClient,
    workspaceId: string
  ) => ({
    mutationFn: (variables: CatalogLifecycleVariables) =>
      client.changeWorkspaceCatalogLifecycle(
        workspaceId,
        { action: variables.action, id: variables.id, kind: variables.kind },
        {
          ...variables.input,
          idempotencyKey: variables.input.idempotencyKey ?? controlPlaneIdempotencyKey(),
        }
      ),
    onSuccess: async (_data: unknown, variables: CatalogLifecycleVariables) => {
      await queryClient.invalidateQueries({
        queryKey:
          variables.kind === 'profile'
            ? controlPlaneQueryKeys.agentProfiles(workspaceId)
            : controlPlaneQueryKeys.skills(workspaceId),
      })
    },
  }),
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
  publishSkill: (client: AgentHqApiClient, queryClient: QueryClient, workspaceId: string) => ({
    mutationFn: (input: WithOptionalKey<ApiSkillPublishInput>) =>
      client.publishWorkspaceSkill(workspaceId, {
        ...input,
        idempotencyKey: input.idempotencyKey ?? controlPlaneIdempotencyKey(),
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: controlPlaneQueryKeys.skills(workspaceId) })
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

export function useWorkspaceSkillsQuery(
  client: AgentHqApiClient,
  workspaceId: Accessor<string | undefined>
) {
  return useQuery(() => controlPlaneQueryOptions.skills(client, workspaceId()))
}

export function useWorkspaceAgentProfilesQuery(
  client: AgentHqApiClient,
  workspaceId: Accessor<string | undefined>
) {
  return useQuery(() => controlPlaneQueryOptions.agentProfiles(client, workspaceId()))
}

export function useProviderKeysQuery(
  client: AgentHqApiClient,
  workspaceId: Accessor<string | undefined>
) {
  return useQuery(() => controlPlaneQueryOptions.providerKeys(client, workspaceId()))
}

export function useCatalogLifecycleMutation(
  client: AgentHqApiClient,
  workspaceId: Accessor<string>
) {
  const queryClient = useQueryClient()
  return useMutation(() =>
    controlPlaneMutationOptions.changeCatalogLifecycle(client, queryClient, workspaceId())
  )
}

export function usePublishSkillMutation(client: AgentHqApiClient, workspaceId: Accessor<string>) {
  const queryClient = useQueryClient()
  return useMutation(() =>
    controlPlaneMutationOptions.publishSkill(client, queryClient, workspaceId())
  )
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
