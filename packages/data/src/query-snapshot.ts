import type { InvalidateQueryFilters, Query, QueryClient } from '@tanstack/solid-query'

/**
 * Query results that Solid's store keeps as they are, and that keep their identity across refetches.
 *
 * `@tanstack/solid-query` writes every result into a Solid store. The store setter unwraps the
 * value it is given, which walks every plain object and array in it (`Object.keys` and
 * `getOwnPropertyDescriptors` on each), and then wraps what it reads in proxies. A transcript page
 * of 100 messages cost about 0.85 ms per write unthrottled, on every refetch of every mounted page.
 * Solid only walks values whose prototype is `Object.prototype`, `null`, or an array, so an object
 * created from `QuerySnapshot` ends the walk where it sits: the page itself, or each channel of the
 * channel list (an array is always walked, but its snapshot entries are not).
 *
 * solid-query also turns query-core's structural sharing off for every query, so each refetch
 * handed every reader brand-new objects. `shareRecords` keeps the previous object for every record
 * whose data did not change, and the query functions return the previous result itself when
 * nothing changed, which the store then ignores.
 *
 * Snapshots are read-only data like any query result: their fields are plain, and the readers that
 * need reactivity track the query's `data`, which changes whenever a refetch changes anything.
 */
export class QuerySnapshot {
  /** Names snapshots in a debugger; Solid looks only at the prototype. */
  get [Symbol.toStringTag]() {
    return 'QuerySnapshot'
  }
}

/** A copy of `value` whose prototype ends Solid's store walk at this object. */
export function querySnapshot<T extends object>(value: T): T {
  return Object.assign(new QuerySnapshot(), value) as T
}

/** Deep equality of JSON-shaped data, ignoring prototypes. */
export function sameData(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null)
    return false
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false
    for (let index = 0; index < left.length; index++)
      if (!sameData(left[index], right[index])) return false
    return true
  }
  if (Array.isArray(right)) return false
  const leftKeys = Object.keys(left)
  if (leftKeys.length !== Object.keys(right).length) return false
  for (const key of leftKeys) {
    if (!Object.hasOwn(right, key)) return false
    if (!sameData((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]))
      return false
  }
  return true
}

/**
 * `next`, with each record replaced by the previous record of the same key (its `id` unless `key`
 * says otherwise) when their data is equal. Unchanged records keep their identity, so keyed lists
 * and memos downstream skip them.
 */
export function shareRecords<T extends object>(
  previous: readonly T[] | undefined,
  next: readonly T[],
  key: (record: T) => string = (record) => (record as Readonly<{ id: string }>).id
): T[] {
  if (!previous?.length) return [...next]
  const byKey = new Map<string, T>()
  for (const record of previous) byKey.set(key(record), record)
  return next.map((record) => {
    const prior = byKey.get(key(record))
    return prior && sameData(prior, record) ? prior : record
  })
}

/**
 * Raw refetched records as snapshot records: unchanged records keep the previous object, and only
 * new or changed records are copied into a snapshot. Copying every record before comparing would
 * allocate a snapshot per unchanged record on each refetch.
 */
export function shareSnapshotRecords<T extends object>(
  previous: readonly T[] | undefined,
  next: readonly T[],
  key: (record: T) => string = (record) => (record as Readonly<{ id: string }>).id
): T[] {
  if (!previous?.length) return next.map(querySnapshot)
  const byKey = new Map<string, T>()
  for (const record of previous) byKey.set(key(record), record)
  return next.map((record) => {
    const prior = byKey.get(key(record))
    return prior && sameData(prior, record) ? prior : querySnapshot(record)
  })
}

/**
 * A refetched list as snapshot records: unchanged records keep the previous object, and when
 * nothing changed the previous list itself comes back, which Solid's store then ignores.
 */
export function shareSnapshotList<T extends object>(
  previous: readonly T[] | undefined,
  listed: readonly T[],
  key?: (record: T) => string
): readonly T[] {
  const records = shareSnapshotRecords(previous, listed, key)
  return previous && sameRecords(previous, records) ? previous : records
}

/** Whether two arrays hold the same records in the same order. */
export function sameRecords(left: readonly unknown[], right: readonly unknown[]): boolean {
  return left.length === right.length && left.every((record, index) => record === right[index])
}

/** Queries whose running read is followed by one more, for a change that read may have missed. */
const followed = new WeakSet<Query>()

/**
 * `invalidateQueries` for data that has just changed. Query restarts a refetch that is already
 * running, but not a first load, and not a read no view is watching any more: their answer, which
 * may have left the server before the change, would land as current and hide the change until the
 * next one. Those reads finish (a first load restarted by every message might never end) and are
 * then invalidated again.
 */
export async function invalidateChanged(
  queryClient: QueryClient,
  filters: InvalidateQueryFilters
): Promise<void> {
  const running = queryClient
    .getQueryCache()
    .findAll({ ...filters, fetchStatus: 'fetching' })
    .filter((query) => query.state.data === undefined || !query.isActive())
  const watched: Promise<void>[] = []
  for (const query of running) {
    if (followed.has(query)) continue
    followed.add(query)
    // Joins the running read: a query that is already fetching starts nothing new.
    const again = query.fetch().then(
      () => {
        followed.delete(query)
        return queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true })
      },
      () => void followed.delete(query)
    )
    if (query.isActive()) watched.push(again)
  }
  await Promise.all([queryClient.invalidateQueries(filters), ...watched])
}
