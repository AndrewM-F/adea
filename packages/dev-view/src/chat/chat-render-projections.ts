/** Remembers a pure projection of an immutable object, apart for each side of the live flag. */
export function cachedByObjectLive<T extends object, R>(
  project: (value: T, live: boolean) => R
): (value: T, live: boolean) => R {
  const paused = new WeakMap<T, R>()
  const live = new WeakMap<T, R>()
  return (value, running) => {
    const cache = running ? live : paused
    if (cache.has(value)) return cache.get(value) as R
    const result = project(value, running)
    cache.set(value, result)
    return result
  }
}
