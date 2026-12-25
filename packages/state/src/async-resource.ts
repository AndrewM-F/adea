import { type Accessor, createEffect, createSignal, untrack } from 'solid-js'

/** Where a read stands: never asked, first load, settled, re-reading, or failed. */
type AsyncResourceState = 'unresolved' | 'pending' | 'ready' | 'refreshing' | 'errored'

/** The value read last, with the read's state beside it. Reading never suspends or throws. */
export type AsyncResource<T> = Accessor<T | undefined> & {
  readonly state: AsyncResourceState
  readonly loading: boolean
  readonly error: unknown
  /** The last value a read settled with, kept while a re-read runs. */
  readonly latest: T | undefined
}

export type AsyncResourceActions = {
  /** Reads again with the current source (nothing happens while the source is unset). */
  refetch(): void
}

type Snapshot<T> = Readonly<{ state: AsyncResourceState; value: T | undefined; error: unknown }>

type Options<T> = Readonly<{ initialValue?: T; eager?: boolean }>

/**
 * A promise read shown in place, for pages that show their own loading, empty and error states.
 *
 * Solid 2's async reads suspend into `<Loading>` and surface failures to `<Errored>`. The views
 * that use this (the remote shell, the hosted sim, the Dev launch page, Plugins › Skills) have no boundary to suspend into and
 * branch on the read's state in their own markup, so this keeps the explicit state Solid 1's
 * `createResource` gave them: `loading`, `error`, `latest` and `state` beside the value, with the
 * value kept while a re-read runs. A read whose source changed before it settled is dropped.
 *
 * With a source, the read follows it once the owner has settled, and an unset source (`false`,
 * `null` or `undefined`) reads nothing. Without one, the read starts at once.
 */
export function createAsyncResource<T>(
  fetcher: () => Promise<T>,
  options?: Options<T>
): [AsyncResource<T>, AsyncResourceActions]
export function createAsyncResource<S, T>(
  source: Accessor<S | false | null | undefined>,
  fetcher: (source: S) => Promise<T>,
  options?: Options<T>
): [AsyncResource<T>, AsyncResourceActions]
export function createAsyncResource<S, T>(
  ...args:
    | [fetcher: () => Promise<T>, options?: Options<T>]
    | [
        source: Accessor<S | false | null | undefined>,
        fetcher: (source: S) => Promise<T>,
        options?: Options<T>,
      ]
): [AsyncResource<T>, AsyncResourceActions] {
  const sourced = typeof args[1] === 'function'
  const source = sourced ? (args[0] as Accessor<S | false | null | undefined>) : undefined
  const fetcher = (sourced ? args[1] : args[0]) as (source?: S) => Promise<T>
  const options = (sourced ? args[2] : args[1]) as Options<T> | undefined
  const initial = options?.initialValue

  // Written from the read's own lifecycle (the start of a read can run in the setup of the
  // component that owns it), so the state is the resource's own, not that scope's.
  const [snapshot, setSnapshot] = createSignal<Snapshot<T>>(
    { state: initial === undefined ? 'unresolved' : 'ready', value: initial, error: undefined },
    { ownedWrite: true }
  )
  let current: { source: S } | undefined
  let generation = 0

  const read = (from: S | undefined) => {
    const run = ++generation
    setSnapshot((previous) => ({
      state: previous.value === undefined ? 'pending' : 'refreshing',
      value: previous.value,
      error: undefined,
    }))
    let pending: Promise<T>
    try {
      // The source is the read's only dependency; what the fetcher reads is a one-off.
      pending = untrack(() => fetcher(from))
    } catch (error) {
      pending = Promise.reject(error)
    }
    pending.then(
      (value) => {
        if (run === generation) setSnapshot({ state: 'ready', value, error: undefined })
      },
      (error: unknown) => {
        if (run === generation)
          setSnapshot((previous) => ({ state: 'errored', value: previous.value, error }))
      }
    )
  }

  if (source) {
    let startedEagerly = false
    if (options?.eager) {
      const initialSource = untrack(source)
      if (initialSource !== false && initialSource !== null && initialSource !== undefined) {
        current = { source: initialSource }
        read(initialSource)
        startedEagerly = true
      }
    }
    createEffect(source, (next) => {
      if (next === false || next === null || next === undefined) {
        current = undefined
        generation++
        return
      }
      if (startedEagerly && current?.source === next) {
        startedEagerly = false
        return
      }
      current = { source: next }
      read(next)
    })
  } else {
    current = { source: undefined as S }
    read(undefined)
  }

  const value = (() => snapshot().value) as AsyncResource<T>
  Object.defineProperties(value, {
    state: { get: () => snapshot().state },
    loading: {
      get: () => {
        const state = snapshot().state
        return state === 'pending' || state === 'refreshing'
      },
    },
    error: { get: () => snapshot().error },
    latest: { get: () => snapshot().value },
  })
  return [
    value,
    {
      refetch: () => {
        if (current) read(current.source)
      },
    },
  ]
}
