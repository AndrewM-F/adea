/*
 * A resource whose reads keep what they show while it reloads.
 *
 * Reading a Solid resource while it loads suspends the nearest `<Suspense>`, refetches included:
 * the boundary swaps its children for the fallback until the load settles, which takes the pane's
 * DOM out and resets every scroller and focus inside it. Panes here re-read on a timer, after an
 * action or when a revision moves, and most of them sit under a boundary that holds a whole pane
 * (or the whole view), so every re-read flashed the pane and lost the reader's place.
 *
 * Reads here suspend only while there is nothing to show for the source being loaded: the first
 * load, and a load for another source than the shown value came from (another session, another
 * pull request), unless the caller says any source may keep the shown value. A refetch, or a load
 * for the source the shown value came from, reads `.latest`, which never suspends once a value
 * exists. `.loading`, `.state` and `.error` are the resource's own.
 */
import {
  createResource,
  type Resource,
  type ResourceActions,
  type ResourceFetcher,
  type ResourceSource,
} from 'solid-js'

export type ShownResourceOptions<S> = Readonly<{
  /**
   * What a source is a source of. A load whose source has the identity of the shown value's
   * source keeps that value shown; another identity suspends as a first load does. Defaults to
   * the source itself, compared with `Object.is`; pass a function for sources rebuilt on every
   * change, such as `{ key, tick }`. `'any'`, when the readers already tell a stale value from a
   * current one (or any value is better than a fallback), makes every load keep the shown value.
   */
  identity?: ((source: S) => unknown) | 'any'
  /**
   * `false` for a panel that renders its own loading state from `.loading`: where a read would
   * suspend (nothing shown yet for this source), it returns `undefined` instead, so the panel shows
   * its caption and the boundary around it, often a whole pane or view, is left alone.
   */
  suspend?: boolean
}>

const NOTHING_SHOWN = Symbol('nothing shown')

export function createShownResource<T>(
  fetcher: ResourceFetcher<true, T>,
  options?: ShownResourceOptions<true>
): [Resource<T | undefined>, ResourceActions<T | undefined>]
export function createShownResource<T, S>(
  source: ResourceSource<S>,
  fetcher: ResourceFetcher<S, T>,
  options?: ShownResourceOptions<S>
): [Resource<T | undefined>, ResourceActions<T | undefined>]
export function createShownResource<T, S>(
  sourceOrFetcher: ResourceSource<S> | ResourceFetcher<true, T>,
  fetcherOrOptions?: ResourceFetcher<S, T> | ShownResourceOptions<true>,
  maybeOptions: ShownResourceOptions<S> = {}
): [Resource<T | undefined>, ResourceActions<T | undefined>] {
  const sourceless = typeof fetcherOrOptions !== 'function'
  const source = (sourceless ? true : sourceOrFetcher) as ResourceSource<S>
  const fetcher = (sourceless ? sourceOrFetcher : fetcherOrOptions) as ResourceFetcher<S, T>
  const options = (sourceless ? (fetcherOrOptions ?? {}) : maybeOptions) as ShownResourceOptions<S>
  const identityOf =
    options.identity === 'any'
      ? undefined
      : typeof options.identity === 'function'
        ? options.identity
        : (value: S): unknown => value
  // The identity of the latest load's source, and of the source the shown value came from. Plain
  // variables: they change before the resource's own state does, and every read reads that state.
  let loads = 0
  let loading: unknown = NOTHING_SHOWN
  let shown: unknown = NOTHING_SHOWN
  const [resource, actions] = createResource<T, S>(source, (value, info) => {
    const load = ++loads
    const identity = identityOf?.(value)
    loading = identity
    // Only the latest load can land (Solid drops a superseded one), so only it names the source.
    const landed = (result: T) => {
      if (load === loads) shown = identity
      return result
    }
    const result = fetcher(value, info)
    return isThenable(result) ? result.then(landed) : landed(result)
  })
  const suspends = options.suspend !== false
  const read = (): T | undefined => {
    // `.state` first, always: it makes this reader re-run (and drop the suspending read it made
    // for an earlier load) before Solid's own read of the next load can suspend the boundary.
    const state = resource.state
    // A failed load shows nothing rather than rethrowing: no pane sits under an error boundary, so
    // a rethrow would blank the pane (or everything up to the app root). `.error` keeps the cause
    // for the pane to say why.
    if (state === 'errored') return undefined
    const nothingShown =
      state === 'unresolved' ||
      state === 'pending' ||
      (state === 'refreshing' && identityOf !== undefined && loading !== shown)
    if (!nothingShown) return resource.latest
    return suspends ? resource() : undefined
  }
  Object.defineProperties(read, {
    state: { get: () => resource.state },
    loading: { get: () => resource.loading },
    error: { get: () => resource.error },
    latest: { get: () => resource.latest },
  })
  return [read as Resource<T | undefined>, actions as ResourceActions<T | undefined>]
}

function isThenable<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return typeof (value as { then?: unknown } | undefined)?.then === 'function'
}

/** Options for a source shaped `{ key, ...refetch triggers }`: only a new `key` is another source. */
export const sameKey: ShownResourceOptions<{ readonly key: string }> = {
  identity: (source) => source.key,
}
