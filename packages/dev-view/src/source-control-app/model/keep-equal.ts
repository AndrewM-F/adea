/*
 * Structural sharing for re-read data. Every sync deserialises fresh objects,
 * and keyed lists compare rows by identity, so without this a 60 s sync that
 * changed nothing rebuilt every sidebar row and every pull request row. The
 * previous value's parts are kept wherever the new value holds the same data:
 * an unchanged row keeps its object, a changed one is replaced, and a parent
 * holding any replaced part is new.
 */

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** An array element's identity, when it has one: a `key` or an `id` string. */
const identityOf = (value: unknown): string | undefined => {
  if (!isPlainObject(value)) return undefined
  if (typeof value.key === 'string') return `key:${value.key}`
  if (typeof value.id === 'string') return `id:${value.id}`
  return undefined
}

/**
 * `next`, with every part that equals the matching part of `previous`
 * replaced by that previous part. Returns `previous` itself when nothing
 * differs. Array elements are matched by `key` or `id` when they carry one,
 * else by position; anything that is not a plain object, array or Map is
 * equal only to itself.
 */
export function keepEqual<T>(previous: T | undefined, next: T): T {
  return keep(previous, next) as T
}

function keep(previous: unknown, next: unknown): unknown {
  if (Object.is(previous, next) || previous === undefined) return next
  if (Array.isArray(next)) {
    if (!Array.isArray(previous)) return next
    const byIdentity = new Map<string, unknown>()
    for (const item of previous) {
      const identity = identityOf(item)
      if (identity !== undefined) byIdentity.set(identity, item)
    }
    let same = previous.length === next.length
    const kept = next.map((item, index) => {
      const identity = identityOf(item)
      const match = identity !== undefined ? byIdentity.get(identity) : previous[index]
      const value = keep(match, item)
      if (value !== previous[index]) same = false
      return value
    })
    return same ? previous : kept
  }
  if (next instanceof Map) {
    if (!(previous instanceof Map)) return next
    let same = previous.size === next.size
    const kept = new Map<unknown, unknown>()
    for (const [key, value] of next) {
      const before = previous.get(key)
      const merged = keep(before, value)
      if (merged !== before || !previous.has(key)) same = false
      kept.set(key, merged)
    }
    return same ? previous : kept
  }
  if (isPlainObject(next)) {
    if (!isPlainObject(previous)) return next
    const keys = Object.keys(next)
    let same = keys.length === Object.keys(previous).length
    const kept: Record<string, unknown> = {}
    for (const key of keys) {
      const before = previous[key]
      const value = keep(before, next[key])
      if (value !== before || !Object.hasOwn(previous, key)) same = false
      kept[key] = value
    }
    return same ? previous : kept
  }
  return next
}
