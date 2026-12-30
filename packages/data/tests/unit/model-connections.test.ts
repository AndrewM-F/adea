import { expect, jest, test } from 'bun:test'
import type {
  ApiModelFundingView,
  AgentHqModelConnectionsClient,
} from '@adea-ai/api-client/model-connections'
import { ModelMetadataUnavailable } from '@adea-ai/api-client/model-projections'
import {
  currentModelFundingView,
  modelConnectionsQueryKeys,
  modelConnectionsQueryOptions,
  MODELS_STARTING_POLL_MS,
  refetchModelReadinessOnReturn,
} from '../../src/model-connections'
import { environmentManager, QueryClient, QueryObserver } from '@tanstack/solid-query'
import { pageAttended } from '@adea-ai/state/visible-interval'

test('model inventory cache identity is isolated between signed clients under one workspace', async () => {
  const first = { listModelConnections: async () => ({ owner: 'first' }) }
  const replacement = { listModelConnections: async () => ({ owner: 'replacement' }) }
  const firstOptions = modelConnectionsQueryOptions.list(
    first as unknown as AgentHqModelConnectionsClient,
    'workspace'
  )
  const replacementOptions = modelConnectionsQueryOptions.list(
    replacement as unknown as AgentHqModelConnectionsClient,
    'workspace'
  )

  expect(firstOptions.queryKey).not.toEqual(replacementOptions.queryKey)
  expect(
    firstOptions.queryKey.slice(0, modelConnectionsQueryKeys.list('workspace').length)
  ).toEqual(modelConnectionsQueryKeys.list('workspace'))
  expect(await firstOptions.queryFn()).toEqual({ owner: 'first' })
  expect(await replacementOptions.queryFn()).toEqual({ owner: 'replacement' })
})

test('defaults and funding cache entries do not cross signed client replacement', async () => {
  const binding = {
    executionId: 'exe_one',
    attemptId: 'att_one',
    selectionRef: 'msel_one',
    selectionRevision: 1,
  }
  const first = {} as AgentHqModelConnectionsClient
  const replacement = {} as AgentHqModelConnectionsClient
  const queries = new QueryClient()
  for (const options of [
    (client: AgentHqModelConnectionsClient) =>
      modelConnectionsQueryOptions.defaults(client, 'workspace'),
    (client: AgentHqModelConnectionsClient) =>
      modelConnectionsQueryOptions.funding(client, 'workspace', binding),
  ]) {
    const firstKey = options(first).queryKey
    const replacementKey = options(replacement).queryKey
    expect(firstKey).not.toEqual(replacementKey)
    expect(options(first).queryKey).toEqual(firstKey)
    queries.setQueryData(firstKey, { owner: 'first' })
    expect(queries.getQueryData(replacementKey)).toBeUndefined()
    await queries.invalidateQueries({ queryKey: modelConnectionsQueryKeys.all('workspace') })
    expect(queries.getQueryState(firstKey)?.isInvalidated).toBeTrue()
  }
  queries.clear()
})

test('late defaults and funding responses cannot replace a new client’s data', async () => {
  const binding = {
    executionId: 'exe_one',
    attemptId: 'att_one',
    selectionRef: 'msel_one',
    selectionRevision: 1,
  }
  for (const kind of ['defaults', 'funding'] as const) {
    let resolveFirst!: (value: unknown) => void
    const firstResult = new Promise((resolve) => {
      resolveFirst = resolve
    })
    const first = {
      getWorkspaceModelDefaults: () => firstResult,
      getModelSelectionFunding: () => firstResult,
    } as unknown as AgentHqModelConnectionsClient
    const replacement = {
      getWorkspaceModelDefaults: async () => ({ owner: 'replacement' }),
      getModelSelectionFunding: async () => ({ owner: 'replacement' }),
    } as unknown as AgentHqModelConnectionsClient
    const options = (client: AgentHqModelConnectionsClient) =>
      kind === 'defaults'
        ? modelConnectionsQueryOptions.defaults(client, 'workspace')
        : modelConnectionsQueryOptions.funding(client, 'workspace', binding)
    const queries = new QueryClient()
    const pending = queries.fetchQuery(options(first))
    const current = options(replacement)
    expect(await queries.fetchQuery(current)).toEqual({ owner: 'replacement' })
    resolveFirst({ owner: 'first' })
    expect(await pending).toEqual({ owner: 'first' })
    expect(queries.getQueryData(current.queryKey)).toEqual({ owner: 'replacement' })
    queries.clear()
  }
})

test('funding query keys bind every accepted execution reference and never use a role default', () => {
  const binding = {
    executionId: 'exe_one',
    attemptId: 'att_one',
    selectionRef: 'msel_one',
    selectionRevision: 1,
  }
  const keys = [
    modelConnectionsQueryKeys.funding('workspace', binding),
    modelConnectionsQueryKeys.funding('workspace', { ...binding, attemptId: 'att_two' }),
    modelConnectionsQueryKeys.funding('workspace', { ...binding, selectionRevision: 2 }),
    modelConnectionsQueryKeys.funding('other-workspace', binding),
  ]
  expect(new Set(keys.map((key) => JSON.stringify(key))).size).toBe(4)
  const client = {} as AgentHqModelConnectionsClient
  expect(modelConnectionsQueryOptions.funding(client, 'workspace').enabled).toBeFalse()
  expect(modelConnectionsQueryOptions.funding(client, 'workspace', binding)).toMatchObject({
    enabled: true,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  })
})

test('expired payer disclosure loses payer fields and preserves only accepted binding', () => {
  const funding: ApiModelFundingView = {
    schemaVersion: 'model-funding-display/v1',
    workspaceId: 'workspace',
    executionId: 'exe_one',
    attemptId: 'att_one',
    selectionRef: 'msel_one',
    selectionRevision: 1,
    state: 'ready',
    provider: 'anthropic',
    providerModel: 'fixture-model',
    accountRef: 'account-one',
    authKind: 'api_key',
    fundingSource: 'byo_api',
    authorityRevision: 1,
    expiresAt: '2026-10-08T12:00:00.000Z',
    fundingOwner: {
      ownerRef: 'payer-one',
      kind: 'workspace_account',
      displayName: 'Team payer',
      revision: 1,
    },
  }
  expect(currentModelFundingView(funding, Date.parse(funding.expiresAt))).toEqual({
    schemaVersion: funding.schemaVersion,
    workspaceId: funding.workspaceId,
    executionId: funding.executionId,
    attemptId: funding.attemptId,
    selectionRef: funding.selectionRef,
    selectionRevision: funding.selectionRevision,
    state: 'blocked',
    reasonCode: 'READINESS_UNAVAILABLE',
  })
})

test('models a starting machine cannot tell yet are asked for again; other failures wait for Retry', () => {
  const { refetchInterval } = modelConnectionsQueryOptions.list(
    {} as AgentHqModelConnectionsClient,
    'workspace'
  )
  const after = (error: unknown) => refetchInterval({ state: { error } })
  expect(after(new ModelMetadataUnavailable('READINESS_UNAVAILABLE'))).toBe(MODELS_STARTING_POLL_MS)
  expect(after(new ModelMetadataUnavailable('PROVIDER_POLICY_DENIED'))).toBe(false)
  expect(after(null)).toBe(false)
})

const readinessClient = (count: { calls: number }) =>
  ({
    listModelConnections: async () => {
      count.calls += 1
      throw new ModelMetadataUnavailable('READINESS_UNAVAILABLE')
    },
  }) as unknown as AgentHqModelConnectionsClient

test('readiness polling slows tenfold while idle and resumes on return without slowing attended', async () => {
  const page = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: Object.assign(new EventTarget(), { visibilityState: 'visible' }),
  })
  environmentManager.setIsServer(() => false)
  // Later than any clock instant an earlier test could have left in the module's input tracker.
  jest.useFakeTimers({ now: Date.now() + 24 * 60 * 60_000 })
  const stops: Array<() => void> = []
  try {
    // The input listener is installed lazily on the first attention read; in
    // a browser that happens long before someone touches the page.
    pageAttended()
    globalThis.dispatchEvent(new Event('pointerdown'))
    const measure = async (workspaceId: string) => {
      const count = { calls: 0 }
      const queryClient = new QueryClient()
      const options = modelConnectionsQueryOptions.list(readinessClient(count), workspaceId)
      const unsubscribe = new QueryObserver(queryClient, options).subscribe(() => undefined)
      try {
        await jest.advanceTimersByTimeAsync(0)
        expect(count.calls).toBe(1)
        count.calls = 0
        await jest.advanceTimersByTimeAsync(60_000)
        return count.calls
      } finally {
        unsubscribe()
        queryClient.clear()
      }
    }

    expect(await measure('attended-workspace')).toBe(12)
    await jest.advanceTimersByTimeAsync(10 * 60_000 + 1)
    expect(await measure('idle-workspace')).toBe(1)

    const resumed = { calls: 0 }
    const queryClient = new QueryClient()
    const options = modelConnectionsQueryOptions.list(readinessClient(resumed), 'resumed-workspace')
    const stopReturn = refetchModelReadinessOnReturn(queryClient)
    stops.push(stopReturn)
    const unsubscribe = new QueryObserver(queryClient, options).subscribe(() => undefined)
    stops.push(() => {
      unsubscribe()
      queryClient.clear()
    })
    await jest.advanceTimersByTimeAsync(0)
    expect(resumed.calls).toBe(1)
    resumed.calls = 0
    globalThis.dispatchEvent(new Event('pointerdown'))
    await jest.advanceTimersByTimeAsync(0)
    expect(resumed.calls).toBe(1)
    await jest.advanceTimersByTimeAsync(60_000)
    expect(resumed.calls).toBe(13)
    expect(options.refetchInterval!({ state: { error: null } } as never)).toBe(false)
  } finally {
    for (let index = stops.length - 1; index >= 0; index -= 1) stops[index]!()
    jest.useRealTimers()
    environmentManager.setIsServer(() => typeof window === 'undefined')
    if (page) Object.defineProperty(globalThis, 'document', page)
    else Reflect.deleteProperty(globalThis, 'document')
  }
})
