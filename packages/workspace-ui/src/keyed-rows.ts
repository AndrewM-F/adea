import { createMemo, createSignal, type Accessor } from 'solid-js'

/**
 * A stable list entry for `<For>`. The wrapper object never changes identity
 * once the key exists, so the control flow keeps the row's DOM; the row's
 * bindings update through `entry.item()` instead of remounting.
 */
export type KeyedRow<T, K = string> = Readonly<{ key: K; item: Accessor<T> }>

/**
 * Maps a reactive list to stable, key-indexed rows.
 *
 * Server-backed lists (query results, projections over them) produce fresh
 * object identities on every fetch. Feeding them straight into `<For>` remounts
 * every row on each refetch: open menus close, focus and hover state drop, and
 * the whole subtree's DOM is rebuilt. Keying on a stable id keeps each row's
 * DOM alive across refetches and pushes the update through that row's own
 * accessor, so only the bindings whose values actually changed touch the DOM.
 *
 * Removed keys drop their rows; reordered keys keep their rows and move the
 * DOM nodes. Keys must be unique within the list — a duplicate reuses the
 * first entry's row.
 *
 * `equals` decides whether a fresh item replaces the row's stored value; the
 * default treats every new object as a change. Pass a field-level comparator
 * (e.g. a version stamp) to skip redundant downstream updates entirely.
 */
export function keyedRows<T, K>(
  list: () => readonly T[],
  key: (item: T) => K,
  equals: false | ((previous: T, next: T) => boolean) = false
): Accessor<readonly KeyedRow<T, K>[]> {
  let entries = new Map<K, Entry<T, K>>()
  return createMemo<readonly KeyedRow<T, K>[]>(() => {
    const items = list()
    const next = new Map<K, Entry<T, K>>()
    const rows = items.map((item) => {
      const itemKey = key(item)
      let entry = next.get(itemKey) ?? entries.get(itemKey)
      if (!entry) entry = createEntry(itemKey, item, equals)
      else if (!next.has(itemKey)) entry.set(item)
      next.set(itemKey, entry)
      return entry.row
    })
    entries = next
    return rows
  })
}

type Entry<T, K> = { row: KeyedRow<T, K>; set(item: T): void }

/**
 * One row's entry, made outside the memo on purpose: closures created inside it
 * would keep the whole scope they were made in, including that update's map of
 * entries. Every row then held the map of the update that added it, that map
 * held older rows, and so on back to the first update: no removed row and none
 * of the items it last showed could be collected while the list lived.
 */
function createEntry<T, K>(
  itemKey: K,
  item: T,
  equals: false | ((previous: T, next: T) => boolean)
): Entry<T, K> {
  // The tuple wrapper keeps the item out of createSignal's
  // `Exclude<T, Function>` overload, which unconstrained generics cannot
  // satisfy.
  // `ownedWrite`: the row's value is pushed from the list's memo, the one place
  // that sees the fresh item.
  const [holder, setHolder] = createSignal<readonly [T]>([item], {
    ownedWrite: true,
    equals: false,
  })
  let current = item
  return {
    row: { key: itemKey, item: () => holder()[0] },
    set: (nextItem) => {
      // Check equality before allocating a holder tuple or touching the signal:
      // an unchanged refetch visits every row, and most are equal.
      if (equals !== false && equals(current, nextItem)) return
      current = nextItem
      setHolder([nextItem])
    },
  }
}
