// Workspace-paid Roam against stand-ins for Adea's server and the metered endpoint.
import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createPaidChat } from '../shell/src/pi-device/roam-paid-chat'
import { createRoamWorkspaceLaunch } from '../shell/src/pi-device/roam-workspace-launch'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

const at = (workspaceId: string) => ({ accountId: 'a', workspaceId, runtimeNodeId: 'n' })

function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), 'roam-launch-'))
  const instance = join(dataDir, 'roam')
  const valid = new Set<string>()
  const ended: string[] = []
  const receipts = new Map<string, { chat?: object }>()
  const endpoint = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const ticket = request.headers.get('authorization')?.slice('Bearer '.length) ?? ''
      const { pathname } = new URL(request.url)
      const chat = /^\/v1\/model-endpoint\/conversations(?:\/(.+))?$/.exec(pathname)
      if (chat) {
        if (!valid.has(ticket)) return new Response(null, { status: 403 })
        const body = (await request.json()) as { requestId?: string }
        const requestId = body.requestId ?? decodeURIComponent(chat[1] ?? '')
        const before = receipts.get(requestId)
        if (request.method === 'PUT' && !before?.chat) receipts.set(requestId, { chat: body })
        else if (!before) receipts.set(requestId, {})
        const { chat: known } = receipts.get(requestId) ?? {}
        const other = request.method === 'PUT' && JSON.stringify(known) !== JSON.stringify(body)
        return Response.json(known ? { chat: known } : {}, { status: other ? 409 : 200 })
      }
      if (request.method !== 'DELETE' || pathname !== '/v1/model-endpoint/tickets/current')
        return new Response(null, { status: 404 })
      ended.push(ticket)
      return new Response(null, { status: valid.delete(ticket) ? 204 : 401 })
    },
  })
  const world = {
    workspace: 'w' as string | undefined,
    signedIn: true,
    status: 200,
    lifetimeMs: 300_000,
    alias: 'standard',
    endpoint: `http://127.0.0.1:${endpoint.port}/v1/model-endpoint`,
    /** Why the server refused, when it says so. */
    error: undefined as string | undefined,
    before: async () => {},
  }
  const asked: string[] = []
  let changes = 0
  const create = () =>
    createRoamWorkspaceLaunch({
      dataDir,
      scope: () => (world.workspace ? at(world.workspace) : undefined),
      cloud: () =>
        world.signedIn
          ? async (method, path) => {
              asked.push(`${method} ${path}`)
              const ticket = `t${asked.length}`
              if (world.status === 200) valid.add(ticket)
              await world.before()
              return {
                status: world.status,
                body: {
                  ...(world.error ? { error: world.error } : {}),
                  ticket,
                  expiresAt: new Date(Date.now() + world.lifetimeMs).toISOString(),
                  alias: world.alias,
                  endpoint: world.endpoint,
                  maximumInputTokens: 1_000,
                  maximumOutputTokens: 100,
                },
              }
            }
          : undefined,
      changed: () => void (changes += 1),
      retryMs: 20,
    })
  const launch = create()
  cleanups.push(async () => {
    await launch.sync(false)
    await endpoint.stop(true)
    rmSync(dataDir, { recursive: true, force: true })
  })
  const file = join(dataDir, 'roam-ticket', 'ticket')
  const models = join(instance, 'models.json')
  const until = async (done: () => boolean) => {
    for (let tries = 0; tries < 500 && !done(); tries += 1) await Bun.sleep(5)
    expect(done()).toBe(true)
  }
  return {
    launch,
    create,
    world,
    asked,
    valid,
    ended,
    file,
    models,
    instance,
    dataDir,
    until,
    changes: () => changes,
  }
}

test('a workspace pays once the server gives a ticket, which only its owner can read', async () => {
  const f = setup()
  expect(f.launch.scope()).toBeUndefined()
  await f.launch.sync(true)
  expect(f.asked).toEqual(['POST /api/v1/workspaces/w/roam-spending/ticket'])
  expect(f.launch.scope()).toEqual(at('w'))
  expect(readFileSync(f.file, 'utf8')).toBe('t1')
  expect(statSync(f.file).mode & 0o777).toBe(0o600)
  expect(statSync(join(f.dataDir, 'roam-ticket')).mode & 0o777).toBe(0o700)

  f.launch.provide(f.instance, at('w'))
  const written = readFileSync(f.models, 'utf8')
  expect(written).not.toContain('t1')
  expect(JSON.parse(written).providers['adea-workspace']).toMatchObject({
    baseUrl: f.world.endpoint,
    models: [{ id: 'standard', contextWindow: 1_000, maxTokens: 100 }],
  })
  await f.launch.sync(true)
  expect(f.asked).toHaveLength(1)
})

test.each([
  ['stopping', (w: { workspace: string | undefined; signedIn: boolean }) => w, false],
  [
    'signing out',
    (w: { workspace: string | undefined; signedIn: boolean }) => {
      w.workspace = undefined
      w.signedIn = false
    },
    true,
  ],
  ['switching workspace', (w: { workspace: string | undefined }) => void (w.workspace = 'v'), true],
])('%s ends the ticket at the server too', async (_name, change, active) => {
  const f = setup()
  await f.launch.sync(true)
  f.launch.provide(f.instance, at('w'))
  change(f.world)
  const synced = f.launch.sync(active)
  // At once, before the server has answered anything.
  expect(existsSync(f.file)).toBe(false)
  expect(f.launch.scope()).toBeUndefined()
  await synced
  expect(f.ended).toEqual(['t1'])
  expect(f.valid.has('t1')).toBe(false)
  f.launch.provide(f.instance, undefined)
  expect(readFileSync(f.models, 'utf8')).not.toContain('adea-workspace')
  if (f.world.workspace === 'v') {
    expect(f.launch.scope()).toEqual(at('v'))
    expect(readFileSync(f.file, 'utf8')).toBe('t2')
  }
})

test('every renewed ticket that is still valid ends, not only the last', async () => {
  const f = setup()
  f.world.lifetimeMs = 2_200
  await f.launch.sync(true)
  await f.until(() => f.asked.length === 2 && readFileSync(f.file, 'utf8') === 't2')
  await f.launch.sync(false)
  expect(f.ended.toSorted()).toEqual(['t1', 't2'])
  expect(f.valid.size).toBe(0)
})

test('a ticket that arrives after a sign-out is ended and never written', async () => {
  const f = setup()
  const answer = Promise.withResolvers<void>()
  f.world.before = () => answer.promise
  const first = f.launch.sync(true)
  f.world.workspace = undefined
  const second = f.launch.sync(true)
  answer.resolve()
  await Promise.all([first, second])
  expect(f.launch.scope()).toBeUndefined()
  expect(existsSync(f.file)).toBe(false)
  expect(f.ended).toEqual(['t1'])
})

test('without a clear yes the workspace does not pay', async () => {
  for (const status of [401, 403, 404]) {
    const f = setup()
    f.world.status = status
    await f.launch.sync(true)
    expect(f.launch.scope()).toBeUndefined()
    await Bun.sleep(40)
    expect([f.asked.length, f.changes()]).toEqual([1, 0])
  }
  const signedOut = setup()
  signedOut.world.signedIn = false
  await signedOut.launch.sync(true)
  expect(signedOut.launch.scope()).toBeUndefined()

  // An address in the clear is refused before the ticket is sent anywhere.
  const clear = setup()
  clear.world.endpoint = 'http://192.0.2.1/v1/model-endpoint'
  await clear.launch.sync(true)
  expect(clear.launch.scope()).toBeUndefined()
  expect(existsSync(clear.file)).toBe(false)
})

test('a server that could not answer is asked again', async () => {
  const f = setup()
  f.world.status = 503
  await f.launch.sync(true)
  expect(f.launch.scope()).toBeUndefined()
  await f.until(() => f.changes() === 1)
  f.world.status = 200
  await f.launch.sync(true)
  expect(f.launch.scope()).toEqual(at('w'))
})

test('a refusal or another model while Roam runs ends what was paid', async () => {
  for (const change of [{ status: 403 }, { alias: 'other' }]) {
    const f = setup()
    f.world.lifetimeMs = 2_200
    await f.launch.sync(true)
    Object.assign(f.world, change)
    await f.until(() => f.changes() === 1)
    expect(f.launch.scope()).toBeUndefined()
    expect(existsSync(f.file)).toBe(false)
    await f.launch.sync(false)
    expect(f.valid.size).toBe(0)
  }
})

test('a workspace that pays but has nothing left is told from one that does not pay', async () => {
  const f = setup()
  const answers = async (status: number, error?: string) => {
    Object.assign(f.world, { status, error })
    await f.launch.sync(true)
    return f.launch.pays()
  }
  expect(await answers(404)).toBeUndefined()
  expect(await answers(403)).toBeUndefined()
  const left = f.changes()
  expect(await answers(403, 'workspace_spending_not_approved')).toBe('not_now')
  expect(f.launch.scope()).toBeUndefined()
  // It is asked again, and is known to pay until the server says otherwise.
  await f.until(() => f.changes() === left + 1)
  expect(f.launch.pays()).toBe('not_now')
  const answer = Promise.withResolvers<void>()
  f.world.before = () => answer.promise
  const next = answers(503)
  expect(f.launch.pays()).toBe('not_now')
  answer.resolve()
  expect(await next).toBe('unknown')
  f.world.workspace = 'v'
  expect(f.launch.pays()).toBeUndefined()
  f.world.workspace = 'w'
  expect(await answers(200)).toBeUndefined()
  expect(f.launch.scope()).toEqual(at('w'))
  await f.launch.sync(false)

  // Also when it runs out while Roam runs.
  const g = setup()
  g.world.lifetimeMs = 2_200
  await g.launch.sync(true)
  Object.assign(g.world, { status: 403, error: 'workspace_spending_not_approved' })
  await g.until(() => g.changes() >= 1)
  expect([g.launch.scope(), g.launch.pays()]).toEqual([undefined, 'not_now'])
  await g.launch.sync(false)
  expect(g.launch.pays()).toBeUndefined()
})

test('a start after a crash removes the ticket that was left behind', async () => {
  const f = setup()
  await f.launch.sync(true)
  expect(existsSync(f.file)).toBe(true)
  f.create()
  expect(existsSync(f.file)).toBe(false)
})

test('leaves Roam’s own file alone while no workspace pays', () => {
  const f = setup()
  f.launch.provide(f.instance, undefined)
  expect(existsSync(f.models)).toBe(false)
  f.launch.provide(f.dataDir, undefined)
  writeFileSync(join(f.dataDir, 'models.json'), '{ // mine\n}')
  f.launch.provide(f.dataDir, undefined)
  expect(readFileSync(join(f.dataDir, 'models.json'), 'utf8')).toBe('{ // mine\n}')
})

test('a new chat is on record before and after Roam makes it, and is made only once', async () => {
  const f = setup()
  await f.launch.sync(true)
  let made = 0
  let lost = false
  const asked: unknown[] = []
  /** What Roam itself made for each request of an ADEA conversation. */
  const turns = new Map<string, string>()
  const gone = new Set<string>()
  let providers = [
    { id: 'p1', name: 'mine', models: [{ id: 'other' }] },
    { id: 'p2', name: 'adea-workspace', paidBy: 'workspace', models: [{ id: 'standard' }] },
  ]
  const call = createPaidChat(f.launch, async (op, input) => {
    if (op === 'sessions.models') return { ok: { complete: true, providers } }
    const { model, requestId } = input as { model?: unknown; requestId: string }
    if (op === 'turns.create') {
      if (model !== undefined) return { error: { code: 'refused' } }
      if (!turns.has(requestId)) turns.set(requestId, `t${turns.size + 1}`)
      const session = turns.get(requestId)!
      return gone.has(session)
        ? { error: { code: 'not_found', reason: 'session_gone' } }
        : { ok: { session, conversation: '1' } }
    }
    if (op !== 'sessions.create') return { ok: op }
    asked.push(model)
    made += 1
    return lost
      ? { error: { code: 'unavailable' } }
      : { ok: { session: `s${made}`, conversation: '1' } }
  })
  const signal = new AbortController().signal
  expect(await call('sessions.list', {}, signal)).toEqual({ ok: 'sessions.list' })
  const first = { ok: { session: 's1', conversation: '1' } }
  expect(await call('sessions.create', { requestId: 'a/1' }, signal)).toEqual(first)
  expect(await call('sessions.create', { requestId: 'a/1' }, signal)).toEqual(first)
  expect(made).toBe(1)
  // Roam has no default model, so a chat that names none gets the workspace's.
  expect(asked).toEqual([{ provider: 'p2', model: 'standard', thinking: 'off' }])
  lost = true
  expect(await call('sessions.create', { requestId: 'b' }, signal)).toMatchObject({
    error: { code: 'unavailable' },
  })
  lost = false
  expect(await call('sessions.create', { requestId: 'b' }, signal)).toMatchObject({
    ok: { session: 's3' },
  })
  // The second of two that ran at once gets the chat of the first.
  expect(await f.launch.bindChat('b', { session: 's9', conversation: '1' })).toEqual({
    session: 's3',
    conversation: '1',
  })
  const chosen = { provider: 'p2', model: 'standard', thinking: 'low' }
  await call('sessions.create', { requestId: 'd', model: chosen }, signal)
  expect(asked.at(-1)).toEqual(chosen)

  // An ADEA conversation's chat is one for its request, and says so once somebody removed it.
  const turn = { ok: { session: 't1', conversation: '1' } }
  expect(await call('turns.create', { requestId: 'c/1' }, signal)).toEqual(turn)
  expect(await call('turns.create', { requestId: 'c/1' }, signal)).toEqual(turn)
  expect(await f.launch.openChat('c/1')).toEqual(turn.ok)
  gone.add('t1')
  expect(await call('turns.create', { requestId: 'c/1' }, signal)).toMatchObject({
    error: { reason: 'session_gone' },
  })
  expect(await call('turns.create', { requestId: 'c/1:1' }, signal)).toMatchObject({
    ok: { session: 't2' },
  })

  providers = []
  expect(await call('sessions.create', { requestId: 'e' }, signal)).toMatchObject({
    error: { code: 'unavailable' },
  })
  f.valid.clear()
  for (const op of ['sessions.create', 'turns.create'])
    expect(await call(op, { requestId: 'f' }, signal)).toEqual({
      error: { code: 'forbidden', reason: 'workspace_spend_unavailable' },
    })
  await f.launch.sync(false)
  expect(await call('sessions.create', {}, signal)).toMatchObject({ error: { code: 'forbidden' } })
  expect([made, turns.size]).toEqual([4, 2])
})
