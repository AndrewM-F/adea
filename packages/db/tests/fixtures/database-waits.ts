import { sql } from 'drizzle-orm'

import type { AgentHqDatabase, DatabaseConnection } from '../../src/connection'

/**
 * Waits until the database clock reads later than `instant` (plus `marginMs`), polling the
 * clock itself. Grants, receipts and expiry are judged against the database clock, and the host
 * and container clocks can disagree by tens of milliseconds, so a fixed pause on the host only
 * guesses at what this observes.
 */
export async function untilDatabaseClockPasses(
  db: DatabaseConnection['db'],
  instant: string | number | Date,
  what: string,
  marginMs = 0
): Promise<void> {
  const target = new Date(new Date(instant).getTime() + marginMs).toISOString()
  const deadline = performance.now() + 10_000
  for (;;) {
    const [row] = await db.execute<{ passed: boolean }>(
      sql`select clock_timestamp() > ${target}::timestamptz as passed`
    )
    if (row?.passed) return
    if (performance.now() > deadline)
      throw new Error(`the database clock never passed ${what} (${target})`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/**
 * Whether `operation` is parked on a lock: true once PostgreSQL shows `waiters` backends in this
 * database waiting on locks (this operation's among them, counting any already parked) while it
 * is still pending, false if it settles first. This observes the wait itself, where racing a
 * fixed pause only shows the operation was slow.
 */
export async function waitsOnLock(
  db: DatabaseConnection['db'],
  operation: Promise<unknown>,
  what: string,
  waiters = 1
): Promise<boolean> {
  let settled = false
  operation.then(
    () => (settled = true),
    () => (settled = true)
  )
  const deadline = performance.now() + 10_000
  for (;;) {
    if (settled) return false
    const [row] = await db.execute<{ waiting: number }>(
      sql`select count(*)::int as waiting from pg_stat_activity
          where datname = current_database() and pid <> pg_backend_pid()
            and wait_event_type = 'Lock'`
    )
    if (Number(row?.waiting) >= waiters) return !settled
    if (performance.now() > deadline)
      throw new Error(`${what} neither waited on a lock nor settled`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/**
 * Runs `first` in a transaction that stays open, starts `second` on another connection, and commits
 * once `second` waits on it (or settles without waiting). The two overlap on every run.
 */
export async function overlappingWrites<T>(
  db: DatabaseConnection['db'],
  first: (database: AgentHqDatabase) => Promise<T>,
  second: (database: AgentHqDatabase) => Promise<T>
): Promise<readonly [T, PromiseSettledResult<T>]> {
  let started: Promise<T> | undefined
  const one = await db.transaction(async (transaction) => {
    const result = await first(transaction as unknown as AgentHqDatabase)
    started = second(db)
    await waitsOnLock(db, started, 'the overlapping write')
    return result
  })
  const [two] = await Promise.allSettled([started!])
  return [one, two]
}
