import 'server-only'

import { createSyncRateLimiter } from './device-sync-rate-limit'
import { relayAccessCacheKey } from './relay-access-cache'

/**
 * A budget for the way older desktop apps look for waiting approvals. In 0.146, Home asked for the
 * latest turn of each of its 20 most recent conversations every minute, whether or not anybody was
 * there: about 1,200 reads an hour, enough for one window left open to use most of the hosted
 * database's daily quota (Hyperdrive on Workers Free). An installed app cannot be changed from
 * here, so its sweep is slowed before the database is asked anything.
 *
 * Home now asks once for the whole workspace, so no current desktop window sends these reads often.
 */
const OLD_HOME_SWEEP_WINDOW_MS = 10 * 60_000
/** One full sweep of 20 conversations, and a few single reads beside it. */
export const OLD_HOME_SWEEP_READS = 24

const sweeps = createSyncRateLimiter({
  limit: OLD_HOME_SWEEP_READS,
  windowMs: OLD_HOME_SWEEP_WINDOW_MS,
})

/**
 * Draws one read from its desktop session's budget; the seconds to wait when that is spent. Null
 * lets the read go on, as does every request that is not a desktop's read of one latest turn. The
 * budget is keyed by a digest of the credential, so nobody else can spend it.
 */
export async function oldHomeSweepWait(
  request: Request,
  workspaceId: string,
  nowMs = Date.now()
): Promise<number | null> {
  if (new URL(request.url).searchParams.get('limit') !== '1') return null
  const key = await relayAccessCacheKey(request, workspaceId)
  if (key === null) return null
  const { allowed, retryAfterSeconds } = sweeps.take(key, nowMs)
  return allowed ? null : retryAfterSeconds
}
