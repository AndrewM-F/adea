/** The first wait after a refused or failed delivery, and the longest one. */
export const DELIVERY_BACKOFF_MIN_MS = 30_000
export const DELIVERY_BACKOFF_MAX_MS = 10 * 60_000

/**
 * Spaces out a delivery that keeps failing, per key. A machine that cannot publish a turn's
 * children (its child publication authority unavailable, a 503) used to be asked again on every
 * children read, so the read never settled. Now a failure waits 30 s, doubling to 10 minutes, and a
 * success clears it.
 */
export function createDeliveryBackoff(now: () => number) {
  const waits = new Map<string, { until: number; wait: number }>()
  return {
    /** Whether the key may be tried now. */
    ready(key: string): boolean {
      const held = waits.get(key)
      return held === undefined || now() >= held.until
    },
    failed(key: string) {
      const wait = Math.min(
        DELIVERY_BACKOFF_MAX_MS,
        (waits.get(key)?.wait ?? DELIVERY_BACKOFF_MIN_MS / 2) * 2
      )
      waits.set(key, { until: now() + wait, wait })
    },
    succeeded(key: string) {
      waits.delete(key)
    },
  }
}
