import type {
  AgentHqModelConnectionsClient,
  ApiModelDefaultsSetInput,
  ApiModelFundingBinding,
  ApiModelFundingView,
} from '@adea-ai/api-client/model-connections'
import { type QueryClient, useQueryClient } from '@tanstack/solid-query'
import { onAttentionChange, pageIdle } from '@adea-ai/state/visible-interval'
import { useMutation, useQuery } from './use-query'

import { clientIdentity } from './client-identity'

export const modelConnectionsQueryKeys = {
  all: (workspaceId: string) => ['workspaces', workspaceId, 'model-connections'] as const,
  list: (workspaceId: string) => [...modelConnectionsQueryKeys.all(workspaceId), 'list'] as const,
  defaults: (workspaceId: string) =>
    [...modelConnectionsQueryKeys.all(workspaceId), 'defaults'] as const,
  funding: (workspaceId: string, binding?: ApiModelFundingBinding) =>
    [
      ...modelConnectionsQueryKeys.all(workspaceId),
      'funding',
      binding?.executionId ?? '',
      binding?.attemptId ?? '',
      binding?.selectionRef ?? '',
      binding?.selectionRevision ?? 0,
    ] as const,
  listForClient: (workspaceId: string, clientKey: number) =>
    [...modelConnectionsQueryKeys.list(workspaceId), 'client', clientKey] as const,
  defaultsForClient: (workspaceId: string, clientKey: number) =>
    [...modelConnectionsQueryKeys.defaults(workspaceId), 'client', clientKey] as const,
  fundingForClient: (
    workspaceId: string,
    binding: ApiModelFundingBinding | undefined,
    clientKey: number
  ) => [...modelConnectionsQueryKeys.funding(workspaceId, binding), 'client', clientKey] as const,
}

// A signed client can be replaced while the workspace remains selected (for
// example after reconnecting). Inventory responses are authority-scoped to
// that client, so every key carries `clientIdentity(client)`: sharing the
// workspace-only entry would expose the previous client's model data to the
// replacement client. Defaults and funding are also authority-scoped, even when
// the workspace and execution match.
/** How often a machine that can't tell its models yet is asked again: its first start takes minutes. */
export const MODELS_STARTING_POLL_MS = 5_000

/** The machine answered, but its agents are not up (or on their way up) there. */
export const modelsNotServed = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  (error as { code?: unknown }).code === 'READINESS_UNAVAILABLE'

/** Readiness polling slows tenfold while nobody has attended the page for ten minutes. */
const MODELS_IDLE_POLL_FACTOR = 10

/** With no data TanStack clears the error while it asks again, and then the timer is already set. */
const untilServed = (query: Readonly<{ state: Readonly<{ error: unknown }> }>) =>
  modelsNotServed(query.state.error)
    ? pageIdle()
      ? MODELS_STARTING_POLL_MS * MODELS_IDLE_POLL_FACTOR
      : MODELS_STARTING_POLL_MS
    : false

/**
 * Reads active model readiness queries again as soon as someone returns to an idle page, so the
 * slower idle cadence never makes a ready machine wait for its next poll to be noticed.
 */
export function refetchModelReadinessOnReturn(queryClient: Pick<QueryClient, 'refetchQueries'>) {
  let wasIdle = pageIdle()
  return onAttentionChange(() => {
    const returned = wasIdle && !pageIdle()
    wasIdle = pageIdle()
    if (!returned) return
    void queryClient.refetchQueries(
      {
        predicate: (query) =>
          modelsNotServed(query.state.error) &&
          query.queryKey[0] === 'workspaces' &&
          query.queryKey[2] === 'model-connections' &&
          (query.queryKey[3] === 'list' || query.queryKey[3] === 'defaults'),
        type: 'active',
      },
      { cancelRefetch: false }
    )
  })
}

export const modelConnectionsQueryOptions = {
  list: (client: AgentHqModelConnectionsClient, workspaceId?: string, enabled = true) => ({
    queryKey: modelConnectionsQueryKeys.listForClient(workspaceId ?? '', clientIdentity(client)),
    queryFn: () => client.listModelConnections(workspaceId!),
    enabled: Boolean(workspaceId) && enabled,
    retry: false,
    refetchInterval: untilServed,
  }),
  defaults: (client: AgentHqModelConnectionsClient, workspaceId?: string, enabled = true) => ({
    queryKey: modelConnectionsQueryKeys.defaultsForClient(
      workspaceId ?? '',
      clientIdentity(client)
    ),
    queryFn: () => client.getWorkspaceModelDefaults(workspaceId!),
    enabled: Boolean(workspaceId) && enabled,
    retry: false,
    refetchInterval: untilServed,
  }),
  funding: (
    client: AgentHqModelConnectionsClient,
    workspaceId?: string,
    binding?: ApiModelFundingBinding,
    enabled = true
  ) => ({
    queryKey: modelConnectionsQueryKeys.fundingForClient(
      workspaceId ?? '',
      binding,
      clientIdentity(client)
    ),
    queryFn: () => client.getModelSelectionFunding(workspaceId!, binding!),
    enabled: Boolean(workspaceId && binding) && enabled,
    retry: false,
    staleTime: 0,
    gcTime: 0,
  }),
}

export const modelConnectionsMutationOptions = {
  setDefaults: (
    client: AgentHqModelConnectionsClient,
    queryClient: QueryClient,
    workspaceId: string
  ) => ({
    mutationFn: (input: ApiModelDefaultsSetInput) =>
      client.setWorkspaceModelDefaults(workspaceId, input),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: modelConnectionsQueryKeys.all(workspaceId) })
    },
  }),
}

type Accessor<T> = () => T

export function useModelConnectionsQuery(
  client: AgentHqModelConnectionsClient,
  workspaceId: Accessor<string | undefined>,
  enabled: Accessor<boolean> = () => true
) {
  return useQuery(() => modelConnectionsQueryOptions.list(client, workspaceId(), enabled()))
}

export function useWorkspaceModelDefaultsQuery(
  client: AgentHqModelConnectionsClient,
  workspaceId: Accessor<string | undefined>,
  enabled: Accessor<boolean> = () => true
) {
  return useQuery(() => modelConnectionsQueryOptions.defaults(client, workspaceId(), enabled()))
}

export function useSetWorkspaceModelDefaultsMutation(
  client: AgentHqModelConnectionsClient,
  workspaceId: Accessor<string>
) {
  const queryClient = useQueryClient()
  return useMutation(() =>
    modelConnectionsMutationOptions.setDefaults(client, queryClient, workspaceId())
  )
}

/** Expired ready disclosures are never displayed as current payer authority. */
export function currentModelFundingView(
  value: ApiModelFundingView,
  now = Date.now()
): ApiModelFundingView {
  if (value.state === 'blocked' || Date.parse(value.expiresAt) > now) return value
  return {
    schemaVersion: value.schemaVersion,
    workspaceId: value.workspaceId,
    executionId: value.executionId,
    attemptId: value.attemptId,
    selectionRef: value.selectionRef,
    selectionRevision: value.selectionRevision,
    state: 'blocked',
    reasonCode: 'READINESS_UNAVAILABLE',
  }
}
