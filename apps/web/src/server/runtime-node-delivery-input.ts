import { parseRuntimeNodePullRequest } from '@adea-ai/types/runtime-node-delivery'

/** A pull carries no content. Bound actual streamed bytes, not just Content-Length. */
/** Reads a JSON body of at most `limit` bytes, bounding streamed bytes, not Content-Length. */
export async function readBoundedJsonBody(
  request: Request,
  limit: number
): Promise<unknown | null> {
  const length = Number(request.headers.get('content-length') ?? '0')
  if (
    !request.body ||
    request.signal.aborted ||
    !Number.isFinite(length) ||
    length < 0 ||
    length > limit
  )
    return null
  const reader = request.body.getReader()
  const bytes = new Uint8Array(limit)
  let count = 0
  const onAbort = () => {
    void reader.cancel().catch(() => undefined)
  }
  request.signal.addEventListener('abort', onAbort, { once: true })
  try {
    while (true) {
      const chunk = await reader.read()
      if (request.signal.aborted) return null
      if (chunk.done) break
      if (count + chunk.value.byteLength > limit) {
        void reader.cancel().catch(() => undefined)
        return null
      }
      bytes.set(chunk.value, count)
      count += chunk.value.byteLength
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count)))
  } catch {
    return null
  } finally {
    request.signal.removeEventListener('abort', onAbort)
    reader.releaseLock()
  }
}

/** A pull carries no content. Bound actual streamed bytes, not just Content-Length. */
export async function readRuntimeNodePullInput(request: Request) {
  const value = await readBoundedJsonBody(request, 1024)
  return value === null ? null : parseRuntimeNodePullRequest(value)
}
