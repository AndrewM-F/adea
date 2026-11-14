// Every request the desktop and the CLI make to Adea's cloud API goes through `cloudFetch`, so a
// hung connection fails within a bounded time instead of stalling the serialized reconcile queue
// (pairing, keyring, content keys, sync) behind it, and a credential never follows a redirect.

/** How long one cloud API request may take, headers and body together. */
export const CLOUD_FETCH_TIMEOUT_MS = 15_000
/**
 * How long one object-store transfer (a presigned sync object upload or download, up to 256 MiB)
 * may take. It carries no Adea credential.
 */
export const CLOUD_TRANSFER_TIMEOUT_MS = 10 * 60_000

/**
 * Wraps `fetchImpl` so each request has a deadline: `CLOUD_FETCH_TIMEOUT_MS` when it carries an
 * `authorization` header (which also refuses redirects, so the credential is never forwarded), and
 * `CLOUD_TRANSFER_TIMEOUT_MS` otherwise. A caller's own signal still applies. A request that runs
 * out of time rejects with a `TypeError`, the same error an unreachable server gives, so callers
 * treat it as offline.
 */
export function cloudFetch(fetchImpl: typeof fetch = fetch): typeof fetch {
  const wrapped = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const authorized =
      new Headers(init.headers).has('authorization') ||
      (input instanceof Request && input.headers.has('authorization'))
    const timeoutMs = authorized ? CLOUD_FETCH_TIMEOUT_MS : CLOUD_TRANSFER_TIMEOUT_MS
    const deadline = AbortSignal.timeout(timeoutMs)
    const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline
    try {
      return await fetchImpl(input, {
        ...init,
        ...(authorized ? { redirect: 'error' as const } : {}),
        signal,
      })
    } catch (error) {
      if (deadline.aborted && !init.signal?.aborted)
        throw new TypeError(`fetch timed out after ${timeoutMs} ms`, { cause: error })
      throw error
    }
  }
  return wrapped as typeof fetch
}
