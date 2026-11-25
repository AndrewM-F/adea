import { describe, expect, mock, test } from 'bun:test'
import { Clock, Effect } from 'effect'

mock.module('server-only', () => ({}))
const { runRequest } = await import('../src/server/effect/boundary')
const { routeFailureResponse } = await import('../src/server/effect/error-catalogue')
const { RuntimeConfig } = await import('../src/server/effect/runtime-config')

/**
 * Effect code reads time from the Effect Clock and configuration from the RuntimeConfig port,
 * never from Date.now or process.env directly. A fixed clock and a replaced environment pin that.
 */

const fixedClock = (millis: number) => ({
  currentTimeMillisUnsafe: () => millis,
  currentTimeMillis: Effect.succeed(millis),
  currentTimeNanosUnsafe: () => BigInt(millis) * 1_000_000n,
  currentTimeNanos: Effect.succeed(BigInt(millis) * 1_000_000n),
  monotonicTimeNanos: Effect.succeed(0n),
  sleep: () => Effect.void,
})

describe('Effect clock and config ports', () => {
  test('a program reads the time from the Effect clock the boundary runs it with', async () => {
    const request = new Request('https://adea.example/x')
    const response = await runRequest(
      Effect.provideService(
        Effect.gen(function* () {
          return Response.json({ at: new Date(yield* Clock.currentTimeMillis).toISOString() })
        }),
        Clock.Clock,
        fixedClock(Date.UTC(2026, 10, 22, 12, 0, 0))
      ),
      { request, mapping: (error) => routeFailureResponse(error, request) }
    )
    expect(await response.json()).toEqual({ at: '2026-11-22T12:00:00.000Z' })
  })

  test('a program reads the runtime environment from the port, not from process.env', async () => {
    const request = new Request('https://adea.example/x')
    const readWith = (environment: NodeJS.ProcessEnv) =>
      runRequest(
        Effect.gen(function* () {
          const config = yield* RuntimeConfig
          return Response.json({ value: config.environment.ADEA_PIN_TEST })
        }).pipe(Effect.provideService(RuntimeConfig, { environment })),
        { request, mapping: (error) => routeFailureResponse(error, request) }
      )
    process.env.ADEA_PIN_TEST = 'from-process'
    try {
      const response = await readWith({ ADEA_PIN_TEST: 'replaced' } as NodeJS.ProcessEnv)
      expect(await response.json()).toEqual({ value: 'replaced' })
    } finally {
      delete process.env.ADEA_PIN_TEST
    }
  })
})
