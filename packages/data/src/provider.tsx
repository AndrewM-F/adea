import type { AgentHqApiClient } from '@adea-ai/api-client'
import { workspaceStore } from '@adea-ai/state'
import { onAttentionChange, pageIdle } from '@adea-ai/state/visible-interval'
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/solid-query'
import {
  type Accessor,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  Show,
  untrack,
  type ParentProps,
} from 'solid-js'
import { type JSX } from '@solidjs/web'

import { type MaybeAccessor, resolveAccessor } from './accessor'
import {
  setWorkspaceEventStreamReconnect,
  setWorkspaceEventStreamStatus,
} from './event-stream-status'
import {
  type CursorStorage,
  createWorkspaceEventSubscription,
  refreshLocalConversation,
} from './events'
import { refetchModelReadinessOnReturn } from './model-connections'
import { accountQueryKeys } from './query-keys'

// Equal to `workspaceQueryKeys.bootstrap`; imported there it would pull the whole
// data module (and its query hooks) into this provider.
const WORKSPACE_BOOTSTRAP_KEY = ['workspaces', 'bootstrap'] as const

/**
 * Releases every cached query and in-flight request belonging to one workspace.
 * User-scoped entries (bootstrap, workspace list) live outside this key and
 * survive the release.
 */
export function releaseWorkspaceCache(queryClient: QueryClient, workspaceId: string) {
  if (!workspaceId) return
  void queryClient.cancelQueries({ queryKey: ['workspaces', workspaceId] })
  queryClient.removeQueries({ queryKey: ['workspaces', workspaceId] })
}

/** Workspaces whose cache survives a switch: the open one and the two before it. */
export const RETAINED_WORKSPACE_CACHES = 3

/**
 * Records a workspace selection and releases the caches that fall out of the
 * retained set. Returns the new most-recent-first list.
 */
export function retainRecentWorkspaceCache(
  queryClient: QueryClient,
  recentWorkspaceIds: readonly string[],
  selectedWorkspaceId: string
): string[] {
  const recent = [
    selectedWorkspaceId,
    ...recentWorkspaceIds.filter((id) => id !== selectedWorkspaceId),
  ]
  for (const evicted of recent.splice(RETAINED_WORKSPACE_CACHES))
    releaseWorkspaceCache(queryClient, evicted)
  return recent
}

/**
 * Defaults for every workspace query client.
 *
 * Nothing reads a settled mutation back from the mutation cache (each caller
 * gets its result from its own observer, and `onSuccess` writes what it needs
 * into the query cache), so a settled mutation is dropped as soon as its
 * observer moves on. The default (five minutes) kept every mark-read and send,
 * with the full response it carried, for five minutes of a busy conversation.
 * A pending or paused mutation is never collected, whatever its `gcTime`.
 *
 * A save runs whatever the browser says about the network. Query's default holds one made while the
 * browser reports "offline" until it reports "online": the save neither fails nor finishes, nobody
 * is told, and closing the window loses it. Sent at once, it fails where the person can see it.
 */
export const WORKSPACE_QUERY_CLIENT_DEFAULTS = {
  queries: {
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  },
  mutations: { gcTime: 0, networkMode: 'always' },
} as const satisfies NonNullable<ConstructorParameters<typeof QueryClient>[0]>['defaultOptions']

/**
 * Reads the account's lists when someone touches a page nobody had used for ten minutes: their
 * polls slow down meanwhile (`attendedRefetchInterval`). Returns the stop function.
 */
export function refetchAccountOnReturn(queryClient: Pick<QueryClient, 'refetchQueries'>) {
  let wasIdle = pageIdle()
  return onAttentionChange(() => {
    const returned = wasIdle && !pageIdle()
    wasIdle = pageIdle()
    if (returned)
      void queryClient.refetchQueries(
        { queryKey: accountQueryKeys.all, type: 'active' },
        { cancelRefetch: false }
      )
  })
}

/**
 * As above, for a host that answers without a network: the desktop app, whose every request goes to
 * the shell on this computer, and Octy, which keeps answers and unsent messages itself. Query's own
 * default holds every read while the browser says it is offline, so neither would ever be asked.
 * `always` also turns off the refetch on reconnect, which what failed meanwhile still needs.
 */
const OFFLINE_QUERY_CLIENT_DEFAULTS = {
  queries: {
    ...WORKSPACE_QUERY_CLIENT_DEFAULTS.queries,
    networkMode: 'always',
    refetchOnReconnect: true,
  },
  mutations: WORKSPACE_QUERY_CLIENT_DEFAULTS.mutations,
} as const satisfies NonNullable<ConstructorParameters<typeof QueryClient>[0]>['defaultOptions']

function createWorkspaceQueryClient(worksOffline: boolean): QueryClient {
  const queryClient = new QueryClient({
    defaultOptions: worksOffline ? OFFLINE_QUERY_CLIENT_DEFAULTS : WORKSPACE_QUERY_CLIENT_DEFAULTS,
  })
  // Most recently selected first. Returning to a recent workspace paints from
  // its cache while stale entries revalidate on mount and the event stream
  // resumes from its cursor; older workspaces are released so the cache stays
  // bounded. Principal isolation does not depend on this: every principal gets
  // its own client (`WorkspacePrincipalQueryProvider`).
  let recentWorkspaceIds: string[] = []

  createEffect(
    () => workspaceStore.getState().selectedWorkspaceId,
    (selectedWorkspaceId) => {
      if (!selectedWorkspaceId) return
      recentWorkspaceIds = retainRecentWorkspaceCache(
        queryClient,
        recentWorkspaceIds,
        selectedWorkspaceId
      )
    }
  )

  onCleanup(refetchAccountOnReturn(queryClient))
  onCleanup(refetchModelReadinessOnReturn(queryClient))
  onCleanup(() => queryClient.clear())

  return queryClient
}

export function AgentHqQueryProvider(props: ParentProps<{ worksOffline?: boolean }>) {
  const queryClient = createWorkspaceQueryClient(untrack(() => props.worksOffline === true))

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
    /** The host answers without a network, so requests are never held while offline. */
    worksOffline?: boolean
    /** Runs after an identity transition and before the new query client mounts. */
    onIdentityChange?: () => void
    /** Seeds safe, already-authorized data before child queries mount. */
    initialize?: (queryClient: QueryClient) => void
  }>
) {
  const identityKey = createMemo(() => principalScopeKey(resolveAccessor(props.identity)))
  // The scope the children mount under starts at the mount's identity, so they mount with the
  // provider, and then follows `identityKey` from an effect: the transition callback (which writes
  // state) runs before the new client and its observers mount, and outside any computation.
  const [scopeKey, setScopeKey] = createSignal<string | undefined>(untrack(identityKey))
  createEffect(identityKey, (key, previous) => {
    if (previous !== undefined && key !== previous) props.onIdentityChange?.()
    setScopeKey(key)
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
      <Show when={scopeKey()} keyed>
        {(_identityKey) => {
          const queryClient = createWorkspaceQueryClient(untrack(() => props.worksOffline === true))
          // Seeding is one-time per client: what `initialize` reads (the bootstrap, the
          // identity) is copied into this client as it is at mount. A later identity remounts
          // this branch with a new client, which seeds again.
          untrack(() => props.initialize?.(queryClient))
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
    /** The client's own fetch, which renews a rotated sign-in; the global one by default. */
    fetchImpl?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
  }>
) {
  const queryClient = useQueryClient()
  // Callers commonly derive these from an object (`activeWorkspace?.id`). The
  // memos compare the strings, so a new object for the same workspace (a
  // rename refetch) does not restart the stream.
  const enabled = createMemo(() =>
    options.enabled === undefined ? true : resolveAccessor(options.enabled)
  )
  // A disabled (device-local) stream reads no hosted target at all.
  const workspaceIdMemo = createMemo(() =>
    enabled() ? resolveAccessor(options.workspaceId) : undefined
  )
  const urlMemo = createMemo(() => (enabled() ? resolveAccessor(options.url) : undefined))
  const identityMemo = createMemo(() =>
    !enabled() || options.identity === undefined ? undefined : resolveAccessor(options.identity)
  )

  // Callers build the header callback inline; reading it through the options
  // object keeps the subscription identity tied to the workspace rather than to
  // a render.
  createEffect(
    () => {
      if (!enabled()) return undefined
      const workspaceId = workspaceIdMemo()
      const url = urlMemo()
      // A connected stream keeps the authorization headers used for its current
      // request. Reading this identity here makes a same-workspace sign-in or
      // sign-out stop that stream and reconnect with the current headers.
      const identity = identityMemo()
      if (!workspaceId || !url) return undefined
      return { workspaceId, url, identity }
    },
    (target) => {
      if (!target) return
      const { workspaceId, url, identity } = target
      // The stream's own connect/drop diagnostics feed a status views read, so a transcript can
      // say it is reconnecting instead of silently going stale. Only a stream that was live can
      // drop: failed first attempts stay `connecting`, where the transcript's own read speaks.
      setWorkspaceEventStreamStatus(workspaceId, 'connecting')
      let stopping = false
      let wasLive = false
      const subscription = createWorkspaceEventSubscription({
        headers: () => options.headers?.() ?? {},
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl as typeof fetch } : {}),
        queryClient,
        selfUserId: () => identity ?? undefined,
        // A restarted subscription (a workspace switch and back, a hidden
        // document, a remount) resumes from the cursor it last held instead of
        // starting cursorless at the head and losing what it missed.
        storage: cursorStorageFor(queryClient, identity),
        onAudienceChanged: () =>
          workspaceStore.getState().invalidateConversationAudience(workspaceId),
        onDiagnostic: ({ event, reason }) => {
          if (stopping) return
          // The credential an open stream was made with is retired by the next refresh. A client that
          // renews its sign-in asks once more: a refused request then stops for good.
          if (options.fetchImpl && event === 'stopped' && reason === 'session-revoked')
            return subscription.reconnect()
          if (event === 'connected') {
            wasLive = true
            setWorkspaceEventStreamStatus(workspaceId, 'live')
          } else if (event === 'stopped' && wasLive)
            setWorkspaceEventStreamStatus(workspaceId, 'stopped')
          // An end with a reason (stopped, or paused while nobody is there) is not a drop.
          else if (event === 'disconnected' && !reason && wasLive)
            setWorkspaceEventStreamStatus(workspaceId, 'reconnecting')
        },
        url,
        workspaceId,
      })
      setWorkspaceEventStreamReconnect(workspaceId, () => subscription.reconnect())
      return () => {
        stopping = true
        subscription.stop()
        setWorkspaceEventStreamReconnect(workspaceId, undefined)
        setWorkspaceEventStreamStatus(workspaceId, undefined)
      }
    }
  )
}

/**
 * Keeps the conversations this machine keeps current: they have no event stream, so the machine's
 * port says when an agent's message lands, also in one that is not open.
 */
export function useLocalConversationChanges(
  client: Partial<Pick<AgentHqApiClient, 'localAgentPort' | 'onLocalAgentChange'>>,
  workspaceId: Accessor<string | undefined>
) {
  const queryClient = useQueryClient()
  createEffect(createMemo(workspaceId), (id) => {
    if (!id) return
    const watch = () =>
      client
        .localAgentPort?.(id)
        ?.onConversationChanged?.(
          (channelId) => void refreshLocalConversation(queryClient, id, channelId)
        )
    let stop = watch()
    // The workspace moves to this machine, or away from it, in place.
    const stopRoute = client.onLocalAgentChange?.((changed) => {
      if (changed !== id) return
      stop?.()
      stop = watch()
    })
    return () => {
      stopRoute?.()
      stop?.()
    }
  })
}

/**
 * In-memory cursor storage, one per query client and identity: a cursor stays
 * with the cache it describes and never crosses a principal. A reload starts a
 * new client, and so a fresh subscription, with freshly fetched lists.
 */
const cursorStores = new WeakMap<QueryClient, Map<string, CursorStorage>>()

function cursorStorageFor(queryClient: QueryClient, identity: string | null | undefined) {
  let byIdentity = cursorStores.get(queryClient)
  if (!byIdentity) cursorStores.set(queryClient, (byIdentity = new Map()))
  const scope = principalScopeKey(identity)
  let storage = byIdentity.get(scope)
  if (!storage) {
    const values = new Map<string, string>()
    storage = {
      getItem: (key) => values.get(key) ?? null,
      removeItem: (key) => void values.delete(key),
      setItem: (key, value) => void values.set(key, value),
    }
    byIdentity.set(scope, storage)
  }
  return storage
}

export { workspaceEventStreamStatus, type WorkspaceEventStreamStatus } from './event-stream-status'
