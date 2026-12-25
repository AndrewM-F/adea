/** How long a read waits for its whole answer. */
export const READ_ANSWER_MS = 30_000
/** How long a write waits for its whole answer, before the time its body takes to send. */
export const WRITE_ANSWER_MS = 60_000
/** The slowest upload a write is given time for, in characters a millisecond (32 KB a second). */
const SLOWEST_UPLOAD = 32

/** How long one request may take. */
export function answerLimitMs(init: Pick<RequestInit, 'body' | 'method'>): number {
  if (/^(?:GET|HEAD)$/i.test(init.method ?? 'GET')) return READ_ANSWER_MS
  const size = typeof init.body === 'string' ? init.body.length : 0
  return WRITE_ANSWER_MS + size / SLOWEST_UPLOAD
}

/**
 * Runs one request, and gives up on it once `ms` pass without its whole answer. A connection can
 * die without closing (a laptop that slept, a network that changed, a stuck proxy), and a browser
 * then waits for minutes or for good: a save stays "Saving" and a poll that waits for its last read
 * never asks again. The failure is a `TypeError`, what `fetch` itself rejects with when no answer
 * comes, so callers treat both the same: a write may or may not have reached Adea.
 */
export async function answeredWithin<T>(
  ms: number,
  signal: AbortSignal | null | undefined,
  work: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const abort = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  // Raced as well as aborted: a caller's own signal goes to the transport as it is, and a
  // transport may not heed the abort.
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new TypeError('Adea did not answer in time.')
      reject(error)
      abort.abort(error)
    }, ms)
  })
  try {
    return await Promise.race([work(signal ?? abort.signal), late])
  } finally {
    clearTimeout(timer)
  }
}
