import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { Effect } from 'effect'

const priorDatabaseUrl = process.env.DATABASE_URL
process.env.DATABASE_URL =
  'postgres://fixture:fixture@fixture.invalid:5432/disposable?sslmode=require'
mock.module('server-only', () => ({}))
const actualDb = await import('@adea-ai/db')

// The request's client (the database stream a route reads) closes exactly once with the request
// scope: after success, after an expected failure, and when the client disconnects mid-read.
let opened = 0
let closed = 0
mock.module('@adea-ai/db', () => ({
  ...actualDb,
  createDatabase: () => {
    opened += 1
    return {
      db: {},
      close: async () => {
        closed += 1
      },
    }
  },
}))
const { runRequest } = await import('../src/server/effect/boundary')
const { provideRequestDatabase } = await import('../src/server/database')
const { RequestDatabase } = await import('../src/server/effect/database')

const mapping = () => new Response('mapped', { status: 418 })

/** A read that opens the request's client and uses it, then ends with `finish`. */
function readThen(finish: Effect.Effect<Response, Error>) {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const database = yield* RequestDatabase
      yield* database.use(async () => 'row')
      return yield* finish
    })
  )
}

describe('the request database stream closes once with the request scope', () => {
  afterAll(() => {
    if (priorDatabaseUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = priorDatabaseUrl
  })
  beforeEach(() => {
    opened = 0
    closed = 0
  })

  test('success closes the client exactly once', async () => {
    const request = new Request('https://adea.example/x')
    const response = await runRequest(readThen(Effect.succeed(new Response('ok'))), {
      request,
      mapping,
    })
    expect(response.status).toBe(200)
    expect(opened).toBe(1)
    expect(closed).toBe(1)
  })

  test('an expected failure closes the client exactly once', async () => {
    const request = new Request('https://adea.example/x')
    const response = await runRequest(readThen(Effect.fail(new Error('expected'))), {
      request,
      mapping,
    })
    expect(response.status).toBe(418)
    expect(opened).toBe(1)
    expect(closed).toBe(1)
  })

  test('an interrupted request closes the client exactly once', async () => {
    const controller = new AbortController()
    const request = new Request('https://adea.example/x', { signal: controller.signal })
    const pending = runRequest(
      readThen(Effect.promise(() => new Promise<Response>(() => undefined))),
      { request, mapping }
    ).catch((error: unknown) => error)
    // Let the read open the client, then disconnect.
    await new Promise((resolve) => setTimeout(resolve, 10))
    controller.abort(new Error('client gone'))
    await pending
    expect(opened).toBe(1)
    expect(closed).toBe(1)
  })
})
