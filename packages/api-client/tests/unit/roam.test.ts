import { expect, test } from 'bun:test'

import type { RoamCallOp, RoamConnection, RoamError, RoamWatchOp } from '@adea-ai/types/roam'

import { AgentHqApiClient } from '../../src/index'
import { createRoamConnection, type RoamRequestKind } from '../../src/roam'

interface Ops {
  'a.call': RoamCallOp & { input: { n: number }; output: string }
  'a.watch': RoamWatchOp & { input: { n: number }; event: string }
}
type Body = Record<string, unknown>

/** A machine whose `next` answers are fed by the test. */
function machine(
  answers: Partial<Record<RoamRequestKind, (body: Body) => unknown>> = {},
  retryMs: (attempt: number) => number = () => 1
) {
  const sent: { kind: RoamRequestKind; body: Body }[] = []
  const waiting: ((answer: unknown) => void)[] = []
  const queued: unknown[] = []
  const roam: RoamConnection<Ops> = createRoamConnection<Ops>(async (kind, body) => {
    sent.push({ kind, body })
    const answer = answers[kind]
    if (answer) return answer(body)
    if (kind !== 'next') return { ok: true }
    if (queued.length > 0) return queued.shift()
    return new Promise((resolve) => waiting.push(resolve))
  }, retryMs)
  const next = (answer: unknown) => {
    const resolve = waiting.shift()
    if (resolve) resolve(answer)
    else queued.push(answer)
  }
  const of = (kind: RoamRequestKind) => sent.filter((each) => each.kind === kind)
  return { roam, next, of }
}
const until = async (ready: () => boolean) => {
  for (let tries = 0; tries < 200 && !ready(); tries += 1) await Bun.sleep(2)
  expect(ready()).toBe(true)
}
const codeOf = async (work: Promise<unknown>) => {
  try {
    await work
    return 'none'
  } catch (error) {
    const { code, reason } = error as RoamError
    return reason ? `${code}:${reason}` : code
  }
}

test('a call returns the answer, or rejects with the code and reason', async () => {
  const good = machine({ call: ({ op, input }) => ({ ok: [op, input] }) })
  expect(await good.roam.call('a.call', { n: 1 })).toEqual(['a.call', { n: 1 }] as never)
  const bad = machine({ call: () => ({ error: { code: 'forbidden', reason: 'why' } }) })
  expect(await codeOf(bad.roam.call('a.call', { n: 1 }))).toBe('forbidden:why')
  const unknown = machine({ call: () => ({ error: { code: 'new_code' } }) })
  expect(await codeOf(unknown.roam.call('a.call', { n: 1 }))).toBe('failed')
})

test('a call that got no answer is unavailable and is not sent again', async () => {
  const { roam, of } = machine({
    call: () => {
      throw new Error('no answer')
    },
  })
  expect(await codeOf(roam.call('a.call', { n: 1 }))).toBe('unavailable')
  await Bun.sleep(10)
  expect(of('call')).toHaveLength(1)
})

test('an aborted call is cancelled on the machine under its own id', async () => {
  const { roam, of } = machine({ call: () => new Promise(() => {}) })
  const stop = new AbortController()
  const code = codeOf(roam.call('a.call', { n: 1 }, { signal: stop.signal }))
  stop.abort()
  expect(await code).toBe('cancelled')
  expect(of('cancel')[0]?.body.id).toBe(of('call')[0]?.body.id)
  expect(await codeOf(roam.call('a.call', { n: 1 }, { signal: stop.signal }))).toBe('cancelled')
  expect(of('call')).toHaveLength(1)
})

test('two watches share one waiting request and each gets its own events', async () => {
  const { roam, next, of } = machine()
  const seen: string[] = []
  const stopFirst = roam.watch('a.watch', { n: 1 }, { onEvent: (event) => seen.push(`1${event}`) })
  roam.watch('a.watch', { n: 2 }, { onEvent: (event) => seen.push(`2${event}`) })
  await until(() => of('next').length === 1)
  const [first, second] = of('watch').map(({ body }) => body.id)
  next({
    frames: [
      { seq: 1, id: first, event: 'a' },
      { seq: 2, id: second, event: 'b' },
    ],
  })
  await until(() => of('next').length === 2)
  expect(of('next')[1]?.body.after).toBe(2)
  // A frame sent twice counts once, and a stopped watch gets nothing more.
  stopFirst()
  next({
    frames: [
      { seq: 2, id: second, event: 'b' },
      { seq: 3, id: first, event: 'late' },
    ],
  })
  await until(() => of('next').length === 3)
  expect(seen).toEqual(['1a', '2b'])
  expect(of('unwatch')[0]?.body.id).toBe(first)
})

test('a watch goes on by itself when its stream or the bridge was lost', async () => {
  const { roam, next, of } = machine()
  const seen: string[] = []
  const ends: unknown[] = []
  roam.watch(
    'a.watch',
    { n: 1 },
    { onEvent: (event) => seen.push(event), onEnd: (error) => ends.push(error) }
  )
  await until(() => of('next').length === 1)
  next({ error: { code: 'unavailable', reason: 'stream' } })
  await until(() => of('watch').length === 2 && of('next').length === 2)
  const again = of('watch')[1]?.body
  expect(again?.stream).not.toBe(of('watch')[0]?.body.stream)
  expect(of('next')[1]?.body).toEqual({ stream: again?.stream, after: 0 })
  next({
    frames: [
      { seq: 1, id: again?.id, event: 'whole' },
      { seq: 2, id: again?.id, end: true, error: { code: 'unavailable' } },
    ],
  })
  await until(() => of('watch').length === 3)
  expect(seen).toEqual(['whole'])
  expect(ends).toEqual([])
})

test('a watch that keeps ending right after it opened waits longer each time', async () => {
  const waited: number[] = []
  const frames: Body[] = []
  let seq = 0
  const roam = createRoamConnection<Ops>(
    async (kind, body) => {
      if (kind === 'watch') {
        if (waited.length === 3) frames.push({ seq: ++seq, id: body.id, event: 'e' })
        if (waited.length < 5)
          frames.push({ seq: ++seq, id: body.id, end: true, error: { code: 'unavailable' } })
      }
      if (kind !== 'next') return { ok: true }
      await Bun.sleep(2)
      return { frames: frames.splice(0) }
    },
    (attempt) => (waited.push(attempt), 1)
  )
  const stop = roam.watch('a.watch', { n: 1 }, { onEvent: () => {} })
  await until(() => waited.length === 5)
  stop()
  // The event of the fourth opening starts the count again.
  expect(waited).toEqual([0, 1, 2, 0, 1])
})

test('a watch opened after a time without any does not reuse the old stream', async () => {
  const { roam, next, of } = machine()
  const seen: string[] = []
  const stop = roam.watch('a.watch', { n: 1 }, { onEvent: (event) => seen.push(event) })
  await until(() => of('next').length === 1)
  next({ frames: [{ seq: 5, id: of('watch')[0]?.body.id, event: 'first' }] })
  await until(() => of('next').length === 2)
  stop()
  next({ frames: [] })
  await Bun.sleep(5)
  // The machine has dropped the stream by now, so it counts its events from one again.
  roam.watch('a.watch', { n: 1 }, { onEvent: (event) => seen.push(event) })
  await until(() => of('next').length === 3)
  expect(of('next')[2]?.body.after).toBe(0)
  next({ frames: [{ seq: 1, id: of('watch')[1]?.body.id, event: 'again' }] })
  await until(() => of('next').length === 4)
  expect(seen).toEqual(['first', 'again'])
})

test('a watch waits while a Roam it had goes off and on, and ends where Roam is off', async () => {
  let off = true
  const { roam, next, of } = machine({
    watch: () => (off ? { error: { code: 'off' } } : { ok: true }),
  })
  const told: string[] = []
  const handlers = {
    onEvent: (event: string) => told.push(event),
    onWaiting: () => told.push('waiting'),
    onEnd: (error?: RoamError) => told.push(`ended ${error?.code}`),
  }
  roam.watch('a.watch', { n: 1 }, handlers)
  await until(() => told.length === 1)
  off = false
  roam.watch('a.watch', { n: 1 }, handlers)
  await until(() => of('next').length === 1)
  next({ frames: [{ seq: 1, id: of('watch').at(-1)?.body.id, event: 'first' }] })
  await until(() => of('next').length === 2)
  off = true
  next({ error: { code: 'off' } })
  await until(() => of('watch').length > 4)
  off = false
  await until(() => of('next').length === 3)
  next({ frames: [{ seq: 1, id: of('watch').at(-1)?.body.id, event: 'again' }] })
  await until(() => told.length === 4)
  expect(told).toEqual(['ended off', 'first', 'waiting', 'again'])
})

test('a refused or finished watch ends once', async () => {
  const refused = machine({ watch: () => ({ error: { code: 'forbidden' } }) })
  const ends: (string | undefined)[] = []
  const onEnd = (error?: RoamError) => ends.push(error?.code)
  refused.roam.watch('a.watch', { n: 1 }, { onEvent: () => {}, onEnd })
  await until(() => ends.length === 1)
  const { roam, next, of } = machine()
  roam.watch('a.watch', { n: 1 }, { onEvent: () => {}, onEnd })
  await until(() => of('next').length === 1)
  next({ frames: [{ seq: 1, id: of('watch')[0]?.body.id, end: true }] })
  await until(() => ends.length === 2)
  await Bun.sleep(5)
  expect(ends).toEqual(['forbidden', undefined])
  expect(of('next')).toHaveLength(1)
})

test('the client asks this machine only, and is off without one', async () => {
  const network: string[] = []
  const client = new AgentHqApiClient({
    baseUrl: 'http://127.0.0.1',
    fetch: (async (input: RequestInfo | URL) => {
      network.push(String(input))
      return new Response('{}')
    }) as typeof fetch,
  })
  const roam = client.roam('wrk 1')
  expect(await codeOf(roam.call('roam.place', { workspace: '' }))).toBe('off')
  const paths: string[] = []
  const port = (answer: unknown) => ({
    request: async ({ path }: { path: string }) => {
      paths.push(path)
      return answer as never
    },
    content: async () => undefined,
    call: async () => undefined,
  })
  // Signed in, the workspace's conversations are Adea's and only its Roam is asked here.
  client.useSignedInRoam(port({ handled: true, status: 200, body: { ok: { on: false } } }))
  expect(await client.roamHost('wrk 1', 'apply')).toEqual({ on: false } as never)
  expect(client.hasLocalAgent('wrk 1')).toBe(false)
  expect(paths.splice(0)).toEqual(['/v1/workspaces/wrk%201/roam/host'])
  client.useSignedInRoam(null)
  client.useLocalAgent('wrk 1', port({ handled: false }))
  expect(await codeOf(roam.call('roam.place', { workspace: '' }))).toBe('off')
  client.useLocalAgent('wrk 1', port({ handled: true, status: 200, body: { ok: 1 } }))
  expect(await roam.call('roam.place', { workspace: '' })).toBe(1 as never)
  expect(paths).toEqual(['/v1/workspaces/wrk%201/roam/call', '/v1/workspaces/wrk%201/roam/call'])
  expect(client.roam('wrk 1')).toBe(roam)
  expect(network).toEqual([])
})
