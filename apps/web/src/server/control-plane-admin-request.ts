/** Strict decoder for the cursor of a Control Plane list read; anything else is malformed. */
const CURSOR_PATTERN = /^cur_[A-Za-z0-9_-]{4,508}$/u

/** `?cursor=` only; any other query parameter is a malformed request. */
export function parseListQuery(request: Request): Readonly<{ cursor?: string }> | null {
  const url = new URL(request.url)
  const keys = [...url.searchParams.keys()]
  if (keys.some((key) => key !== 'cursor') || keys.length > 1) return null
  const cursor = url.searchParams.get('cursor')
  if (cursor === null) return {}
  return CURSOR_PATTERN.test(cursor) ? { cursor } : null
}
