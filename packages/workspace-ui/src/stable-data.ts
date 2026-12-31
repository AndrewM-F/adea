/**
 * Structural equality for plain API data, so a fresh equal query result can keep the value and
 * projection already rendered. Unlike JSON serialization, own properties whose value is
 * `undefined` stay distinct from absent properties, and no string is allocated.
 */
export function sameData(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object')
    return false
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    for (let index = 0; index < left.length; index += 1)
      if (!sameData(left[index], right[index])) return false
    return true
  }
  const leftRecord = left as Record<string, unknown>
  const rightRecord = right as Record<string, unknown>
  const leftKeys = Object.keys(leftRecord)
  if (leftKeys.length !== Object.keys(rightRecord).length) return false
  for (const key of leftKeys)
    if (!Object.hasOwn(rightRecord, key) || !sameData(leftRecord[key], rightRecord[key]))
      return false
  return true
}

/** Remembers one value so a structurally equal replacement returns the original object. */
export type StableDataCache<T> = { value: T | undefined; primed: boolean }

export function stableData<T>(cache: StableDataCache<T>, next: T | undefined): T | undefined {
  if (cache.primed && sameData(cache.value, next)) return cache.value
  cache.value = next
  cache.primed = true
  return next
}
