import { expect, test } from 'bun:test'
import { AgentHqApiClient } from '../../src'

const WORKSPACE = '11111111-1111-4111-8111-111111111111'
const CHANNEL = '22222222-2222-4222-8222-222222222222'

test.each([200, 403])(
  'cancellation wins after HTTP %i headers but before the body arrives',
  async (status) => {
    const entered = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const abort = new AbortController()
    const reason = new DOMException('synthetic search cancelled', 'AbortError')
    const client = new AgentHqApiClient({
      baseUrl: '/api',
      fetchImpl: async (_url, init) => {
        expect(init?.signal).toBe(abort.signal)
        return new Response(
          new ReadableStream<Uint8Array>(
            {
              async pull(controller) {
                entered.resolve()
                await finish.promise
                controller.enqueue(
                  new TextEncoder().encode(
                    JSON.stringify(status === 200 ? { results: [] } : { code: 'forbidden' })
                  )
                )
                controller.close()
              },
            },
            { highWaterMark: 0 }
          ),
          { status }
        )
      },
    })
    const outcome = client.searchWorkspace(WORKSPACE, 'query', { signal: abort.signal }).then(
      (value) => ({ value }),
      (error) => ({ error })
    )
    try {
      await entered.promise
      abort.abort(reason)
      finish.resolve()
      expect(await outcome).toEqual({ error: reason })
      const observed = await outcome
      expect('error' in observed && observed.error).toBe(reason)
    } finally {
      finish.resolve()
      await outcome
    }
  }
)

test('cancellation during an opened sealed search name wins over the late decode', async () => {
  const entered = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<string>()
  const abort = new AbortController()
  const reason = new DOMException('changed workspace', 'AbortError')
  const client = new AgentHqApiClient({
    baseUrl: '/api',
    fetchImpl: async () =>
      Response.json({
        results: [
          {
            id: CHANNEL,
            title: `adea-sealed:1:channel-title:${CHANNEL}:1:${'n'.repeat(16)}:Y2FuYXJ5`,
          },
        ],
      }),
  })
  client.useMachineContent(WORKSPACE, {
    openRecord: async () => {
      entered.resolve()
      return finish.promise
    },
  } as never)
  const outcome = client.searchWorkspace(WORKSPACE, 'query', { signal: abort.signal }).then(
    (value) => ({ value }),
    (error) => ({ error })
  )
  try {
    await entered.promise
    abort.abort(reason)
    finish.resolve('synthetic prior name')
    expect(await outcome).toEqual({ error: reason })
    const observed = await outcome
    expect('error' in observed && observed.error).toBe(reason)
  } finally {
    finish.resolve('synthetic prior name')
    await outcome
  }
})

test('a cancelled unhandled local workspace read must not fall through to the network', async () => {
  const entered = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const abort = new AbortController()
  const reason = new DOMException('changed workspace', 'AbortError')
  let sends = 0
  const client = new AgentHqApiClient({
    baseUrl: '/api',
    fetchImpl: async () => {
      sends++
      return Response.json({ results: [] })
    },
  })
  client.useLocalAgent(WORKSPACE, {
    request: async () => {
      entered.resolve()
      await finish.promise
      return { handled: false }
    },
  } as never)
  const outcome = client.searchWorkspace(WORKSPACE, 'query', { signal: abort.signal }).then(
    (value) => ({ value }),
    (error) => ({ error })
  )
  try {
    await entered.promise
    abort.abort(reason)
    finish.resolve()
    expect(await outcome).toEqual({ error: reason })
    const observed = await outcome
    expect('error' in observed && observed.error).toBe(reason)
    expect(sends).toBe(0)
  } finally {
    finish.resolve()
    await outcome
  }
})

test('an abort during busy backoff must not start the held request', async () => {
  const abort = new AbortController()
  const reason = new DOMException('search no longer active', 'AbortError')
  let sends = 0
  const client = new AgentHqApiClient({
    baseUrl: '/api',
    fetchImpl: async () => {
      sends += 1
      return sends === 1 ? new Response('busy', { status: 503 }) : Response.json({ results: [] })
    },
  })
  await expect(client.searchWorkspace(WORKSPACE, 'first')).rejects.toMatchObject({ status: 503 })
  const pending = client.searchWorkspace(WORKSPACE, 'next', { signal: abort.signal }).then(
    (value) => ({ value }),
    (error) => ({ error })
  )
  // The preceding 503 starts at least a 500ms wait; let the read enter that wait.
  await Bun.sleep(0)
  abort.abort(reason)
  const observed = await pending
  expect('error' in observed && observed.error).toBe(reason)
  expect(sends).toBe(1)
})
