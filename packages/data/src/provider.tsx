import { workspaceStore } from '@adea-ai/state'
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/solid-query'
import { createEffect, createMemo, onCleanup, Show, type JSX, type ParentProps } from 'solid-js'

import { setWorkspaceEventStreamStatus } from './event-stream-status'
import { createWorkspaceEventSubscription } from './events'

// Equal to `workspaceQueryKeys.bootstrap`; imported there it would pull the whole
// data module (and its query hooks) into this provider.
const WORKSPACE_BOOTSTRAP_KEY = ['workspaces', 'bootstrap'] as const

/** A value that may be supplied as a Solid accessor so subscriptions stay reactive. */
type MaybeAccessor<T> = T | (() => T)

function resolveAccessor<T>(value: MaybeAccessor<T>): T {
  return typeof value === 'function' ? (value as () => T)() : value
}

/**
 * Releases every cached query and in-flight request belonging to one workspace.
 * Workspaces are fully isolated contexts, so leaving one must drop its data
 * instead of keeping it resident until the garbage-collection window closes.
 * User-scoped entries (bootstrap, workspace list) live outside this key and
 * survive the release.
 */
export function releaseWorkspaceCache(queryClient: QueryClient, workspaceId: string) {
  if (!workspaceId) return
  void queryClient.cancelQueries({ queryKey: ['workspaces', workspaceId] })
  queryClient.removeQueries({ queryKey: ['workspaces', workspaceId] })
}

function createWorkspaceQueryClient(): QueryClient {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        refetchOnWindowFocus: false,
      },
    },
  })
  let previousWorkspaceId: string | null = null

  createEffect(() => {
    const selectedWorkspaceId = workspaceStore.getState().selectedWorkspaceId
    if (previousWorkspaceId && selectedWorkspaceId && previousWorkspaceId !== selectedWorkspaceId) {
      releaseWorkspaceCache(queryClient, previousWorkspaceId)
    }
    previousWorkspaceId = selectedWorkspaceId
  })

  onCleanup(() => queryClient.clear())

  return queryClient
}

export function AgentHqQueryProvider(props: ParentProps) {
  const queryClient = createWorkspaceQueryClient()

  return <QueryClientProvider client={queryClient}>{props.children}</QueryClientProvider>
}

function principalScopeKey(principalId: string | null | undefined): string {
  if (principalId === undefined) return JSON.stringify(['unknown'])
  if (principalId === null) return JSON.stringify(['anonymous'])
  return JSON.stringify(['principal', principalId])
}

/**
 * Gives one principal an isolated workspace query client. Bootstrap runs in
 * the outer provider, before the principal is known; this scope starts after
 * that boundary and remounts every query consumer on a principal transition.
 * Old mutations can finish against their old client, but that client is no
 * longer reachable by the new principal's observers.
 */
export function WorkspacePrincipalQueryProvider(
  props: ParentProps<{
    enabled?: MaybeAccessor<boolean>
    fallback?: JSX.Element
    identity: MaybeAccessor<string | null | undefined>
    /** Runs after an identity transition and before the new query client mounts. */
    onIdentityChange?: () => void
    /** Seeds safe, already-authorized data before child queries mount. */
    initialize?: (queryClient: QueryClient) => void
  }>
) {
  let previousKey = principalScopeKey(resolveAccessor(props.identity))
  const identityKey = createMemo(() => {
    const key = principalScopeKey(resolveAccessor(props.identity))
    if (key !== previousKey) {
      previousKey = key
      props.onIdentityChange?.()
    }
    return key
  })

  // The outer client owns the bootstrap that the host reads to pick the active
  // workspace. Lifecycle mutations (archive, delete, restore) run on the
  // principal-scoped client and write the new workspace set there, so mirror
  // its bootstrap upward or the host keeps showing the retired workspace.
  let outerClient: QueryClient | undefined
  try {
    outerClient = useQueryClient()
  } catch {
    outerClient = undefined
  }
  const mirrorBootstrapToOuter = (inner: QueryClient) => {
    const outer = outerClient
    if (!outer || outer === inner) return
    const unsubscribe = inner.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated') return
      const key = event.query.queryKey
      if (key.length !== 2 || key[0] !== WORKSPACE_BOOTSTRAP_KEY[0]) return
      if (key[1] !== WORKSPACE_BOOTSTRAP_KEY[1]) return
      if (event.action.type === 'invalidate') {
        // The inner entry has no observer, so its own refetch is a no-op; the
        // outer observer is the one that must reload.
        void outer.invalidateQueries({ queryKey: WORKSPACE_BOOTSTRAP_KEY })
        return
      }
      if (event.action.type !== 'success') return
      const data = event.query.state.data
      if (data !== undefined && outer.getQueryData(WORKSPACE_BOOTSTRAP_KEY) !== data)
        outer.setQueryData(WORKSPACE_BOOTSTRAP_KEY, data)
    })
    onCleanup(unsubscribe)
  }

  const enabled = () => (props.enabled === undefined ? true : resolveAccessor(props.enabled))

  return (
    <Show when={enabled()} fallback={props.fallback}>
      <Show when={identityKey()} keyed>
        {(_identityKey) => {
          const queryClient = createWorkspaceQueryClient()
          props.initialize?.(queryClient)
          mirrorBootstrapToOuter(queryClient)
          return <QueryClientProvider client={queryClient}>{props.children}</QueryClientProvider>
        }}
      </Show>
    </Show>
  )
}

/**
 * Keeps the cache current from the durable workspace event stream while a
 * workspace is open, and drops the subscription when it closes or changes. The
 * subscription owns reconnection, cursor persistence, and gap recovery; this
 * hook only decides when it should exist.
 */
export function useWorkspaceEventStream(
  options: Readonly<{
    /** Device-local workspaces have no hosted event log to subscribe to. */
    enabled?: MaybeAccessor<boolean>
    workspaceId: MaybeAccessor<string | undefined>
    url: MaybeAccessor<string | undefined>
    /** Restart the authenticated stream when its principal changes in place. */
    identity?: MaybeAccessor<string | null | undefined>
    headers?: () => Record<string, string>
  }>
) {
  const queryClient = useQueryClient()

  // Callers build the header callback inline; reading it through the options
  // object keeps the subscription identity tied to the workspace rather than to
  // a render.
  createEffect(() => {
    if (options.enabled !== undefined && !resolveAccessor(options.enabled)) return
    const workspaceId = resolveAccessor(options.workspaceId)
    const url = resolveAccessor(options.url)
    // A connected stream keeps the authorization headers used for its current
    // request. Reading this identity here makes a same-workspace sign-in or
    // sign-out stop that stream and reconnect with the current headers.
    const identity = options.identity === undefined ? undefined : resolveAccessor(options.identity)
    void identity
    if (!workspaceId || !url) return
    // The stream's own connect/drop diagnostics feed a status views read, so a transcript can
    // say it is reconnecting instead of silently going stale. Only a stream that was live can
    // drop: failed first attempts stay `connecting`, where the transcript's own read speaks.
    setWorkspaceEventStreamStatus(workspaceId, 'connecting')
    let stopping = false
    let wasLive = false
    const subscription = createWorkspaceEventSubscription({
      headers: () => options.headers?.() ?? {},
      queryClient,
      onAudienceChanged: () =>
        workspaceStore.getState().invalidateConversationAudience(workspaceId),
      onDiagnostic: ({ event }) => {
        if (stopping) return
        if (event === 'connected') {
          wasLive = true
          setWorkspaceEventStreamStatus(workspaceId, 'live')
        } else if (event === 'disconnected' && wasLive)
          setWorkspaceEventStreamStatus(workspaceId, 'reconnecting')
      },
      url,
      workspaceId,
    })
    onCleanup(() => {
      stopping = true
      subscription.stop()
      setWorkspaceEventStreamStatus(workspaceId, undefined)
    })
  })
}

export { workspaceEventStreamStatus, type WorkspaceEventStreamStatus } from './event-stream-status'
