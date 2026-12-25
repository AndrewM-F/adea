// One page of a listing the shell already holds in memory. The cursor is the offset of the next item.
import type { DevRuntimePage } from '../../../../../packages/types/src/dev-runtime'
import { devError } from './dev-error'

export function page<T>(items: readonly T[], nextCursor?: string): DevRuntimePage<T> {
  return {
    items: [...items],
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    observedAt: new Date().toISOString(),
  }
}

export function paginate<T>(
  items: readonly T[],
  cursor: string | undefined,
  limit: number | undefined
) {
  const pageSize = limit ?? 100
  let start = 0
  if (cursor !== undefined) {
    const decoded = Number(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (!Number.isSafeInteger(decoded) || decoded < 0) {
      throw devError('not_found', 'unknown listing cursor')
    }
    start = decoded
  }
  const slice = items.slice(start, start + pageSize)
  const nextCursor =
    start + pageSize < items.length
      ? Buffer.from(String(start + pageSize)).toString('base64url')
      : undefined
  return { slice, nextCursor }
}
