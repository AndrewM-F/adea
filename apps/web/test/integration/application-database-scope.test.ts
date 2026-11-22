// Proves the per-request database client contract of applicationDatabase().
// database.ts is a server-only module, so this runs in the integration lane
// with the react-server condition (no connection is opened: postgres-js
// connects lazily):
//
//   bun test --conditions=react-server apps/web/test/integration/application-database-scope.test.ts
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Effect } from 'effect'

import { CLIENT_CLOSED_STATUS, runRequest, runWriteRequest } from '../../src/server/effect/boundary'
import {
  openRequestScope,
  registerRequestCleanup,
  withRequestScope,
} from '../../src/server/request-scope'

describe('applicationDatabase', () => {
  const original = process.env.DATABASE_URL
  beforeEach(() => {
    // postgres-js connects lazily, so no server is needed to build a client.
    process.env.DATABASE_URL = 'postgresql://app:secret@127.0.0.1:1/adea'
  })
  afterEach(() => {
    if (original === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = original
  })

  test('is built once per request and never shared across requests', async () => {
    const { applicationDatabase } = await import('../../src/server/database')
    const inRequest = await withRequestScope(() => {
      const first = applicationDatabase()
      const second = applicationDatabase()
      expect(second).toBe(first)
      return first
    })
    const nextRequest = await withRequestScope(() => applicationDatabase())
    expect(nextRequest).not.toBe(inRequest)
  })

  test('outside a request scope every call opens its own client', async () => {
    const { applicationDatabase } = await import('../../src/server/database')
    expect(applicationDatabase()).not.toBe(applicationDatabase())
  })

  test('two concurrent requests do not share a client', async () => {
    const { applicationDatabase } = await import('../../src/server/database')
    const [a, b] = await Promise.all([
      withRequestScope(async () => {
        const database = applicationDatabase()
        await Promise.resolve()
        expect(applicationDatabase()).toBe(database)
        return database
      }),
      withRequestScope(async () => {
        const database = applicationDatabase()
        await Promise.resolve()
        expect(applicationDatabase()).toBe(database)
        return database
      }),
    ])
    expect(a).not.toBe(b)
  })

  test('a streaming request keeps its client until the stream is released', async () => {
    const { applicationDatabase } = await import('../../src/server/database')
    const scope = openRequestScope()
    let closes = 0
    const holds: Array<() => void> = []
    let database: unknown
    await scope
      .run(async () => {
        database = applicationDatabase()
        registerRequestCleanup(() => {
          closes += 1
        })
        holds.push(scope.retain())
      })
      .finally(() => scope.end())
    expect(closes).toBe(0)
    // Later work in the same stream reuses the same client.
    await scope.run(async () => {
      expect(applicationDatabase()).toBe(database)
    })
    holds[0]!()
    await Promise.resolve()
    expect(closes).toBe(1)
  })

  test('a request run through runRequest closes its client on success', async () => {
    const { applicationDatabase } = await import('../../src/server/database')
    const closes: string[] = []
    const response = await runRequest(
      Effect.sync(() => {
        watchClose(applicationDatabase(), closes)
        return new Response('ok')
      }),
      { request: new Request('https://adea.test/api'), mapping }
    )
    expect(response.status).toBe(200)
    expect(closes).toEqual(['close'])
  })

  test('a request run through runRequest closes its client on a thrown failure', async () => {
    const { applicationDatabase } = await import('../../src/server/database')
    const closes: string[] = []
    await expect(
      runRequest(
        Effect.sync(() => {
          watchClose(applicationDatabase(), closes)
          throw new Error('defect')
        }),
        { request: new Request('https://adea.test/api'), mapping }
      )
    ).rejects.toThrow('defect')
    expect(closes).toEqual(['close'])
  })

  test('a request run through runRequest closes its client on an expected failure', async () => {
    const { applicationDatabase } = await import('../../src/server/database')
    const closes: string[] = []
    const response = await runRequest(
      Effect.gen(function* () {
        watchClose(applicationDatabase(), closes)
        return yield* Effect.fail('expected' as const)
      }),
      {
        request: new Request('https://adea.test/api'),
        mapping: () => new Response('mapped', { status: 409 }),
      }
    )
    expect(response.status).toBe(409)
    expect(closes).toEqual(['close'])
  })

  test('a read interrupted by a client abort closes its client before the response settles', async () => {
    const { applicationDatabase } = await import('../../src/server/database')
    const closes: string[] = []
    const controller = new AbortController()
    const ready = deferred<void>()
    const response = runRequest(
      Effect.gen(function* () {
        watchClose(applicationDatabase(), closes)
        ready.resolve()
        return yield* Effect.never
      }),
      { request: new Request('https://adea.test/api', { signal: controller.signal }), mapping }
    ).then((value) => {
      expect(closes).toEqual(['close'])
      return value
    })
    await ready.promise
    controller.abort()
    const settled = await response
    expect(settled.status).toBe(CLIENT_CLOSED_STATUS)
    expect(closes).toEqual(['close'])
  })

  test('a write keeps its client until the write finishes, even when the client goes away', async () => {
    const { applicationDatabase } = await import('../../src/server/database')
    const events: string[] = []
    const controller = new AbortController()
    const ready = deferred<void>()
    const finish = deferred<void>()
    const pending = runWriteRequest(
      Effect.gen(function* () {
        watchClose(applicationDatabase(), events)
        ready.resolve()
        yield* Effect.promise(() => finish.promise)
        events.push('write finished')
        return new Response('written')
      }),
      { request: new Request('https://adea.test/api', { signal: controller.signal }), mapping }
    )
    await ready.promise
    controller.abort()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(events).toEqual([])

    finish.resolve()
    const response = await pending
    // A write is never answered as a client-closed read: it runs to its end.
    expect(response.status).toBe(200)
    expect(events).toEqual(['write finished', 'close'])
  })
})

const mapping = () => new Response('mapped', { status: 500 })

function deferred<A>() {
  let resolve!: (value: A) => void
  const promise = new Promise<A>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

// Records when the request's client closes. The drizzle handle exposes its postgres-js client as
// `$client`, and `close` calls `client.end` on it, so wrapping `end` counts the close without a
// server (the client never connected). The original `end` still runs.
function watchClose(database: unknown, events: string[]) {
  const client = (database as { $client: { end: (...args: unknown[]) => Promise<void> } }).$client
  const end = client.end.bind(client)
  client.end = (...args: unknown[]) => {
    events.push('close')
    return end(...args)
  }
}
