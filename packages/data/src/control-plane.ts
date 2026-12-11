import type {
  AgentHqApiClient,
  ApiProviderKeyCreateInput,
  ApiProviderKeyRotateInput,
  ApiProviderKeyScope,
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
  /** This machine's own keys, answered under the workspace's path; every workspace inherits them. */
  machineProviderKeys: (workspaceId: string) =>
    ['workspaces', workspaceId, 'control-plane', 'provider-keys', 'machine'] as const,
}

/** The list a scope's keys are cached under. */
export function providerKeysQueryKey(
  workspaceId: string,
  scope: ApiProviderKeyScope = 'workspace'
) {
  return scope === 'machine'
    ? controlPlaneQueryKeys.machineProviderKeys(workspaceId)
    : controlPlaneQueryKeys.providerKeys(workspaceId)
}

/** A fresh key per user action; retries of that action reuse it. */
export function controlPlaneIdempotencyKey(): string {
  return `adea-${crypto.randomUUID()}`
}

/** How often the keys are asked again while the machine's Pi host says it is starting. */
export const PI_HOST_STARTING_POLL_MS = 1_500
/**
 * Consecutive refusals asked again at the quick interval before the poll slows: 40 at 1.5 seconds is
 * about a minute. A host still starting after that is asked every few seconds, so a host that never
 * comes up costs one read every five seconds rather than every 1.5 seconds without end.
 */
export const PI_HOST_STARTING_QUICK_POLLS = 40
export const PI_HOST_STARTING_SLOW_POLL_MS = 5_000

/** The desktop's refusal while its Pi host is on its way up (`reason: host_starting`). */
export function piHostStartingError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const { code, reason } = error as { code?: unknown; reason?: unknown }
  return code === 'pi_device_unavailable' && reason === 'host_starting'
}

type ProviderKeyQuery = Readonly<{
  state: Readonly<{
    error: unknown
    errorUpdateCount?: number
    dataUpdateCount?: number
    fetchStatus?: string
  }>
}>

const providerStartRuns = new WeakMap<
  ProviderKeyQuery,
  { start: number; latest: number; dataUpdates: number }
>()

function providerKeyStartingInterval(query: ProviderKeyQuery): number | false {
  const { error, errorUpdateCount = 0, dataUpdateCount = 0, fetchStatus } = query.state
  if (!piHostStartingError(error)) {
    // With no data TanStack clears the error at fetch start, not on recovery alone.
    if (fetchStatus !== 'fetching') providerStartRuns.delete(query)
    return false
  }
  const previous = providerStartRuns.get(query)
  const contiguous =
    previous &&
    previous.dataUpdates === dataUpdateCount &&
    errorUpdateCount >= previous.latest &&
    errorUpdateCount <= previous.latest + 1
  const start = contiguous ? previous.start : errorUpdateCount
  providerStartRuns.set(query, { start, latest: errorUpdateCount, dataUpdates: dataUpdateCount })
  return errorUpdateCount - start + 1 <= PI_HOST_STARTING_QUICK_POLLS
    ? PI_HOST_STARTING_POLL_MS
    : PI_HOST_STARTING_SLOW_POLL_MS
}

export const controlPlaneQueryOptions = {
  providerKeys: (
    client: AgentHqApiClient,
    workspaceId?: string,
    enabled = true,
    scope: ApiProviderKeyScope = 'workspace'
  ) => ({
    enabled: Boolean(workspaceId) && enabled,
    queryFn: () =>
      scope === 'machine'
        ? client.listProviderKeys(workspaceId!, scope)
        : client.listProviderKeys(workspaceId!),
    queryKey: providerKeysQueryKey(workspaceId ?? '', scope),
    retry: false,
    refetchInterval: providerKeyStartingInterval,
  }),
}

/** The scope argument, left out for a workspace's own keys (the client's default). */
const scoped = (scope: ApiProviderKeyScope): [] | ['machine'] =>
  scope === 'machine' ? ['machine'] : []

type WithOptionalKey<T extends { idempotencyKey: string }> = Omit<T, 'idempotencyKey'> &
  Readonly<{ idempotencyKey?: string }>

export const controlPlaneMutationOptions = {
  createProviderKey: (
    client: AgentHqApiClient,
    queryClient: QueryClient,
    workspaceId: string,
    scope: ApiProviderKeyScope = 'workspace'
  ) => ({
    // The variables carry the write-only secret: drop the finished mutation
    // from the cache at once instead of keeping it for the default window.
    gcTime: 0,
    mutationFn: (input: WithOptionalKey<ApiProviderKeyCreateInput>) =>
      client.createProviderKey(
        workspaceId,
        { ...input, idempotencyKey: input.idempotencyKey ?? controlPlaneIdempotencyKey() },
        ...scoped(scope)
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: controlPlaneQueryKeys.providerKeys(workspaceId),
      })
    },
  }),
  revokeProviderKey: (
    client: AgentHqApiClient,
    queryClient: QueryClient,
    workspaceId: string,
    scope: ApiProviderKeyScope = 'workspace'
  ) => ({
    mutationFn: (variables: Readonly<{ credentialId: string; idempotencyKey?: string }>) =>
      client.revokeProviderKey(
        workspaceId,
        variables.credentialId,
        { idempotencyKey: variables.idempotencyKey ?? controlPlaneIdempotencyKey() },
        ...scoped(scope)
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: controlPlaneQueryKeys.providerKeys(workspaceId),
      })
    },
  }),
  rotateProviderKey: (
    client: AgentHqApiClient,
    queryClient: QueryClient,
    workspaceId: string,
    scope: ApiProviderKeyScope = 'workspace'
  ) => ({
    // The variables carry the write-only secret: drop the finished mutation
    // from the cache at once instead of keeping it for the default window.
    gcTime: 0,
    mutationFn: (
      variables: Readonly<{
        credentialId: string
        input: WithOptionalKey<ApiProviderKeyRotateInput>
      }>
    ) =>
      client.rotateProviderKey(
        workspaceId,
        variables.credentialId,
        {
          ...variables.input,
          idempotencyKey: variables.input.idempotencyKey ?? controlPlaneIdempotencyKey(),
        },
        ...scoped(scope)
      ),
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
  workspaceId: Accessor<string | undefined>,
  scope: ApiProviderKeyScope = 'workspace'
) {
  return useQuery(() => controlPlaneQueryOptions.providerKeys(client, workspaceId(), true, scope))
}

export function useCreateProviderKeyMutation(
  client: AgentHqApiClient,
  workspaceId: Accessor<string>,
  scope: ApiProviderKeyScope = 'workspace'
) {
  const queryClient = useQueryClient()
  return useMutation(() =>
    controlPlaneMutationOptions.createProviderKey(client, queryClient, workspaceId(), scope)
  )
}

export function useRotateProviderKeyMutation(
  client: AgentHqApiClient,
  workspaceId: Accessor<string>,
  scope: ApiProviderKeyScope = 'workspace'
) {
  const queryClient = useQueryClient()
  return useMutation(() =>
    controlPlaneMutationOptions.rotateProviderKey(client, queryClient, workspaceId(), scope)
  )
}

export function useRevokeProviderKeyMutation(
  client: AgentHqApiClient,
  workspaceId: Accessor<string>,
  scope: ApiProviderKeyScope = 'workspace'
) {
  const queryClient = useQueryClient()
  return useMutation(() =>
    controlPlaneMutationOptions.revokeProviderKey(client, queryClient, workspaceId(), scope)
  )
}
