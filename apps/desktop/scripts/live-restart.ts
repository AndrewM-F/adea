// Restarts for the developer app's long-lived children (the Vite dev server and the shell).
//
// A child that dies on its own (a crash, an out-of-memory abort, a kill from outside) is started
// again after a pause that doubles from `baseMs` up to `maxMs`. A child that ran for `healthyMs`
// before it died starts again after `baseMs`: one crash an hour is not a crash loop. More than
// `maxCrashes` crashes inside `windowMs` is one, so the policy gives up and the caller stops.

export type RestartPolicyOptions = {
  now?: () => number
  baseMs?: number
  maxMs?: number
  healthyMs?: number
  maxCrashes?: number
  windowMs?: number
}

export type RestartPolicy = {
  /** The child started (again). */
  started: () => void
  /** The child died on its own: milliseconds to wait before starting it again, or undefined to give up. */
  crashed: () => number | undefined
  /** Crashes inside the window, for the log line. */
  recentCrashes: () => number
}

export function createRestartPolicy({
  now = Date.now,
  baseMs = 1_000,
  maxMs = 30_000,
  healthyMs = 5 * 60_000,
  maxCrashes = 5,
  windowMs = 10 * 60_000,
}: RestartPolicyOptions = {}): RestartPolicy {
  let crashes: number[] = []
  let delay = baseMs
  let startedAt = now()
  return {
    /** The child started (again). */
    started() {
      startedAt = now()
    },
    /** The child died on its own: milliseconds to wait before starting it again, or undefined to give up. */
    crashed() {
      const at = now()
      if (at - startedAt >= healthyMs) delay = baseMs
      crashes = crashes.filter((time) => at - time < windowMs)
      crashes.push(at)
      if (crashes.length > maxCrashes) return undefined
      const wait = delay
      delay = Math.min(delay * 2, maxMs)
      return wait
    },
    /** Crashes inside the window, for the log line. */
    recentCrashes() {
      const at = now()
      return crashes.filter((time) => at - time < windowMs).length
    },
  }
}

/** How a child ended, for the log: its exit code, or the signal that killed it. */
export function describeExit(
  code: number | null | undefined,
  signal: string | null | undefined
): string {
  if (code !== null && code !== undefined)
    return `exit ${code}${code === 134 ? ', aborted (often out of memory)' : ''}`
  return signal ? `killed by ${signal}` : 'exit unknown'
}
