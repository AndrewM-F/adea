/** A value that may be supplied as a Solid accessor so queries stay reactive. */
export type MaybeAccessor<T> = T | (() => T)

export function resolveAccessor<T>(value: MaybeAccessor<T>): T {
  return typeof value === 'function' ? (value as () => T)() : value
}
