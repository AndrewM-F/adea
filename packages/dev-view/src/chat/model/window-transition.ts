/**
 * How a retained window changed between two passes. A streamed event appends to the
 * right; a full retention window also evicts the oldest event. Caches keyed by the
 * previous window use this to update only the delta instead of rebuilding the whole
 * window, and fall back to a full rebuild for any other shape (history pages, resets).
 */
export type WindowChange<T> =
  | Readonly<{ kind: 'none' }>
  | Readonly<{ kind: 'append'; added: readonly T[] }>
  | Readonly<{ kind: 'prepend'; added: readonly T[] }>
  | Readonly<{ kind: 'slide'; added: readonly T[]; evicted: readonly T[] }>
  | Readonly<{ kind: 'reset' }>

export function windowChange<T>(
  previous: readonly T[] | undefined,
  next: readonly T[]
): WindowChange<T> {
  if (previous === undefined) return { kind: 'reset' }
  if (previous === next) return { kind: 'none' }
  const previousLength = previous.length
  const nextLength = next.length
  if (nextLength > previousLength) {
    const added = nextLength - previousLength
    let samePrefix = true
    for (let index = 0; index < previousLength; index += 1)
      if (next[index] !== previous[index]) {
        samePrefix = false
        break
      }
    if (samePrefix) return { kind: 'append', added: next.slice(previousLength) }
    let sameSuffix = true
    for (let index = 0; index < previousLength; index += 1)
      if (next[index + added] !== previous[index]) {
        sameSuffix = false
        break
      }
    if (sameSuffix) return { kind: 'prepend', added: next.slice(0, added) }
    return { kind: 'reset' }
  }
  if (nextLength === previousLength) {
    if (nextLength === 0) return { kind: 'none' }
    let same = true
    for (let index = 0; index < nextLength; index += 1)
      if (next[index] !== previous[index]) {
        same = false
        break
      }
    if (same) return { kind: 'none' }
    let shifted = true
    for (let index = 0; index < nextLength - 1; index += 1)
      if (next[index] !== previous[index + 1]) {
        shifted = false
        break
      }
    if (shifted) return { kind: 'slide', added: [next[nextLength - 1]!], evicted: [previous[0]!] }
  }
  return { kind: 'reset' }
}
