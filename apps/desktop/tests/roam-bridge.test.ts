import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createRoamConnection } from '../../../packages/api-client/src/roam'
import { createRoamRoutes, type RoamSession } from '../shell/src/local-agent/roam-routes'
import { createRoamBridgeProcess } from '../shell/src/pi-device/roam-bridge-process'

const dir = mkdtempSync(join(tmpdir(), 'roam-bridge-test-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

// A stand-in for the bridge: the same lines, no Roam.
const program = join(dir, 'bridge.mjs')
writeFileSync(
  program,
  `import { createInterface } from 'node:readline'
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n')
const lines = createInterface({ input: process.stdin })
lines.on('close', () => process.exit(0))
lines.on('line', (text) => {
  const { open, id, op, input, cancel } = JSON.parse(text)
  if (open?.credential === 'ended') { send({ closed: { code: 'signed_out' } }); process.exit(1) }
  if (open) return send({ ready: { protocol: open.credential === 'old' ? 0 : 1 } })
  if (cancel) return send({ id, end: true })
  if (op === 'echo') return send({ id, ok: input })
  if (op === 'refuse') return send({ id, error: { code: 'forbidden', message: 'text', reason: 'why' } })
  if (op === 'die') process.exit(1)
  if (op === 'lose' || op === 'find') {
    send({ id, ok: null })
    return send({ connection: op === 'lose' ? 'reconnecting' : 'connected' })
  }
  if (op === 'watch') { send({ id, event: process.pid }); send({ id, event: '\u00e9'.repeat(100000) }) }
})
`
)

function bridge(credential = 'credential', current = () => true) {
  const closed: string[] = []
  let started = 0
  const session = createRoamBridgeProcess({
    target: async () => {
      started += 1
      return {
        command: [process.execPath, program],
        cwd: dir,
        env: {},
        open: { port: 1, credential, nativeWorkspaceId: '' },
        current,
      }
    },
    onClosed: (code) => closed.push(code),
    lostMs: 100,
  })
  return { session, closed, started: () => started }
}
const never = new AbortController().signal
const until = async (ready: () => boolean) => {
  for (let tries = 0; tries < 500 && !ready(); tries += 1) await Bun.sleep(10)
  expect(ready()).toBe(true)
}

test('requests share one bridge, and one that ended is started again for the next', async () => {
  const { session, started } = bridge()
  const both = [session.call('echo', { a: 1 }, never), session.call('refuse', {}, never)]
  expect(await Promise.all(both)).toEqual([
    { ok: { a: 1 } },
    { error: { code: 'forbidden', reason: 'why' } },
  ])
  expect(started()).toBe(1)
  expect(await session.call('die', {}, never)).toEqual({ error: { code: 'unavailable' } })
  expect(await session.call('echo', 2, never)).toEqual({ ok: 2 })
  expect(started()).toBe(2)
  await session.close()
  expect(await session.call('echo', 3, never)).toEqual({ error: { code: 'unavailable' } })
  expect(started()).toBe(2)
})

test('a bridge that does not find its Roam again makes way for one with a new target', async () => {
  const { session, started } = bridge()
  await session.call('lose', {}, never)
  await session.call('find', {}, never)
  await Bun.sleep(200)
  expect(await session.call('echo', 1, never)).toEqual({ ok: 1 })
  expect(started()).toBe(1)
  const ends: unknown[] = []
  session.watch('watch', {}, { event: () => {}, end: (error) => ends.push(error) })
  await session.call('lose', {}, never)
  await until(() => ends.length === 1)
  expect(ends).toEqual([{ code: 'unavailable' }])
  expect(await session.call('echo', 2, never)).toEqual({ ok: 2 })
  expect(started()).toBe(2)
  await session.close()
})

test('an ended sign-in and an unknown protocol are not used', async () => {
  const ended = bridge('ended')
  expect(await ended.session.call('echo', 1, never)).toEqual({ error: { code: 'unavailable' } })
  expect(ended.closed).toEqual(['signed_out'])
  const old = bridge('old')
  expect(await old.session.call('echo', 1, never)).toEqual({ error: { code: 'unavailable' } })
  await Promise.all([ended.session.close(), old.session.close()])
})

test('nothing is answered once the workspace or the instance changed', async () => {
  let current = true
  const { session } = bridge('credential', () => current)
  expect(await session.call('echo', 1, never)).toEqual({ ok: 1 })
  const ends: unknown[] = []
  session.watch('watch', {}, { event: () => (current = false), end: (error) => ends.push(error) })
  await until(() => ends.length === 1)
  expect(ends).toEqual([{ code: 'unavailable' }])
  expect(await session.call('echo', 1, never)).toEqual({ error: { code: 'unavailable' } })
  await session.close()
})

test('the window follows a watch through a bridge that dies', async () => {
  const { session } = bridge()
  const routes = createRoamRoutes({ session: () => session, limits: { waitMs: 50 } })
  const roam = createRoamConnection<{
    watch: { mode: 'watch'; input: unknown; event: number | string }
    die: { mode: 'call'; input: unknown; output: null }
  }>(
    async (kind, body) => {
      const answer = await routes.handle('w', [kind], 'POST', body)
      return answer.handled ? answer.body : undefined
    },
    () => 5
  )
  const seen: (number | string)[] = []
  const stop = roam.watch('watch', {}, { onEvent: (event) => seen.push(event) })
  await until(() => seen.length === 2)
  expect(seen[1]).toBe('\u00e9'.repeat(100_000))
  await expect(roam.call('die', {})).rejects.toMatchObject({ code: 'unavailable' })
  await until(() => seen.length === 4)
  expect(seen[2]).not.toBe(seen[0]!)
  stop()
  routes.close()
  await session.close()
})

function routed(limits: NonNullable<Parameters<typeof createRoamRoutes>[0]['limits']> = {}) {
  let emit: ((value: unknown) => void) | undefined
  let stopped = 0
  let on = true
  let time = 0
  const session: RoamSession = {
    call: (_op, _input, signal) =>
      new Promise((resolve) =>
        signal.addEventListener('abort', () => resolve({ error: { code: 'cancelled' } }))
      ),
    watch: (_op, _input, { event }) => {
      emit = event
      return () => (stopped += 1)
    },
  }
  const routes = createRoamRoutes({
    session: (id) => (on && id === 'w' ? session : undefined),
    limits: { waitMs: 20, ...limits },
    now: () => time,
  })
  const ask = async (kind: string, body: unknown, workspaceId = 'w', method = 'POST') => {
    const answer = await routes.handle(workspaceId, [kind], method, body)
    return answer.handled ? answer.body : undefined
  }
  return {
    ask,
    emit: (value: unknown) => emit?.(value),
    stopped: () => stopped,
    off: () => (on = false),
    pass: (ms: number) => (time += ms),
  }
}

test('events wait until they are collected, and are sent again until acknowledged', async () => {
  const { ask, emit } = routed()
  expect(await ask('watch', { stream: 's', id: 'a', op: 'o' })).toEqual({ ok: true })
  emit(1)
  const frames = [{ seq: 1, id: 'a', event: 1 }]
  expect(await ask('next', { stream: 's', after: 0 })).toEqual({ frames })
  expect(await ask('next', { stream: 's', after: 0 })).toEqual({ frames })
  expect(await ask('next', { stream: 's', after: 1 })).toEqual({ frames: [] })
})

test('a window that is gone or does not read loses its stream, not single events', async () => {
  const idle = routed()
  await idle.ask('watch', { stream: 's', id: 'a', op: 'o' })
  idle.pass(60_001)
  await idle.ask('watch', { stream: 'other', id: 'b', op: 'o' })
  expect(idle.stopped()).toBe(1)
  const lost = { error: { code: 'unavailable', reason: 'stream' } }
  expect(await idle.ask('next', { stream: 's', after: 0 })).toEqual(lost)
  const slow = routed({ bytes: 100 })
  await slow.ask('watch', { stream: 's', id: 'a', op: 'o' })
  slow.emit('x'.repeat(200))
  expect(slow.stopped()).toBe(1)
  expect(await slow.ask('next', { stream: 's', after: 0 })).toEqual(lost)
})

test('a cancel reaches only the same workspace, and turning Roam off ends the watches', async () => {
  const { ask, off, stopped } = routed()
  const call = ask('call', { id: 'c', op: 'o' })
  await ask('cancel', { id: 'c' }, 'other')
  expect(await Promise.race([call, Bun.sleep(20).then(() => 'running')])).toBe('running')
  await ask('cancel', { id: 'c' })
  expect(await call).toEqual({ error: { code: 'cancelled' } })
  await ask('watch', { stream: 's', id: 'a', op: 'o' })
  off()
  expect(await ask('next', { stream: 's', after: 0 })).toEqual({ error: { code: 'off' } })
  expect(stopped()).toBe(1)
  expect(await ask('call', { id: 'c', op: 'o' }, 'other')).toEqual({ error: { code: 'off' } })
})

test('a malformed request is refused', async () => {
  const { ask } = routed()
  const invalid = { error: { code: 'invalid' } }
  expect(await ask('call', { id: 'c', op: 'o' }, 'w', 'GET')).toEqual(invalid)
  expect(await ask('unknown', {})).toEqual(invalid)
  expect(await ask('call', [])).toEqual(invalid)
  expect(await ask('call', { op: 'o' })).toEqual(invalid)
  expect(await ask('next', { stream: 's' })).toEqual(invalid)
})
