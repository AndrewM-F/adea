import {
  type QueryClient,
  QueryObserver,
  type QueryObserverResult,
  useQueryClient,
  useQuery as useSolidQuery,
  type UseQueryOptions,
  type UseQueryResult,
} from '@tanstack/solid-query'
import {
  type Accessor,
  batch,
  createComputed,
  createMemo,
  createResource,
  createSignal,
  on,
  onCleanup,
  untrack,
} from 'solid-js'
import { createStore } from 'solid-js/store'
import { isServer } from 'solid-js/web'

/**
 * `useQuery` for the workspace: the same options and result as Solid Query's, except that
 * only a query with nothing to show yet can suspend.
 *
 * Solid Query backs `data` with a resource and refetches that resource on every observer
 * notification: a background refetch starting or settling, the data going stale. A component
 * that read `data` before the resource first settled (a query the cache already held reads
 * through `resource.latest`, which subscribes the reader to the resource's loading state) keeps
 * that subscription for as long as it lives, because the settled value is written into a store
 * the reader never re-reads. Every later notification then suspends the nearest `<Suspense>`
 * for a microtask: Solid swaps the whole subtree out for the fallback and puts it back,
 * resetting every scroll position in it and replaying its layout. In the workspace that
 * boundary holds a whole view, so the bootstrap query going stale 30 s after load threw the
 * Agent view's transcript to the top.
 *
 * Here the result is a plain store fed by the observer. Reading `data` suspends only while the
 * query is loading with no data (its first load, or a new key with nothing cached), and the
 * reader also tracks `data` itself, so once data arrives it re-runs and lets go of the load.
 * A refetch of data that is already shown never suspends.
 */
export const useQuery = ((
  options: UseQueryOptions,
  queryClient?: Accessor<QueryClient>
): UseQueryResult => {
  // Server rendering streams resources; keep Solid Query's own behaviour there.
  if (isServer) return useSolidQuery(options as never, queryClient)
  const client = queryClient?.() ?? useQueryClient()
  const defaulted = createMemo(() => {
    const defaultedOptions = client.defaultQueryOptions(options())
    // oxlint-disable-next-line no-underscore-dangle -- Query's own option, set as Solid Query sets it
    defaultedOptions._optimisticResults = 'optimistic'
    // As Solid Query does: every result is a new object, so its readers re-run on each fetch.
    defaultedOptions.structuralSharing = false
    return defaultedOptions
  })
  // Set up untracked: a hook called inside a tracking scope must not re-run that scope.
  const observer = new QueryObserver(client, untrack(defaulted))
  const initial = observer.getOptimisticResult(untrack(defaulted))
  // A copy, so the store never writes into the observer's own result objects.
  const [state, setState] = createStore<QueryObserverResult>({ ...initial })

  // The suspending part: a resource that is pending only while the query loads with no data.
  let settle: (() => void) | undefined
  let generation = 0
  const [loading, setLoading] = createSignal<number | false>(false)
  const [firstData] = createResource(
    loading,
    () =>
      new Promise<true>((resolve) => {
        settle = () => resolve(true)
      })
  )
  const apply = (result: QueryObserverResult) =>
    batch(() => {
      setState({ ...result })
      const pending = untrack(loading) !== false
      if (result.isLoading) {
        if (!pending) setLoading(++generation)
      } else if (pending) {
        setLoading(false)
        settle?.()
        settle = undefined
      }
    })
  apply(initial)

  // Subscribing can start a fetch, and the query function's synchronous part must not be
  // tracked by whatever scope called this hook.
  const unsubscribe = untrack(() => observer.subscribe((result) => apply(result)))
  createComputed(
    on(
      defaulted,
      (next) => {
        observer.setOptions(next)
        apply(observer.getOptimisticResult(next))
      },
      { defer: true }
    )
  )
  onCleanup(() => {
    unsubscribe()
    settle?.()
  })

  return new Proxy(state, {
    get(target, property) {
      if (property === 'data') {
        const data = target.data
        if (data === undefined && target.isLoading) firstData()
        return data
      }
      return Reflect.get(target, property)
    },
  }) as UseQueryResult
}) as typeof useSolidQuery
