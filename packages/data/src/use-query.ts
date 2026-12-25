import {
  type DefaultError,
  MutationObserver,
  type MutateFunction,
  QueriesObserver,
  type MutateOptions,
  type MutationObserverOptions,
  type MutationObserverResult,
  type QueryClient,
  type QueryKey,
  QueryObserver,
  type QueryObserverOptions,
  type QueryObserverResult,
  useQueryClient,
} from '@tanstack/solid-query'
import {
  type Accessor,
  createEffect,
  createMemo,
  createSignal,
  createStore,
  onCleanup,
  runWithOwner,
  untrack,
} from 'solid-js'
import { isServer } from '@solidjs/web'

import { readsRetiredWorkspace } from './retired-workspaces'

/**
 * Runs an observer notification outside every owner. Query notifies synchronously from whatever
 * changed its cache, and that can be another component's setup (clearing a principal's queries as
 * it mounts) or a computation; the notification is the cache's event, not that scope's write, so
 * it writes as code outside the reactive system does.
 */
function fromCache<T>(notify: (value: T) => void): (value: T) => void {
  return (value) => runWithOwner(null, () => notify(value))
}

/** The options a workspace query takes: Query's observer options, read from an accessor. */
export type WorkspaceQueryOptions<
  TQueryFnData = unknown,
  TError = DefaultError,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
> = Accessor<QueryObserverOptions<TQueryFnData, TError, TData, TQueryFnData, TQueryKey>>

/** A workspace query's result: Query's observer result, as a reactive store. */
export type WorkspaceQueryResult<TData = unknown, TError = DefaultError> = QueryObserverResult<
  TData,
  TError
>

/**
 * `useQuery` for the workspace: Query's observer result as a reactive store, where only a query
 * with nothing to show yet can suspend.
 *
 * Solid Query 6 makes `data` an async read: it suspends while the first fetch runs, and also
 * while the query is disabled or restoring, so `data` is never `undefined`. The workspace reads
 * `query.data ?? fallback` throughout, from disabled queries (no workspace yet) as much as from
 * live ones, and shows its own loading states from `isLoading`/`isPending`. So this hook keeps the
 * result Query's observer reports, unchanged: reading `data` suspends the nearest `<Loading>`
 * only while the query loads with no data (its first load, or a new key with nothing cached);
 * once data arrives the reader re-runs and lets go. A refetch of data that is already shown
 * never suspends, and a disabled query reads `undefined`.
 */
export function useQuery<
  TQueryFnData = unknown,
  TError = DefaultError,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
>(
  options: WorkspaceQueryOptions<TQueryFnData, TError, TData, TQueryKey>,
  queryClient?: Accessor<QueryClient>
): WorkspaceQueryResult<TData, TError> {
  const client = queryClient?.() ?? useQueryClient()
  const defaulted = createMemo(() => {
    const defaultedOptions = client.defaultQueryOptions(options())
    // An archived workspace's reads answer 404; a view still showing it reads nothing more.
    if (readsRetiredWorkspace(client, defaultedOptions.queryKey)) defaultedOptions.enabled = false
    // oxlint-disable-next-line no-underscore-dangle -- Query's own option, set as Solid Query sets it
    defaultedOptions._optimisticResults = 'optimistic'
    // Every result is a new object, so the readers of `data` re-run on each fetch. A query's own
    // function stays: it folds each read into what is held (addressed turns), and Query runs it only
    // when the options an observer sets still carry it.
    if (typeof defaultedOptions.structuralSharing !== 'function')
      defaultedOptions.structuralSharing = false
    return defaultedOptions
  })
  // The observer is built once, from the options at setup; the effect below follows changes.
  const initialOptions = untrack(defaulted)
  const observer = new QueryObserver<TQueryFnData, TError, TData, TQueryFnData, TQueryKey>(
    client,
    initialOptions
  )
  const initial = observer.getOptimisticResult(initialOptions)
  // A copy, so the store never writes into the observer's own result objects.
  const [state, setState] = createStore<QueryObserverResult<TData, TError>>({ ...initial })

  // The suspending part: a memo that holds a pending promise only while the query loads with no
  // data. Reading it from `data` parks the reader in its `<Loading>` until the load settles.
  // A server render never subscribes (nothing would settle the gate there), so it renders the
  // loading state and the browser fetches.
  let settle: (() => void) | undefined
  const gate = (): Promise<true> =>
    new Promise<true>((resolve) => {
      settle = () => resolve(true)
    })
  // Written from the observer's notifications and from the options effect; `ownedWrite`
  // because Query can notify synchronously inside the effect that sets new options.
  let loading = !isServer && initial.isLoading
  const [load, setLoad] = createSignal<Promise<true> | true>(loading ? gate() : true, {
    ownedWrite: true,
  })
  // Lazy: computed on the first read of `data`, inside the reader's own boundary. Built at once,
  // a pending gate would have nothing to suspend into.
  const firstData = createMemo(() => load(), { lazy: true })

  const apply = (result: QueryObserverResult<TData, TError>) => {
    setState((draft) => {
      Object.assign(draft, result)
    })
    if (result.isLoading) {
      if (loading) return
      loading = true
      setLoad(() => gate())
    } else if (loading) {
      loading = false
      settle?.()
      settle = undefined
      setLoad(true)
    }
  }

  // Subscribing can start a fetch, and the query function's synchronous part must not be
  // tracked by whatever scope called this hook.
  const unsubscribe = isServer
    ? () => undefined
    : untrack(() => observer.subscribe(fromCache((result) => apply(result))))
  createEffect(
    defaulted,
    (next) => {
      observer.setOptions(next)
      apply(observer.getOptimisticResult(next))
    },
    { defer: true }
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
  })
}

/** The options a workspace query list takes: one set of Query's observer options per query. */
export type WorkspaceQueriesOptions<TData = unknown, TError = DefaultError> = Accessor<{
  queries: readonly QueryObserverOptions<any, TError, TData, any, any>[]
}>

/**
 * `useQueries` for the workspace: one observer result per query, in order, as a reactive store
 * array that never suspends and never throws.
 *
 * Solid Query 6's `useQueries` gives each result `useQuery`'s async `data` and sends a failed
 * query to the nearest `<Errored>`. The workspace pages through lists by hand: it reads `data`
 * only from a query that has succeeded and shows a failed page's `error` in place, beside the
 * pages that loaded. So this keeps Query's `QueriesObserver` results as they are. The array keeps
 * its identity; its length and entries follow the queries.
 */
export function useQueries<TData = unknown, TError = DefaultError>(
  options: WorkspaceQueriesOptions<TData, TError>,
  queryClient?: Accessor<QueryClient>
): readonly QueryObserverResult<TData, TError>[] {
  const client = queryClient?.() ?? useQueryClient()
  const defaulted = createMemo(() =>
    options().queries.map((query) => {
      const defaultedOptions = client.defaultQueryOptions(query as unknown as QueryObserverOptions)
      if (readsRetiredWorkspace(client, defaultedOptions.queryKey)) defaultedOptions.enabled = false
      // oxlint-disable-next-line no-underscore-dangle -- Query's own option, set as Solid Query sets it
      defaultedOptions._optimisticResults = 'optimistic'
      return defaultedOptions
    })
  )
  const initialQueries = untrack(defaulted)
  const observer = new QueriesObserver(client, initialQueries)
  const [initial] = observer.getOptimisticResult(initialQueries, undefined)
  const [state, setState] = createStore<{ results: QueryObserverResult<TData, TError>[] }>({
    results: initial.map((result) => ({ ...result }) as QueryObserverResult<TData, TError>),
  })
  const apply = (results: QueryObserverResult[]) => {
    setState((draft) => {
      draft.results.length = results.length
      results.forEach((result, index) => {
        // Copies, so the store never writes into the observer's own result objects.
        draft.results[index] = { ...result } as QueryObserverResult<TData, TError>
      })
    })
  }
  const unsubscribe = isServer
    ? () => undefined
    : untrack(() => observer.subscribe(fromCache((results) => apply(results))))
  createEffect(
    defaulted,
    (next) => {
      observer.setQueries(next)
      apply(observer.getOptimisticResult(next, undefined)[0])
    },
    { defer: true }
  )
  onCleanup(unsubscribe)
  return state.results
}

/** A workspace mutation's result: Query's observer result with `mutateAsync` beside `mutate`. */
export type WorkspaceMutationResult<
  TData = unknown,
  TError = DefaultError,
  TVariables = void,
  TOnMutateResult = unknown,
> = Omit<MutationObserverResult<TData, TError, TVariables, TOnMutateResult>, 'mutate'> & {
  /** Starts the mutation; a failure lands in `error` and the per-call `onError`. */
  mutate: (...args: Parameters<MutateFunction<TData, TError, TVariables, TOnMutateResult>>) => void
  /** Starts the mutation and returns its promise, which rejects on failure. */
  mutateAsync: MutateFunction<TData, TError, TVariables, TOnMutateResult>
}

/**
 * `useMutation` for the workspace, with Query's observer API: `mutate(variables, { onSuccess,
 * onError, onSettled })`, `mutateAsync`, and the observer's state as a reactive store.
 *
 * Solid Query 6 runs each `mutate` as a Solid action and drops the per-call callbacks and
 * `mutateAsync`. The workspace awaits `mutateAsync` and passes per-call callbacks across many
 * views, and its mutations settle when their own request does, not when the queries they
 * invalidate have refetched. This hook keeps that contract on Query's `MutationObserver`.
 */
export function useMutation<
  TData = unknown,
  TError = DefaultError,
  TVariables = void,
  TOnMutateResult = unknown,
>(
  options: Accessor<MutationObserverOptions<TData, TError, TVariables, TOnMutateResult>>,
  queryClient?: Accessor<QueryClient>
): WorkspaceMutationResult<TData, TError, TVariables, TOnMutateResult> {
  const client = queryClient?.() ?? useQueryClient()
  const observer = new MutationObserver<TData, TError, TVariables, TOnMutateResult>(
    client,
    untrack(options)
  )
  const { mutate: _mutate, reset: _reset, ...initial } = observer.getCurrentResult()
  const [state, setState] =
    createStore<
      Omit<MutationObserverResult<TData, TError, TVariables, TOnMutateResult>, 'mutate' | 'reset'>
    >(initial)
  const unsubscribe = observer.subscribe(
    fromCache((result) => {
      const { mutate: _ignoredMutate, reset: _ignoredReset, ...next } = result
      setState((draft) => {
        Object.assign(draft, next)
      })
    })
  )
  // A mutation keeps the options it started under. Query hands an observer's new options to its
  // running mutation, so a workspace or conversation switch while a write was in flight settled
  // the write into the one switched to. New options wait for the next `mutate` instead.
  let waiting: MutationObserverOptions<TData, TError, TVariables, TOnMutateResult> | undefined
  createEffect(
    options,
    (next) => {
      if (observer.getCurrentResult().isPending) waiting = next
      else {
        waiting = undefined
        observer.setOptions(next)
      }
    },
    { defer: true }
  )
  onCleanup(unsubscribe)

  const mutateAsync = ((
    variables: TVariables,
    mutateOptions?: MutateOptions<TData, TError, TVariables, TOnMutateResult>
  ) => {
    if (waiting) {
      const next = waiting
      waiting = undefined
      // Lets go of a write still running, as `mutate` would, before the options change.
      observer.reset()
      observer.setOptions(next)
    }
    return observer.mutate(variables, mutateOptions)
  }) as MutateFunction<TData, TError, TVariables, TOnMutateResult>
  const result = {
    mutate: (...args: Parameters<typeof mutateAsync>) => {
      // The failure is in `error` (and the caller's `onError`); never an unhandled rejection.
      mutateAsync(...args).catch(() => undefined)
    },
    mutateAsync,
    reset: () => observer.reset(),
  }
  return new Proxy(state, {
    get(target, property) {
      if (property in result) return result[property as keyof typeof result]
      return Reflect.get(target, property)
    },
    has(target, property) {
      return property in result || Reflect.has(target, property)
    },
  }) as WorkspaceMutationResult<TData, TError, TVariables, TOnMutateResult>
}
