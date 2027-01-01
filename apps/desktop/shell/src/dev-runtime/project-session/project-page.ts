// Paged listings use the last returned project ID as an exclusive boundary.
// A peer must pass only the records its caller can read.
export function projectPage<T>(
  records: readonly T[],
  id: (record: T) => string,
  cursor: string | undefined,
  limit = 200
): { items: T[]; nextCursor?: string } {
  const remaining = records
    .filter((record) => cursor === undefined || id(record) > cursor)
    .toSorted((a, b) => (id(a) < id(b) ? -1 : id(a) > id(b) ? 1 : 0))
  const items = remaining.slice(0, limit)
  return items.length < remaining.length
    ? { items, nextCursor: id(items[items.length - 1]!) }
    : { items }
}
