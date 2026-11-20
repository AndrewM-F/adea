/*
 * A signal for imperative owners whose methods read what they just wrote.
 *
 * Solid 2 applies writes on the next flush: `set(x); read()` still returns the old value. Reactive
 * readers want exactly that (every computation in a frame sees one committed state), but the
 * owners here (the utility owner, the workspace entry's session bookkeeping) are state machines
 * whose methods write a value and go on to decide with it, often through a helper that reads it
 * again, and several methods can run in one frame. Before Solid 2 a write was visible at once.
 *
 * So this signal keeps a plain copy of its latest write. A read inside a tracking scope (JSX, a
 * memo, an effect's compute) reads the signal, so it subscribes and sees the committed frame. A
 * read outside one (an event handler, an effect's apply phase, an async continuation) returns the
 * latest write, as such code did before.
 */
import { createSignal, getObserver, type Accessor, type Setter } from 'solid-js'

export type CurrentSignal<T> = readonly [read: Accessor<T>, write: Setter<T>]

export type CurrentSignalOptions<T> = Readonly<{
  /** When two values count as the same (default `Object.is`); an equal write notifies nobody. */
  equals?: (previous: T, next: T) => boolean
  /** Allows writes from an owned scope, for state a component claims during its setup. */
  ownedWrite?: boolean
}>

export function createCurrentSignal<T>(): CurrentSignal<T | undefined>
export function createCurrentSignal<T>(
  initial: T,
  options?: CurrentSignalOptions<T>
): CurrentSignal<T>
export function createCurrentSignal<T>(
  initial?: T,
  options: CurrentSignalOptions<T | undefined> = {}
): CurrentSignal<T | undefined> {
  let current = initial
  const equals = options.equals ?? Object.is
  // The value is wrapped so a function value is stored, not run as a compute.
  const [tracked, setTracked] = createSignal<{ value: T | undefined }>(
    { value: initial },
    options.ownedWrite ? { ownedWrite: true } : undefined
  )
  const read = () => (getObserver() ? tracked().value : current)
  const write = ((next: unknown) => {
    const value =
      typeof next === 'function' ? (next as (previous: T | undefined) => T)(current) : (next as T)
    // Equal writes notify nobody, as a plain signal's `equals` does.
    if (equals(current, value)) return value
    current = value
    setTracked({ value })
    return value
  }) as Setter<T | undefined>
  return [read, write]
}
