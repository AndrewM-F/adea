// Key-order independent encoding and hashing of JSON values.
import { createHash } from 'node:crypto'

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue)
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, entry]) => entry !== undefined)
        .toSorted(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, stableValue(entry)])
    )
  return value
}

export function hashPayload(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(stableValue(value)))
    .digest('hex')
}

/**
 * Canonical key for a structurally-identical value. `JSON.stringify` alone is
 * key-ORDER dependent, so two equal mentions written `{ kind, userId }` and
 * `{ userId, kind }` would produce different strings: de-duplication would keep
 * both, and sorts would order them by spelling rather than by value.
 * `stableValue` sorts keys first, so equal values always produce one key.
 */
export function stableKey(value: unknown): string {
  return JSON.stringify(stableValue(value))
}

export function compareByStableKey(left: unknown, right: unknown): number {
  return stableKey(left).localeCompare(stableKey(right))
}
