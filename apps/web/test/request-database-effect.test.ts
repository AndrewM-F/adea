import { describe, expect, mock, test } from 'bun:test'
import { Effect, Exit, Fiber } from 'effect'

import type { AgentHqDatabase } from '@adea-ai/db'

import { makeRequestDatabase } from '../src/server/effect/database'

type Call = { readonly kind: string; readonly options?: unknown }

/** A database double: `transaction` runs its callback on a transaction double and records options. */
function fakeDatabase(gate?: Promise<void>) {
  const calls: Call[] = []
  const transaction = {
    rollback: () => undefined,
    execute: () => Promise.resolve([]),
  }
  const database = {
    async transaction(work: (tx: typeof transaction) => Promise<unknown>, options?: unknown) {
      calls.push({ kind: 'transaction', options })
      await gate
      const result = await work(transaction)
      calls.push({ kind: 'committed' })
      return result
    },
  }
  return { calls, database: database as unknown as AgentHqDatabase, transaction }
}

describe('RequestDatabase', () => {
  test('opens nothing until used, then reaches the request client through open', async () => {
    const { database } = fakeDatabase()
    const open = mock(() => database)
    const service = makeRequestDatabase(open)
    expect(open).not.toHaveBeenCalled()
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const first = yield* service.use(async (db) => db)
        const second = yield* service.client
        return [first, second]
      })
    )
    expect(result).toEqual([database, database])
    // applicationDatabase() memoizes the client in the request scope; the service asks it each time.
    expect(open).toHaveBeenCalledTimes(2)
  })

  test('a rejected query stays a defect carrying the original error', async () => {
    const { database } = fakeDatabase()
    const failure = new Error('connection reset')
    const service = makeRequestDatabase(() => database)
    const exit = await Effect.runPromiseExit(service.use(() => Promise.reject(failure)))
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(exit.cause.toString()).toContain('connection reset')
  })

  test('a transaction runs to commit when its fiber is interrupted', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const { calls, database } = fakeDatabase(gate)
    const service = makeRequestDatabase(() => database)
    const fiber = Effect.runFork(service.transaction(async () => 'written'))
    await Promise.resolve()
    const interrupted = Effect.runPromise(Fiber.interrupt(fiber))
    // The interrupt waits for the uninterruptible transaction, so it has not settled yet.
    let settled = false
    void interrupted.then(() => {
      settled = true
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(settled).toBe(false)
    release()
    await interrupted
    expect(calls.map((call) => call.kind)).toEqual(['transaction', 'committed'])
  })
})
