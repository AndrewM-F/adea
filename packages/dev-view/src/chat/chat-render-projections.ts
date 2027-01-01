/**
 * Identity-keyed projections for the chat rows' immutable view models.
 *
 * The transcript, queue and tray models replace a snapshot when something
 * changes and keep the previous objects for everything else. Remembering a
 * pure projection by the source object lets a reactive re-read or an unchanged
 * refresh reuse the derived value instead of scanning, parsing or formatting the
 * same data again; a new snapshot object misses the cache and computes once.
 */
export function cachedByObject<T extends object, R>(project: (value: T) => R): (value: T) => R {
  const cache = new WeakMap<T, R>()
  return (value) => {
    if (cache.has(value)) return cache.get(value) as R
    const result = project(value)
    cache.set(value, result)
    return result
  }
}

/** The same identity cache for a projection that also depends on the live flag. */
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
