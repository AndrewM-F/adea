import { afterAll, afterEach, expect, jest, test } from 'bun:test'

import { createApiClient } from '../../src'
import { READ_ANSWER_MS, WRITE_ANSWER_MS, answerLimitMs } from '../../src/client/answer-deadline'

// A server that takes a request and then goes quiet, as a connection that died without closing does.
let arrived = Promise.withResolvers<void>()
let halfAnswer = false
const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  idleTimeout: 0,
  fetch() {
    if (!halfAnswer) {
      arrived.resolve()
      return new Promise<Response>(() => undefined)
    }
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('[{"id":"t1","ti'))
        },
      }),
      { headers: { 'content-type': 'application/json' } }
    )
  },
})
const client = createApiClient({
  baseUrl: `http://127.0.0.1:${server.port}/api`,
  fetchImpl: (async (input: string, init: RequestInit) => {
    const response = await fetch(input, init)
    arrived.resolve()
    return response
  }) as typeof fetch,
})

afterEach(() => {
  jest.useRealTimers()
  halfAnswer = false
  arrived = Promise.withResolvers()
})
afterAll(() => server.stop(true))

const outcomeOf = (work: Promise<unknown>) => {
  const seen: { error?: unknown; settled: boolean } = { settled: false }
  const done = work.then(
    () => void (seen.settled = true),
    (error: unknown) => {
      seen.settled = true
      seen.error = error
    }
  )
  return { seen, done }
}

for (const half of [false, true])
  test(`a save ends as failed when Adea ${half ? 'stops half-way through its answer' : 'never answers'}`, async () => {
    halfAnswer = half
    jest.useFakeTimers()
    const { seen, done } = outcomeOf(
      client.updateProject('w1', 'p1', { name: 'Launch', expectedVersion: 1 } as never)
    )
    await arrived.promise
    jest.advanceTimersByTime(WRITE_ANSWER_MS - 1_000)
    await Promise.resolve()
    expect(seen.settled).toBe(false)
    jest.advanceTimersByTime(2_000)
    await done
    // What `fetch` rejects with when no answer comes, so it reads as an unreachable Adea.
    expect(seen.error).toBeInstanceOf(TypeError)
  })

test('a read that never answers ends, so the poll waiting for it asks again', async () => {
  jest.useFakeTimers()
  const { seen, done } = outcomeOf(client.listTasks('w1'))
  await arrived.promise
  jest.advanceTimersByTime(READ_ANSWER_MS)
  await done
  expect(seen.error).toBeInstanceOf(TypeError)
})

test('a large upload is given the time a slow connection needs to send it', () => {
  const body = 'x'.repeat(8 * 1024 * 1024)
  expect(answerLimitMs({ method: 'POST', body })).toBeGreaterThan(5 * 60_000)
  expect(answerLimitMs({ method: 'POST', body: '{}' })).toBeLessThan(WRITE_ANSWER_MS + 1_000)
})

test("this machine's own answer has no deadline", async () => {
  const local = createApiClient()
  const answer = Promise.withResolvers<{ handled: true; status: number; body: unknown }>()
  local.useLocalAgent('w1', { request: () => answer.promise } as never)
  jest.useFakeTimers()
  const { seen, done } = outcomeOf(local.listTasks('w1'))
  jest.advanceTimersByTime(10 * 60_000)
  await Promise.resolve()
  expect(seen.settled).toBe(false)
  answer.resolve({ handled: true, status: 200, body: [] })
  await done
  expect(seen.error).toBeUndefined()
})
