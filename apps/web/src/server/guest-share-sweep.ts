import 'server-only'

import { GUEST_SHARE_SWEEP_BATCH, sweepGuestShares } from '@adea-ai/db'
import { Effect } from 'effect'

import { provideRequestDatabase } from './database'
import { runEffectRequestStep } from './effect/boundary'
import { requestDatabaseOpener } from './effect/database'

/**
 * The scheduled sweep of guest links (adea#409, threat model follow-up F1). Expiry already stops a
 * link from opening; this drops what an ended link leaves at rest on an idle relay: the ciphertext
 * of expired shares, the suggestions of ended shares and the ones the owner decided, and the rows
 * of shares that ended more than 30 days ago, and audit events older than 90 days. Guests are never principals (no account, session or
 * membership), so there is nothing else to clean up.
 *
 * The schedule is `GUEST_SHARE_SWEEP_SCHEDULE` in `cloudflare.config.ts`, mirrored in
 * `wrangler.jsonc` (`triggers.crons`); the Worker entry's `scheduled` handler runs the sweep.
 */

/** Passes one run may make; a backlog larger than this many batches waits for the next hour. */
export const GUEST_SHARE_SWEEP_MAX_PASSES = 10

export type GuestShareSweepPass = Readonly<{
  expired: number
  feedback: number
  deleted: number
  /** Audit events past their retention (#409 F5). */
  events: number
}>

export type GuestShareSweepRun = Readonly<
  GuestShareSweepPass & {
    passes: number
    /** False when the run stopped at the pass limit with batches still full. */
    complete: boolean
  }
>

/**
 * Runs `sweep` (one bounded pass, `sweepGuestShares`) until a pass leaves every batch short, so
 * nothing is left behind, or until `maxPasses`. Every pass only touches rows that still need it, so
 * a repeated or overlapping run changes nothing twice.
 */
export async function runGuestShareSweep(
  sweep: (now: Date) => Promise<GuestShareSweepPass>,
  options: Readonly<{ now?: Date; maxPasses?: number; batch?: number }> = {}
): Promise<GuestShareSweepRun> {
  const now = options.now ?? new Date()
  const maxPasses = options.maxPasses ?? GUEST_SHARE_SWEEP_MAX_PASSES
  const batch = options.batch ?? GUEST_SHARE_SWEEP_BATCH
  const totals = { expired: 0, feedback: 0, deleted: 0, events: 0 }
  for (let passes = 1; passes <= maxPasses; passes += 1) {
    const pass = await sweep(now)
    totals.expired += pass.expired
    totals.feedback += pass.feedback
    totals.deleted += pass.deleted
    totals.events += pass.events
    if (
      pass.expired < batch &&
      pass.feedback < batch &&
      pass.deleted < batch &&
      pass.events < batch
    ) {
      return { ...totals, passes, complete: true }
    }
  }
  return { ...totals, passes: maxPasses, complete: false }
}

/**
 * One scheduled run, in its own request scope so the client it opens closes with it. Logs counts
 * only, never ids or content; a failure is logged and rethrown so the cron invocation shows it.
 */
export async function runScheduledGuestShareSweep(
  sweep: typeof sweepGuestShares = sweepGuestShares
): Promise<GuestShareSweepRun> {
  try {
    const run = await runEffectRequestStep(
      provideRequestDatabase(
        Effect.gen(function* () {
          const openDatabase = yield* requestDatabaseOpener
          return yield* Effect.promise(() =>
            runGuestShareSweep((now) => sweep(openDatabase(), now))
          )
        })
      )
    )
    console.info(JSON.stringify({ event: 'guest_share_sweep', ...run }))
    return run
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'guest_share_sweep_failure',
        message: error instanceof Error ? error.message : String(error),
      })
    )
    throw error
  }
}
