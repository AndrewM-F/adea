/** The first wait after an overloaded answer; it doubles with each further one. */
const FIRST_WAIT_MS = 1_000
/** The longest a read waits before it is sent anyway. */
export const BUSY_MAX_WAIT_MS = 10_000

/**
 * Holds this client's reads back while Adea's server is overloaded. The platform answers 503 with
 * no JSON body when it stops a request for want of CPU; every poller then asking again on its own
 * clock keeps the server over its limit. Reads after such an answer wait instead, a second at first
 * and doubling up to ten, each with its own jitter, until one is answered. Nothing is refused, and
 * writes are never held, nor is a read marked `priority: 'high'`, which something a person did
 * waits for. A 503 one of Adea's own routes explains in JSON is not an overload, unless it says when
 * to ask again (`Retry-After`): Adea answers that way when it cannot reach its own database.
 */
export function createBusyBackoff(
  options: Readonly<{ now?: () => number; random?: () => number }> = {}
) {
  const now = options.now ?? Date.now
  const random = options.random ?? Math.random
  let failures = 0
  let failedAt = 0
  let waitMs = 0
  return {
    /** How long a read sent now waits first. */
    delay(): number {
      if (failures === 0) return 0
      const left = failedAt + waitMs - now()
      return left <= 0 ? 0 : Math.round(left * (0.5 + random() / 2))
    },
    /** Takes in one answer to a request sent at `sentAt`. */
    answered(sentAt: number, response: Pick<Response, 'status' | 'headers'>): void {
      // Requests already on their way when the wait began say nothing about the server after it.
      if (failures > 0 && sentAt < failedAt) return
      const overloaded =
        response.status === 503 &&
        (!/json/i.test(response.headers.get('content-type') ?? '') ||
          response.headers.has('retry-after'))
      if (!overloaded) {
        failures = 0
        return
      }
      waitMs = Math.min(BUSY_MAX_WAIT_MS, FIRST_WAIT_MS * 2 ** failures)
      failures += 1
      failedAt = now()
    },
    now,
  }
}

/** Resolves after `ms`, or at once when `signal` aborts. */
export function waitUnlessAborted(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done)
  })
}
