import { expect, test } from 'bun:test'

import type { SimHostContract } from '../src/lib/sim-host-contract'
import { createSimHostWorker } from '../src/server/sim-host-worker'
import type { SimR2Object } from '../src/server/sim-r2-store'
import type { SimAuthorityBinding } from '../src/server/sim-worker-authority'
import {
  bufferSimAsset,
  readSimAssetWithDeadline,
  SIM_ASSET_MAX_BYTES,
  createSimWorkerComposition,
  SIM_NATIVE_SHELL_ORIGIN,
  type SimWorkerEnvironment,
  type SimWorkerStores,
} from '../src/server/sim-worker-composition'

// The composition turns a Worker environment into the service ports. These tests run it through
// the real Worker entry with in-memory stores and a fake bucket: no database, no R2, no network.
const ORIGIN = 'https://sim.example'
const PARENT = 'https://app.example'
const BRIDGE = 'bridge_nonce_123456789'
const NOW = 1_000_000
// The binding's shape only: the stores under test are the in-memory ones `openStores` returns.
const AUTHORITY: SimAuthorityBinding = {
  redeemAndSave: async () => ({ ok: false, reason: 'unknown' }),
  sessionContext: async () => null,
  allowlisted: async () => false,
  sessionLive: async () => false,
}
const CONTRACT: SimHostContract = {
  assetPrefix: '/assets/agent-sim/',
  entryFiles: {
    hq: 'engine.js',
    'room-designer': 'room-designer.js',
    'character-designer': 'character-designer.js',
  },
}

type World = {
  codes: Map<
    string,
    { workspaceId: string; surface: 'hq' | 'room-designer' | 'character-designer' }
  >
  sessions: Map<string, { workspaceId: string; surface: 'hq'; expiresAt: number }>
  granted: Set<string>
  opened: unknown[]
  closed: number[]
  asked: string[]
  allowlistFails: boolean
}

function world(): World {
  return {
    codes: new Map(),
    sessions: new Map(),
    granted: new Set(),
    opened: [],
    closed: [],
    asked: [],
    allowlistFails: false,
  }
}

function openStores(state: World) {
  return (authority: SimAuthorityBinding): SimWorkerStores => {
    state.opened.push(authority)
    return {
      store: {
        issue() {
          throw new Error('the hosted service never issues codes')
        },
        redeem: () => ({ ok: false as const, reason: 'unknown' as const }),
        redeemAndSave(code, _presented, _now, session) {
          const row = state.codes.get(code)
          if (!row) return { ok: false as const, reason: 'unknown' as const }
          state.codes.delete(code)
          state.sessions.set(session.value, {
            workspaceId: row.workspaceId,
            surface: 'hq',
            expiresAt: session.expiresAt,
          })
          return { ok: true as const, surface: row.surface }
        },
      },
      sessions: async (value) => state.sessions.get(value) ?? null,
      allowlist: async ({ workspaceId, surface }) => {
        if (state.allowlistFails) throw new Error('allowlist database down')
        return state.granted.has(`${workspaceId}:${surface}`)
      },
      withSessionAsset: async (_value, _scope, read) => read(),
      close: () => {
        state.closed.push(state.closed.length + 1)
      },
    }
  }
}

function environment(state: World, override: Partial<SimWorkerEnvironment> = {}) {
  const objects: Record<string, SimR2Object> = {
    'rehearsal/run-1/engine.js': { body: new Response('engine').body, httpMetadata: {} },
    'packages/characters/assets/x.txt': { body: new Response('withheld').body },
    'rehearsal/run-1/models/foliage/trees/mansion-tree-2.glb': {
      body: new Response('purchased model').body,
      httpMetadata: { contentType: 'model/gltf-binary' },
    },
    'rehearsal/run-1/models/backgrounds/background_seasons_3.jpg': {
      body: new Response('unknown source').body,
    },
  }
  const bucket = {
    async get(key: string) {
      state.asked.push(key)
      return objects[key] ?? null
    },
  }
  return {
    SIM_AUTHORITY: AUTHORITY,
    SIM_EXPORT: bucket,
    SIM_EXPORT_PREFIX: 'rehearsal/run-1',
    SIM_ORIGIN: ORIGIN,
    SIM_PARENT_ORIGINS: PARENT,
    ...override,
  } satisfies SimWorkerEnvironment
}

function worker(state: World, frameScript = '// public bootstrap') {
  return createSimHostWorker<SimWorkerEnvironment>(
    createSimWorkerComposition({
      contract: CONTRACT,
      frameScript,
      openStores: openStores(state),
      now: () => NOW,
    })
  )
}

async function launch(
  instance: ReturnType<typeof worker>,
  env: SimWorkerEnvironment,
  state: World,
  workspaceId = 'workspace-one'
) {
  // The launch contract wants a long opaque code.
  const code = `code-${state.codes.size}-`.padEnd(40, 'x')
  state.codes.set(code, { workspaceId, surface: 'hq' })
  const response = await instance.fetch(
    new Request(`${ORIGIN}/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: JSON.stringify({ schemaVersion: 1, code, bridgeId: BRIDGE }),
    }),
    env
  )
  const cookie = response.headers.get('set-cookie')?.split(';')[0]
  return { response, cookie }
}

const asset = (cookie: string, path = 'engine.js') =>
  new Request(`${ORIGIN}/assets/agent-sim/${path}`, { headers: { cookie } })

test('a granted workspace redeems a code and reads the engine through the bucket', async () => {
  const state = world()
  state.granted.add('workspace-one:hq')
  const env = environment(state)
  const instance = worker(state)
  const { cookie } = await launch(instance, env, state)
  expect(cookie).toBeTruthy()

  const response = await instance.fetch(asset(cookie!), env)
  expect(response.status).toBe(200)
  expect(await response.text()).toBe('engine')
  expect(response.headers.get('content-type')).toBe('text/javascript')
  expect(response.headers.get('cache-control')).toBe('private, no-store')
  expect(state.asked).toEqual(['rehearsal/run-1/engine.js'])
})

test('a workspace with no grant is refused and the bucket is never asked', async () => {
  const state = world()
  const env = environment(state)
  const instance = worker(state)
  const { cookie } = await launch(instance, env, state)
  expect(cookie).toBeTruthy()
  const response = await instance.fetch(asset(cookie!), env)
  expect(response.status).toBe(403)
  expect(state.asked).toEqual([])
})

test('a failing allowlist serves nothing and never reads the bucket', async () => {
  const state = world()
  state.granted.add('workspace-one:hq')
  const env = environment(state)
  const instance = worker(state)
  const { cookie } = await launch(instance, env, state)
  state.allowlistFails = true
  const response = await instance.fetch(asset(cookie!), env)
  expect(response.status).toBeGreaterThanOrEqual(500)
  expect(state.asked).toEqual([])
  state.allowlistFails = false
  expect((await instance.fetch(asset(cookie!), env)).status).toBe(200)
})

test('a withheld third-party pack is never read, even for a granted workspace', async () => {
  const state = world()
  state.granted.add('workspace-one:hq')
  const env = environment(state)
  const instance = worker(state)
  const { cookie } = await launch(instance, env, state)
  const response = await instance.fetch(asset(cookie!, 'packages/characters/assets/x.txt'), env)
  expect(response.status).toBe(404)
  expect(state.asked).toEqual([])
})

test('a purchased model is served only inside the product, to a signed-in session', async () => {
  const state = world()
  state.granted.add('workspace-one:hq')
  const env = environment(state)
  const instance = worker(state)
  const path = 'models/foliage/trees/mansion-tree-2.glb'

  // No session: refused before storage is asked, and nothing hands out a URL instead.
  const anonymous = await instance.fetch(new Request(`${ORIGIN}/assets/agent-sim/${path}`), env)
  expect(anonymous.status).toBe(401)
  expect(anonymous.headers.get('location')).toBeNull()
  expect(anonymous.headers.get('cache-control')).toBe('private, no-store')
  expect(state.asked).toEqual([])

  // A signed-in, entitled session reads it, and no shared cache may keep a copy.
  const { cookie } = await launch(instance, env, state)
  const response = await instance.fetch(asset(cookie!, path), env)
  expect(response.status).toBe(200)
  expect(await response.text()).toBe('purchased model')
  expect(response.headers.get('cache-control')).toBe('private, no-store')
  expect(response.headers.get('location')).toBeNull()
  expect(state.asked).toEqual([`rehearsal/run-1/${path}`])
})

test('the model tree has no listing, even for a signed-in session', async () => {
  const state = world()
  state.granted.add('workspace-one:hq')
  const env = environment(state)
  const instance = worker(state)
  const { cookie } = await launch(instance, env, state)
  for (const path of ['', 'models', 'models/', 'models/foliage/', 'models/foliage/trees/']) {
    const response = await instance.fetch(asset(cookie!, path), env)
    expect(response.status).toBe(404)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
  }
  expect(state.asked.filter((key) => key.endsWith('/'))).toEqual([])
})

test('a horizon photo of unknown source is never read, even for a granted workspace', async () => {
  const state = world()
  state.granted.add('workspace-one:hq')
  const env = environment(state)
  const instance = worker(state)
  const { cookie } = await launch(instance, env, state)
  const response = await instance.fetch(
    asset(cookie!, 'models/backgrounds/background_seasons_3.jpg'),
    env
  )
  expect(response.status).toBe(404)
  expect(state.asked).toEqual([])
})

test('the stores are opened per request over the authority binding, and closed after each answer', async () => {
  const state = world()
  state.granted.add('workspace-one:hq')
  const env = environment(state)
  const instance = worker(state)
  const { cookie } = await launch(instance, env, state)
  await instance.fetch(asset(cookie!), env)
  await instance.fetch(new Request(`${ORIGIN}/frame`), env)
  expect(state.opened).toEqual([AUTHORITY, AUTHORITY, AUTHORITY])
  expect(state.closed).toEqual([1, 2, 3])
})

test('the frame script route serves exactly the supplied public bootstrap and nothing private', async () => {
  const state = world()
  const env = environment(state)
  const bootstrap = '// the bootstrap bundle'
  const response = await worker(state, bootstrap).fetch(new Request(`${ORIGIN}/frame.js`), env)
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toBe('text/javascript')
  expect(await response.text()).toBe(bootstrap)
  expect(state.asked).toEqual([])
  // A different bundle is served as given, so the body comes from the supplied script and nothing else.
  const other = await worker(state, '// another bundle').fetch(
    new Request(`${ORIGIN}/frame.js`),
    env
  )
  expect(await other.text()).toBe('// another bundle')
  expect(state.asked).toEqual([])
})

const BROKEN: Record<string, (state: World) => Partial<SimWorkerEnvironment>> = {
  'no authority binding': () => ({ SIM_AUTHORITY: undefined }),
  'a null authority binding': () => ({ SIM_AUTHORITY: null }),
  'a database binding in place of the authority': () => ({
    SIM_AUTHORITY: { connectionString: 'postgresql://sim_host:secret@db.invalid/sim' },
  }),
  'an authority missing a method': () => ({
    SIM_AUTHORITY: { ...AUTHORITY, sessionLive: undefined },
  }),
  'no bucket binding': () => ({ SIM_EXPORT: undefined }),
  'a bucket without get': () => ({ SIM_EXPORT: {} as never }),
  'no export prefix': () => ({ SIM_EXPORT_PREFIX: undefined }),
  'a traversal prefix': () => ({ SIM_EXPORT_PREFIX: 'rehearsal/../other' }),
  'an encoded prefix': () => ({ SIM_EXPORT_PREFIX: 'rehearsal/%2fother' }),
  'a trailing slash prefix': () => ({ SIM_EXPORT_PREFIX: 'rehearsal/' }),
  'no origin': () => ({ SIM_ORIGIN: undefined }),
  'a blank origin': () => ({ SIM_ORIGIN: '  ' }),
  'no parent origins': () => ({ SIM_PARENT_ORIGINS: undefined }),
  'an empty parent origin in the list': () => ({ SIM_PARENT_ORIGINS: `${PARENT},` }),
  'a malformed location': () => ({ SIM_EXPORT_LOCATION: 'https://bucket.example/path' }),
  'a non-string location': () => ({ SIM_EXPORT_LOCATION: 3 }),
  'a parent origin equal to the frame origin': () => ({ SIM_PARENT_ORIGINS: ORIGIN }),
  'a plain http frame origin': () => ({ SIM_ORIGIN: 'http://sim.example' }),
  'a loopback http frame origin': () => ({
    SIM_ORIGIN: 'http://127.0.0.1:8799',
    SIM_PARENT_ORIGINS: 'http://localhost:3000',
  }),
}

for (const [name, change] of Object.entries(BROKEN)) {
  test(`${name} answers not configured and opens no store`, async () => {
    const state = world()
    const env = { ...environment(state), ...change(state) }
    const response = await worker(state).fetch(new Request(`${ORIGIN}/frame`), env)
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: 'not_configured' })
    expect(state.opened).toEqual([])
    expect(state.asked).toEqual([])
  })
}

test('an environment that is not an object answers not configured', async () => {
  const state = world()
  const instance = worker(state)
  for (const env of [null, undefined, 'text']) {
    const response = await instance.fetch(new Request(`${ORIGIN}/frame`), env as never)
    expect(response.status).toBe(503)
  }
  expect(state.opened).toEqual([])
})

test('a store that cannot be opened answers not configured without leaking the reason', async () => {
  const state = world()
  const instance = createSimHostWorker<SimWorkerEnvironment>(
    createSimWorkerComposition({
      contract: CONTRACT,
      frameScript: '// bootstrap',
      openStores: () => {
        throw new Error('postgresql://sim_host:secret@db.invalid refused')
      },
    })
  )
  const response = await instance.fetch(new Request(`${ORIGIN}/frame`), environment(state))
  expect(response.status).toBe(503)
  expect(JSON.stringify(await response.json())).not.toContain('secret')
})

test('a non-default location name is used and the default is a plain name', async () => {
  const state = world()
  state.granted.add('workspace-one:hq')
  const env = environment(state, { SIM_EXPORT_LOCATION: 'rehearsal-export' })
  const instance = worker(state)
  const { cookie } = await launch(instance, env, state)
  expect((await instance.fetch(asset(cookie!), env)).status).toBe(200)
})

test('the factory refuses an unusable contract, frame script or store opener at startup', () => {
  const base = { contract: CONTRACT, frameScript: '// bootstrap', openStores: openStores(world()) }
  expect(() => createSimWorkerComposition(base)).not.toThrow()
  expect(() => createSimWorkerComposition({ ...base, contract: undefined as never })).toThrow(
    'contract'
  )
  expect(() =>
    createSimWorkerComposition({
      ...base,
      contract: { ...CONTRACT, assetPrefix: 'assets/agent-sim' },
    })
  ).toThrow('contract')
  expect(() =>
    createSimWorkerComposition({
      ...base,
      contract: {
        ...CONTRACT,
        entryFiles: { ...CONTRACT.entryFiles, 'room-designer': 'engine.js' },
      },
    })
  ).toThrow('contract')
  expect(() => createSimWorkerComposition({ ...base, frameScript: '' })).toThrow('frame script')
  expect(() => createSimWorkerComposition({ ...base, frameScript: 5 as never })).toThrow(
    'frame script'
  )
  expect(() => createSimWorkerComposition({ ...base, openStores: undefined as never })).toThrow(
    'stores'
  )
})

test('buffered private assets preserve bytes and MIME and reject oversized or failed streams', async () => {
  const buffered = await bufferSimAsset({
    body: new Response('engine').body!,
    contentType: 'text/javascript',
  })
  expect(buffered.contentType).toBe('text/javascript')
  expect(await new Response(buffered.body).text()).toBe('engine')
  await expect(
    bufferSimAsset({ body: new Uint8Array(SIM_ASSET_MAX_BYTES + 1), contentType: 'x' })
  ).rejects.toThrow('size limit')
  const failed = new ReadableStream({
    pull(controller) {
      controller.error(new Error('read failed'))
    },
  })
  await expect(bufferSimAsset({ body: failed, contentType: 'x' })).rejects.toThrow('read failed')
})

test('a late bucket lookup is discarded and cancelled after its deadline', async () => {
  let resolve!: (asset: { body: ReadableStream; contentType: string }) => void
  let cancelled = false
  const lookup = new Promise<{ body: ReadableStream; contentType: string }>((r) => {
    resolve = r
  })
  const reading = readSimAssetWithDeadline(() => lookup, 10)
  await expect(reading).rejects.toThrow('timed out')
  resolve({
    body: new ReadableStream({
      cancel() {
        cancelled = true
      },
    }),
    contentType: 'text/plain',
  })
  await Bun.sleep(0)
  expect(cancelled).toBe(true)
})

test('the packaged desktop shell origin is accepted only as one exact explicit parent', async () => {
  const state = world()
  const env = environment(state, {
    SIM_PARENT_ORIGINS: `${PARENT},${SIM_NATIVE_SHELL_ORIGIN}`,
    SIM_NATIVE_SHELL_ORIGIN,
  })
  const response = await worker(state).fetch(new Request(`${ORIGIN}/configuration`), env)
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({
    parentOrigins: [PARENT, SIM_NATIVE_SHELL_ORIGIN],
    allowLoopbackHttp: true,
  })
  expect(response.headers.get('content-security-policy')).toContain(
    `frame-ancestors ${PARENT} ${SIM_NATIVE_SHELL_ORIGIN}`
  )
})

test('desktop loopback trust fails closed without the exact binding and origin pair', async () => {
  const invalid = [
    { SIM_PARENT_ORIGINS: `${PARENT},${SIM_NATIVE_SHELL_ORIGIN}` },
    {
      SIM_PARENT_ORIGINS: `${PARENT},http://localhost:4789`,
      SIM_NATIVE_SHELL_ORIGIN: 'http://localhost:4789',
    },
    {
      SIM_PARENT_ORIGINS: `${PARENT},http://127.0.0.1:3000`,
      SIM_NATIVE_SHELL_ORIGIN,
    },
    {
      SIM_PARENT_ORIGINS: PARENT,
      SIM_NATIVE_SHELL_ORIGIN,
    },
  ] as const

  for (const override of invalid) {
    const state = world()
    const response = await worker(state).fetch(
      new Request(`${ORIGIN}/configuration`),
      environment(state, override)
    )
    expect(response.status).toBe(503)
    expect(state.opened).toEqual([])
  }
})
