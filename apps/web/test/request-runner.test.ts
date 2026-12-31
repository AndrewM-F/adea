import { afterEach, describe, expect, spyOn, test } from 'bun:test'

import {
  COUNT_WRITE_MS,
  createRequestRunner,
  KEPT_BODY_BYTES,
  registerRunner,
  REQUEST_RUNNER_DAILY_LIMIT,
  REQUEST_RUNNER_PAUSE_MS,
  requestRunnerName,
  RunnerCount,
  runInRunner,
  runnerServes,
  servedByOthers,
  servedByRunner,
  type RequestRunnerNamespace,
} from '../src/server/request-runner'

const origin = 'https://octy.ink'
const errors = spyOn(console, 'error').mockImplementation(() => {})
afterEach(() => errors.mockClear())

/** A namespace whose object takes the request's body, as handing one over does. */
function namespace(answer: (request: Request, body: string) => Promise<Response> | Response) {
  const names: string[] = []
  const bodies: string[] = []
  const value: RequestRunnerNamespace = {
    idFromName: (name) => {
      names.push(name)
      return name
    },
    get: () => ({
      fetch: async (request) => {
        const body = await request.text()
        bodies.push(body)
        return answer(request, body)
      },
      registerToday: async () => [],
      servedOn: async () => 0,
    }),
  }
  return { value, names, bodies }
}

const post = (body: BodyInit = 'x', headers: Record<string, string> = { 'content-length': '1' }) =>
  new Request(`${origin}/api/v1/workspaces/w/channels`, { method: 'POST', body, headers })
const serves = (path: string, init?: RequestInit) => {
  const request = new Request(`${origin}${path}`, init)
  return runnerServes(request, new URL(request.url).pathname)
}
const fails = (message: string, extra: object = {}) =>
  namespace(() => Promise.reject(Object.assign(new Error(message), extra)))
const overloaded = () =>
  fails('Durable Object is overloaded. Too many requests queued.', { overloaded: true })
const status = (served: Response | Request) =>
  served instanceof Response ? served.status : 'worker serves it'
const read = () => new Request(origin)
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const uncounted = { version: undefined, count: { add: () => null } }

describe('request runner', () => {
  test('hands the request, body and all, to the object and returns its answer', async () => {
    const answer = new Response('from the object', { status: 201 })
    const ns = namespace(() => answer)
    expect(await createRequestRunner()(post(), ns.value)).toBe(answer)
    expect(ns.names).toEqual(['request-runner'])
    expect(ns.bodies).toEqual(['x'])
  })

  test('each deployed version has an object of its own', async () => {
    const ns = namespace(() => new Response('ok'))
    const run = createRequestRunner()
    await run(new Request(origin), ns.value, { id: 'v1' })
    await run(new Request(origin), ns.value, { id: 'v2' })
    expect(ns.names).toEqual(['request-runner:v1', 'request-runner:v2'])
  })

  test("an object still on another version's code runs nothing; the Worker serves instead", async () => {
    let ran = 0
    const name = requestRunnerName({ id: 'v2' })
    const object = (id: string) =>
      namespace(() =>
        runInRunner({ ...uncounted, name, version: { id } }, () => {
          ran += 1
          return new Response('ok')
        })
      ).value
    const served = await createRequestRunner()(post(), object('v1'), { id: 'v2' })
    expect(ran).toBe(0)
    expect(served).toBeInstanceOf(Request)
    expect(await served.text()).toBe('x')
    expect(status(await createRequestRunner()(post(), object('v2'), { id: 'v2' }))).toBe(200)
    expect(ran).toBe(1)
    // A large body is gone by then, so the answer is an error rather than an empty write.
    const large = post('x'.repeat(KEPT_BODY_BYTES + 1), {})
    await expect(createRequestRunner()(large, object('v1'), { id: 'v2' })).rejects.toThrow(
      'REQUEST_RUNNER_VERSION'
    )
  })

  test('without the binding the Worker serves the request', async () => {
    const request = new Request(origin)
    expect(await createRequestRunner()(request, undefined)).toBe(request)
  })

  test('requests that stay open, preflights and guest link paths are never handed over', () => {
    expect(serves('/api/v1/workspaces/w/events')).toBe(false)
    expect(serves('/api/v1/pi-relay/connect', { headers: { upgrade: 'websocket' } })).toBe(false)
    expect(serves('/api/sim/launch')).toBe(false)
    expect(serves('/api/v1/workspaces', { method: 'OPTIONS' })).toBe(false)
    expect(serves('/guest')).toBe(false)
    expect(serves('/api/guest-shares/open')).toBe(false)
    expect(serves('/api/v1/workspaces/w/guest-shares/s/feedback')).toBe(false)
    expect(serves('/api/v1/workspaces/w/channels/c/guest-shares')).toBe(false)
    expect(serves('/api/v1/workspaces/w/relay/keyring')).toBe(true)
    expect(serves('/home')).toBe(true)
    expect(serves('/api/v1/workspaces/w/channels/a%20b')).toBe(true)
  })

  test.each([
    '/api/%67uest-shares/open',
    '/api/guest%2Dshares/feedback',
    '/api%2Fguest-shares/open',
    '/api/%2567uest-shares/open',
    '/%67uest',
    '/%47UEST/',
    '/GUEST',
    '/API/Guest-Shares/open',
    '/api/%2525252567uest-shares/open',
    '/api/%E0%A4%A/guest',
    '/API/sim/launch',
    '/api/v1/workspaces/w/%65vents',
  ])('no spelling of a path the Worker keeps is handed over: %s', (path) => {
    expect(serves(path)).toBe(false)
  })

  test('a read is served by the Worker when the object fails', async () => {
    const request = new Request(origin)
    expect(await createRequestRunner()(request, fails('internal error').value)).toBe(request)
    expect(errors).toHaveBeenCalledTimes(1)
  })

  test.each([
    ['internal error', {}],
    ['Network connection lost.', { retryable: true }],
    ['Exceeded allowed rows written in Durable Objects free tier.', {}],
    ['Exceeded allowed duration in Durable Objects free tier.', {}],
    ['a request of ours was overloaded', { overloaded: true, remote: true }],
  ])('a write whose outcome is unknown is never run a second time: %s', async (message, extra) => {
    await expect(createRequestRunner()(post(), fails(message, extra).value)).rejects.toThrow(
      message
    )
  })

  test('a write the object never ran is served by the Worker, with its body', async () => {
    for (const ns of [
      overloaded(),
      fails('Exceeded allowed volume of requests in Durable Objects free tier.'),
    ]) {
      const served = await createRequestRunner()(
        post('{"text":"hi"}', { 'content-length': '13' }),
        ns.value
      )
      expect(served).toBeInstanceOf(Request)
      expect((served as Request).method).toBe('POST')
      expect(await served.text()).toBe('{"text":"hi"}')
      expect(ns.bodies).toEqual(['{"text":"hi"}'])
    }
  })

  test('a small body streamed without its length is served by the Worker too', async () => {
    // How the desktop's proxy sent every write from 0.176.0 to 0.176.1.
    const text = JSON.stringify({ text: 'é'.repeat(20_000) })
    const pieces = (size: number) => {
      const bytes = new TextEncoder().encode(text)
      let at = 0
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (at >= bytes.length) return controller.close()
          controller.enqueue(bytes.slice(at, (at += size)))
        },
      })
    }
    for (const size of [1_001, 100_000]) {
      const ns = overloaded()
      const request = new Request(`${origin}/api/v1/workspaces/w/channels`, {
        method: 'POST',
        body: pieces(size),
        duplex: 'half',
      } as RequestInit)
      expect(request.headers.has('content-length')).toBe(false)
      const served = await createRequestRunner()(request, ns.value)
      expect(served).toBeInstanceOf(Request)
      expect(await served.text()).toBe(text)
      expect(ns.bodies).toEqual([text])
    }
  })

  test('a body too large to keep is handed over once and never rebuilt', async () => {
    const large = 'x'.repeat(KEPT_BODY_BYTES + 1)
    for (const headers of [{ 'content-length': String(large.length) }, {}]) {
      const ns = overloaded()
      await expect(createRequestRunner()(post(large, headers), ns.value)).rejects.toThrow(
        'overloaded'
      )
      expect(ns.bodies).toEqual([large])
    }
  })

  test("an error of the request's own code is answered in the object, so no write is repeated", async () => {
    // The very text the Worker takes for a refusal, had it come from the platform.
    const ns = namespace(() =>
      runInRunner(uncounted, () => {
        throw Object.assign(new Error('Durable Object is overloaded.'), { overloaded: true })
      })
    )
    expect(status(await createRequestRunner()(post(), ns.value))).toBe(503)
    expect(ns.bodies).toHaveLength(1)
  })

  test('once the account allowance is spent the object is left alone for a while', async () => {
    let now = 1_000
    const ns = fails('Exceeded allowed duration in Durable Objects free tier.')
    const run = createRequestRunner(() => now)
    expect(status(await run(read(), ns.value))).toBe('worker serves it')
    expect(status(await run(post(), ns.value))).toBe('worker serves it')
    expect(ns.bodies).toHaveLength(1)
    now += REQUEST_RUNNER_PAUSE_MS
    expect(status(await run(read(), ns.value))).toBe('worker serves it')
    expect(ns.bodies).toHaveLength(2)
  })

  test('work in the object knows it, across awaits, and nothing else does', async () => {
    const seen: boolean[] = [servedByRunner()]
    await runInRunner(uncounted, async () => {
      seen.push(servedByRunner())
      await Promise.resolve()
      seen.push(servedByRunner())
      return new Response('ok')
    })
    seen.push(servedByRunner())
    expect(seen).toEqual([false, true, true, false])
  })
})

describe("the day's count", () => {
  const DAY = 86_400_000
  let now = 0
  /** One object's storage, and timers that run when the test says so. */
  function object() {
    const rows = new Map<string, unknown>()
    let writes = 0
    let timers: (() => void)[] = []
    const storage = {
      get: async <T>(key: string) => rows.get(key) as T | undefined,
      put: async (key: string, value: unknown) => {
        writes += 1
        rows.set(key, value)
      },
    }
    return {
      storage,
      writes: () => writes,
      /** How long the object waits before it may go idle; then its pending timers have run. */
      idle: () => {
        const due = timers
        timers = []
        for (const run of due) run()
      },
      start: async (others: (day: number) => Promise<number> = async () => 0) => {
        const count = new RunnerCount(
          storage,
          others,
          () => now,
          (run, ms) => {
            expect(ms).toBe(COUNT_WRITE_MS)
            timers.push(run)
          }
        )
        await count.load()
        return count
      },
    }
  }

  test('going idle loses nothing, however few requests came', async () => {
    now = 5 * DAY
    const runner = object()
    for (let start = 0; start < 20; start += 1) {
      const count = await runner.start()
      for (let served = 0; served < 150; served += 1) count.add()
      runner.idle()
    }
    expect((await runner.start()).on(5)).toBe(3_000)
    // One row for each burst, not for each request.
    expect(runner.writes()).toBe(20)
  })

  test('past the daily limit the Worker serves requests until the next UTC day', async () => {
    now = Date.parse('2026-12-22T18:00:00Z')
    const runner = object()
    await runner.storage.put('served', {
      day: Math.floor(now / DAY),
      count: REQUEST_RUNNER_DAILY_LIMIT - 1,
    })
    const count = await runner.start()
    const ns = namespace(() =>
      runInRunner({ version: undefined, count }, () => new Response('ok', { status: 202 }))
    )
    const run = createRequestRunner(() => now)
    expect(status(await run(post(), ns.value))).toBe(202)
    const last = (await run(post(), ns.value)) as Response
    expect(last.status).toBe(202)
    expect(await last.text()).toBe('ok')
    expect(last.headers.has('x-request-runner-pause')).toBe(false)
    expect(status(await run(post(), ns.value))).toBe('worker serves it')
    now = Date.parse('2026-12-23T00:00:00Z')
    expect(status(await run(post(), ns.value))).toBe(202)
    expect(ns.bodies).toHaveLength(3)
  })

  test("the limit holds across the day's versions, each with its own object", async () => {
    now = 7 * DAY
    const objects = new Map<string, ReturnType<typeof object>>()
    const live = new Map<string, RunnerCount>()
    const at = (name: string) => {
      const found = objects.get(name) ?? object()
      objects.set(name, found)
      return found
    }
    const ns: RequestRunnerNamespace = {
      idFromName: (name) => name,
      get: (name: string) => ({
        fetch: async () => new Response(),
        registerToday: (day, runner) => registerRunner(at(name).storage, day, runner),
        servedOn: async (day) => (live.get(name) ?? (await at(name).start())).on(day),
      }),
    }
    const deploy = async (name: string) => {
      const count = await at(name).start((day) => servedByOthers(ns, name, day))
      live.set(name, count)
      return count
    }

    const first = await deploy('v1')
    for (let served = 0; served < REQUEST_RUNNER_DAILY_LIMIT - 10; served += 1) first.add()
    at('v1').idle()
    live.delete('v1')
    const second = await deploy('v2')
    expect(second.add()).toBeNull()
    await settle()
    for (let served = 1; served < 10; served += 1) expect(second.add()).toBeNull()
    expect(second.add()).toBe(DAY)

    // Yesterday's runners are forgotten.
    now += DAY
    const third = await deploy('v3')
    third.add()
    await settle()
    expect(third.add()).toBeNull()
    expect(await registerRunner(at('request-runner-registry').storage, 8, 'v4')).toEqual(['v3'])
  })

  test('a failed look at the other versions is tried again, and never fails a request', async () => {
    now = 9 * DAY
    let asked = 0
    const count = await object().start(async () => {
      asked += 1
      if (asked === 1) throw new Error('registry unavailable')
      return REQUEST_RUNNER_DAILY_LIMIT
    })
    expect(count.add()).toBeNull()
    await Promise.resolve()
    expect(count.add()).toBeNull()
    expect(asked).toBe(1)
    now += COUNT_WRITE_MS
    count.add()
    await Promise.resolve()
    await Promise.resolve()
    expect(count.add()).not.toBeNull()
    expect(asked).toBe(2)
  })
})
