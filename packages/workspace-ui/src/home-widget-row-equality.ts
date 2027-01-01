/**
 * Compares two widget row values the way the row list's refresh check does:
 * JSON-equivalent values are equal. Plain widget records and arrays are walked
 * directly, so an unchanged refresh does not allocate and discard two JSON
 * strings per row. Anything outside plain JSON data falls back to
 * `JSON.stringify`, which keeps its key-order, `toJSON`, and error semantics.
 */
const UNSUPPORTED = Symbol('unsupported-json-shape')
type JsonComparison = boolean | typeof UNSUPPORTED

const isOmitted = (value: unknown): boolean =>
  value === undefined || typeof value === 'function' || typeof value === 'symbol'

const isJsonNull = (value: unknown): boolean =>
  value === null || (typeof value === 'number' && !Number.isFinite(value))

const hasCallableToJson = (value: object): boolean =>
  typeof (value as { toJSON?: unknown }).toJSON === 'function'

const isPlainArray = (value: unknown[]): boolean =>
  Object.getPrototypeOf(value) === Array.prototype && !hasCallableToJson(value)

const isPlainRecord = (value: object): boolean => {
  const prototype = Object.getPrototypeOf(value)
  return (prototype === Object.prototype || prototype === null) && !hasCallableToJson(value)
}

function compareJson(left: unknown, right: unknown, depth: number): JsonComparison {
  if (typeof left === 'bigint' || typeof right === 'bigint') return UNSUPPORTED
  if (left === right && typeof left !== 'object') return true
  if (depth > 32) return UNSUPPORTED
  const leftNull = isJsonNull(left)
  const rightNull = isJsonNull(right)
  if (leftNull || rightNull) return leftNull && rightNull
  if (typeof left === 'number' && typeof right === 'number') return left === right
  if (typeof left === 'string' && typeof right === 'string') return left === right
  if (typeof left === 'boolean' && typeof right === 'boolean') return left === right
  const leftObject = typeof left === 'object' && left !== null
  const rightObject = typeof right === 'object' && right !== null
  if (!leftObject || !rightObject) {
    if (leftObject) {
      const supported = Array.isArray(left) ? isPlainArray(left) : isPlainRecord(left)
      if (!supported) return UNSUPPORTED
    }
    if (rightObject) {
      const supported = Array.isArray(right) ? isPlainArray(right) : isPlainRecord(right)
      if (!supported) return UNSUPPORTED
    }
    return false
  }
  const leftArray = Array.isArray(left)
  const rightArray = Array.isArray(right)
  if (leftArray) {
    if (!isPlainArray(left)) return UNSUPPORTED
  } else if (!isPlainRecord(left)) {
    return UNSUPPORTED
  }
  if (rightArray) {
    if (!isPlainArray(right)) return UNSUPPORTED
  } else if (!isPlainRecord(right)) {
    return UNSUPPORTED
  }
  if (leftArray !== rightArray) return false
  if (leftArray) {
    const leftItems = left as unknown[]
    const rightItems = right as unknown[]
    if (leftItems.length !== rightItems.length) return false
    for (let index = 0; index < leftItems.length; index += 1) {
      const leftValue = isOmitted(leftItems[index]) ? null : leftItems[index]
      const rightValue = isOmitted(rightItems[index]) ? null : rightItems[index]
      const compared = compareJson(leftValue, rightValue, depth + 1)
      if (compared !== true) return compared
    }
    return true
  }
  const leftRecord = left as Record<string, unknown>
  const rightRecord = right as Record<string, unknown>
  const leftKeys = Object.keys(leftRecord)
  const rightKeys = Object.keys(rightRecord)
  let leftIndex = 0
  let rightIndex = 0
  for (;;) {
    let leftKey: string | undefined
    let leftValue: unknown
    while (leftIndex < leftKeys.length) {
      const key = leftKeys[leftIndex++]!
      const value = leftRecord[key]
      if (isOmitted(value)) continue
      leftKey = key
      leftValue = value
      break
    }
    let rightKey: string | undefined
    let rightValue: unknown
    while (rightIndex < rightKeys.length) {
      const key = rightKeys[rightIndex++]!
      const value = rightRecord[key]
      if (isOmitted(value)) continue
      rightKey = key
      rightValue = value
      break
    }
    if (leftKey === undefined || rightKey === undefined) return leftKey === rightKey
    if (leftKey !== rightKey) return false
    const compared = compareJson(leftValue, rightValue, depth + 1)
    if (compared !== true) return compared
  }
}

/** Whether two row values serialize to the same JSON value. */
export function sameWidgetItem(left: unknown, right: unknown): boolean {
  const leftOmitted = isOmitted(left)
  const rightOmitted = isOmitted(right)
  if (leftOmitted || rightOmitted) return leftOmitted && rightOmitted
  const compared = compareJson(left, right, 0)
  return typeof compared === 'boolean' ? compared : JSON.stringify(left) === JSON.stringify(right)
}
