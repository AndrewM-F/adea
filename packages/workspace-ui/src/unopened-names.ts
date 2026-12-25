/** How deep a read holds its records: pages of an infinite list, each with its rows. */
const DEPTH = 5

/**
 * Whether a read holds a record whose sealed name or text did not open when it was read
 * (`unopened`), such as a conversation listed before this session's content key arrived.
 */
export function holdsUnopened(data: unknown, depth = DEPTH): boolean {
  if (typeof data !== 'object' || data === null || depth === 0) return false
  if ((data as { unopened?: unknown }).unopened === true) return true
  return Object.values(data).some((value) => holdsUnopened(value, depth - 1))
}
