/**
 * The device-sync request budget (adea-ai/adea#1864): each signed-in account gets a fixed number of
 * `/sync/*` calls per minute in each workspace. The counter lives in the workspace's relay object,
 * which is one instance per workspace, so every Worker isolate draws from the same budget. It is
 * memory only: an evicted relay object starts a fresh window, which is fine for abuse protection.
 *
 * A put costs four calls (upload, store, commit, append) and the store call is not counted here, so
 * the budget allows a first sync of about 400 files a minute per account and device.
 */
export const SYNC_RATE_LIMIT = 1200
const SYNC_RATE_WINDOW_MS = 60_000
/** Accounts tracked at once per workspace; the oldest window is dropped past this. */
const MAX_TRACKED = 1024

export type SyncRateDecision = Readonly<{ allowed: boolean; retryAfterSeconds: number }>

export function createSyncRateLimiter(
  options: Readonly<{ limit?: number; windowMs?: number }> = {}
) {
  const limit = options.limit ?? SYNC_RATE_LIMIT
  const windowMs = options.windowMs ?? SYNC_RATE_WINDOW_MS
  const windows = new Map<string, { startedAt: number; count: number }>()
  return {
    take(principalId: string, nowMs: number): SyncRateDecision {
      let window = windows.get(principalId)
      if (!window || nowMs - window.startedAt >= windowMs) {
        windows.delete(principalId)
        window = { startedAt: nowMs, count: 0 }
        windows.set(principalId, window)
        if (windows.size > MAX_TRACKED) windows.delete(windows.keys().next().value!)
      }
      const retryAfterSeconds = Math.max(1, Math.ceil((window.startedAt + windowMs - nowMs) / 1000))
      if (window.count >= limit) return { allowed: false, retryAfterSeconds }
      window.count += 1
      return { allowed: true, retryAfterSeconds: 0 }
    },
  }
}
