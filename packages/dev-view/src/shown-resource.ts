/*
 * A resource whose reads keep what they show while it reloads.
 *
 * Solid 2 has no `createResource`: async values are memos that return a promise, and a read of a
 * pending one holds the frame (or shows the nearest `<Loading>` fallback on a first load). Panes
 * here re-read on a timer, after an action or when a revision moves; if each re-read went through
 * such a memo, every reload would hold the frame the user is typing in, and a pane that has
 * nothing yet would show the whole boundary's fallback. So the loads run outside the reactive
 * value: a plain memo starts each load (one per source change or `refetch`), and the value that
 * landed is a signal. Nothing is held while a load is out.
 *
 * Reads wait only while there is nothing to show for the source being loaded: the first load, and
 * a load for another source than the shown value came from (another session, another pull
 * request), unless the caller says any source may keep the shown value. Waiting means reading an
 * async memo of that load: a first load shows the nearest `<Loading>` fallback, a load for
 * another source holds the frame on what it showed (Solid 2's transition), so another source's
 * value is never shown beside the new one. A refetch, or a load for the source the shown value
 * came from, keeps the shown value and never waits. `.loading`, `.state`, `.error` and `.latest`
 * keep `createResource`'s meaning.
 */
import { createMemo, createSignal, untrack, type Accessor } from 'solid-js'

export type ResourceState = 'unresolved' | 'pending' | 'ready' | 'refreshing' | 'errored'

/** `createResource`'s source: a value, or an accessor; `false`, `null` and `undefined` mean "do not load". */
export type ResourceSource<S> = S | false | null | undefined | (() => S | false | null | undefined)

export type ResourceFetcherInfo<T> = Readonly<{ value: T | undefined; refetching: unknown }>

export type ResourceFetcher<S, T> = (source: S, info: ResourceFetcherInfo<T>) => T | PromiseLike<T>

export type ShownResource<T> = {
  (): T | undefined
  readonly state: ResourceState
  /** Whether a load is out (a first load, a reload or a refetch). */
  readonly loading: boolean
  /** Why the last load failed; cleared when a load lands. */
  readonly error: unknown
  /** The value that landed last, whatever source it came from; never waits. */
  readonly latest: T | undefined
}

export type ResourceActions<T> = {
  /** Shows `value` as if it had landed; the load in flight, if any, still lands after it. */
  mutate: (value: T | ((previous: T | undefined) => T)) => T
  /** Loads the current source again; resolves once that load (or a newer one) has settled. */
  refetch: (info?: unknown) => Promise<T | undefined>
}

export type ShownResourceOptions<S> = Readonly<{
  /**
   * What a source is a source of. A load whose source has the identity of the shown value's
   * source keeps that value shown; another identity waits as a first load does. Defaults to
   * the source itself, compared with `Object.is`; pass a function for sources rebuilt on every
   * change, such as `{ key, tick }`. `'any'`, when the readers already tell a stale value from a
   * current one (or any value is better than a fallback), makes every load keep the shown value.
   */
  identity?: ((source: S) => unknown) | 'any'
  /**
   * `false` for a panel that renders its own loading state from `.loading`: where a read would
   * wait (nothing shown yet for this source), it returns `undefined` instead, so the panel shows
   * its caption and the boundary around it, often a whole pane or view, is left alone.
   */
  suspend?: boolean
}>

const NOTHING = Symbol('nothing')

type Load<T> = Readonly<{
  id: number
  /** No source: nothing is loaded, and the shown value stays. */
  skip: boolean
  identity: unknown
  /** The load's value, or `undefined` when it fails; never rejects. */
  done: Promise<T | undefined>
}>

type Landed<T> = Readonly<{
  id: number
  identity: unknown
  value: T | undefined
  error: unknown
  failed: boolean
}>

export function createShownResource<T>(
  fetcher: ResourceFetcher<true, T>,
  options?: ShownResourceOptions<true>
): [ShownResource<T>, ResourceActions<T>]
export function createShownResource<T, S>(
  source: ResourceSource<S>,
  fetcher: ResourceFetcher<S, T>,
  options?: ShownResourceOptions<S>
): [ShownResource<T>, ResourceActions<T>]
export function createShownResource<T, S>(
  sourceOrFetcher: ResourceSource<S> | ResourceFetcher<true, T>,
  fetcherOrOptions?: ResourceFetcher<S, T> | ShownResourceOptions<true>,
  maybeOptions: ShownResourceOptions<S> = {}
): [ShownResource<T>, ResourceActions<T>] {
  const sourceless = typeof fetcherOrOptions !== 'function'
  const sourceInput = (sourceless ? true : sourceOrFetcher) as ResourceSource<S>
  const readSource: Accessor<S | false | null | undefined> =
    typeof sourceInput === 'function'
      ? (sourceInput as () => S | false | null | undefined)
      : () => sourceInput
  const fetcher = (sourceless ? sourceOrFetcher : fetcherOrOptions) as ResourceFetcher<S, T>
  const options = (sourceless ? (fetcherOrOptions ?? {}) : maybeOptions) as ShownResourceOptions<S>
  const identityOf =
    options.identity === 'any'
      ? undefined
      : typeof options.identity === 'function'
        ? options.identity
        : (value: S): unknown => value

  // What landed last. A plain mirror is kept for the fetcher's `info.value`, which Solid 1 read
  // untracked when a load started.
  const [landed, setLanded] = createSignal<Landed<T> | typeof NOTHING>(NOTHING)
  let lastValue: T | undefined
  let latestId = 0
  const waiters: Array<{ from: number; resolve: (value: T | undefined) => void }> = []
  const settle = (id: number, value: T | undefined) => {
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      if (id < waiters[index]!.from) continue
      waiters[index]!.resolve(value)
      waiters.splice(index, 1)
    }
  }

  // A refetch is a write, so the load it asks for starts from the memo below like any other.
  const [refetches, setRefetches] = createSignal<{ count: number; info: unknown }>({
    count: 0,
    info: false,
  })

  // One load per source change or refetch. The memo is synchronous: it never waits, so nothing
  // that reads it is held. The fetcher runs a microtask later, outside this compute, as Solid 1's
  // resource ran it untracked: a fetcher may read or write signals.
  const load = createMemo<Load<T>>(() => {
    const value = readSource()
    const { info } = refetches()
    const id = ++latestId
    if (value === undefined || value === null || value === false) {
      queueMicrotask(() => settle(id, lastValue))
      return { id, skip: true, identity: undefined, done: Promise.resolve(lastValue) }
    }
    const identity = identityOf?.(value)
    const done = Promise.resolve()
      .then(() => fetcher(value, { value: lastValue, refetching: info }))
      .then(
        (result) => {
          // Only the latest load can land: a superseded one is dropped, as Solid 1 dropped it.
          if (id === latestId) {
            lastValue = result
            setLanded({ id, identity, value: result, error: undefined, failed: false })
          }
          settle(id, result)
          return result as T | undefined
        },
        (error: unknown) => {
          if (id === latestId) setLanded({ id, identity, value: lastValue, error, failed: true })
          settle(id, undefined)
          return undefined
        }
      )
    return { id, skip: false, identity, done }
  })

  // The wait for a load nothing is shown for. Only read on that path (it is lazy), so a reload
  // of the shown source never holds anything.
  const waited = createMemo(() => load().done, { lazy: true })

  const current = () => {
    const shown = landed()
    return shown === NOTHING ? undefined : shown
  }
  const loading = () => {
    const latest = load()
    if (latest.skip) return false
    return current()?.id !== latest.id
  }
  const state = (): ResourceState => {
    const shown = current()
    if (shown?.failed && !loading()) return 'errored'
    if (loading()) return shown && !shown.failed ? 'refreshing' : 'pending'
    return shown ? 'ready' : 'unresolved'
  }
  const suspends = options.suspend !== false
  const read = (): T | undefined => {
    const latest = load()
    const shown = current()
    // A failed load shows nothing rather than throwing: no pane sits under an error boundary, so
    // a throw would blank the pane (or everything up to the app root). `.error` keeps the cause
    // for the pane to say why.
    if (shown?.failed && shown.id === latest.id) return undefined
    if (latest.skip) return shown?.value
    const nothingShown =
      shown === undefined ||
      (shown.id !== latest.id &&
        identityOf !== undefined &&
        !Object.is(shown.identity, latest.identity))
    if (!nothingShown) return shown.value
    if (!suspends) return undefined
    return waited()
  }
  Object.defineProperties(read, {
    state: { get: state },
    loading: { get: loading },
    error: { get: () => current()?.error },
    latest: { get: () => current()?.value },
  })

  const actions: ResourceActions<T> = {
    mutate: (next) => {
      const value =
        typeof next === 'function' ? (next as (previous: T | undefined) => T)(lastValue) : next
      lastValue = value
      setLanded((previous) => ({
        id: previous === NOTHING ? untrack(load).id : previous.id,
        identity: previous === NOTHING ? untrack(load).identity : previous.identity,
        value,
        error: undefined,
        failed: false,
      }))
      return value
    },
    refetch: (info = true) => {
      const from = latestId + 1
      setRefetches((previous) => ({ count: previous.count + 1, info }))
      return new Promise<T | undefined>((resolve) => waiters.push({ from, resolve }))
    },
  }
  return [read as ShownResource<T>, actions]
}

/** Options for a source shaped `{ key, ...refetch triggers }`: only a new `key` is another source. */
export const sameKey: ShownResourceOptions<{ readonly key: string }> = {
  identity: (source) => source.key,
}
