import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

import type { SimHostContract } from '../src/lib/sim-host-contract'
import { createSimAuthority, type SimAuthorityDatabaseAdapters } from '../src/server/sim-authority'
import { createSimHostWorker } from '../src/server/sim-host-worker'
import type { SimR2Object } from '../src/server/sim-r2-store'
import {
  isSimAuthorityBinding,
  openSimAuthorityStores,
  type SimAuthorityBinding,
} from '../src/server/sim-worker-authority'
import {
  createSimWorkerComposition,
  type SimWorkerEnvironment,
} from '../src/server/sim-worker-composition'

const ORIGIN = 'https://sim.example'
const PARENT = 'https://app.example'
const BRIDGE = 'bridge_nonce_123456789'
const CODE = 'c'.repeat(40)
const SESSION = 's'.repeat(43)
const SCOPE = { workspaceId: 'workspace-one', surface: 'hq' } as const
const AUTHORITY_METHODS = ['allowlisted', 'redeemAndSave', 'sessionContext', 'sessionLive']
const CONTRACT: SimHostContract = {
  assetPrefix: '/assets/agent-sim/',
  entryFiles: {
    hq: 'engine.js',
    'room-designer': 'room-designer.js',
    'character-designer': 'character-designer.js',
  },
}

type Call = [string, ...unknown[]]

function recordingAdapters(calls: Call[], live = true): SimAuthorityDatabaseAdapters {
  return {
    createSimRedemptionStore: () =>
      ({
        redeemAndSave: async (...args: unknown[]) => {
          calls.push(['redeemAndSave', ...args])
          return { ok: true, surface: 'hq' }
        },
      }) as never,
    createSimSessionLookup: () =>
      (async (value: string) => {
        calls.push(['sessionContext', value])
        return { ...SCOPE, expiresAt: 9, userId: 'user-private' }
      }) as never,
    createSimAllowlistLookup: () =>
      (async (scope: unknown) => {
        calls.push(['allowlisted', scope])
        return true
      }) as never,
    withSimSessionAsset: (async (
      _db: unknown,
      value: string,
      workspaceId: string,
      surface: string,
      read: () => Promise<unknown>
    ) => {
      calls.push(['sessionLive', value, workspaceId, surface])
      return live ? read() : null
    }) as never,
  }
}

const authority = (calls: Call[], live = true) =>
  createSimAuthority({} as never, recordingAdapters(calls, live))

test('the authority passes well-formed arguments to the database paths', async () => {
  const calls: Call[] = []
  const subject = authority(calls)
  const presented = { bridgeId: BRIDGE, origin: ORIGIN }
  const saved = { value: SESSION, expiresAt: 5 }
  expect(await subject.redeemAndSave(CODE, presented, 1, saved)).toEqual({
    ok: true,
    surface: 'hq',
  })
  // The session context carries the scope and expiry, never the account behind it.
  expect(await subject.sessionContext(SESSION)).toEqual({ ...SCOPE, expiresAt: 9 })
  expect(await subject.allowlisted(SCOPE)).toBe(true)
  expect(await subject.sessionLive(SESSION, SCOPE)).toBe(true)
  expect(calls).toEqual([
    ['redeemAndSave', CODE, presented, 1, saved],
    ['sessionContext', SESSION],
    ['allowlisted', SCOPE],
    ['sessionLive', SESSION, 'workspace-one', 'hq'],
  ])
})

test('a session the database no longer admits is not live', async () => {
  expect(await authority([], false).sessionLive(SESSION, SCOPE)).toBe(false)
})

const MALFORMED_PRESENTATIONS: unknown[] = [
  null,
  'text',
  { bridgeId: 'short', origin: ORIGIN },
  { bridgeId: BRIDGE, origin: `${ORIGIN}/path` },
  { bridgeId: BRIDGE, origin: 'not a url' },
  { bridgeId: BRIDGE, origin: `https://${'a'.repeat(260)}.example` },
  { bridgeId: BRIDGE },
]
const MALFORMED_SESSIONS: unknown[] = [
  null,
  { value: 'short', expiresAt: 1 },
  { value: SESSION, expiresAt: Number.NaN },
  { value: SESSION, expiresAt: '1' },
]
const MALFORMED_SCOPES: unknown[] = [
  null,
  { workspaceId: 'workspace-one', surface: 'admin' },
  { workspaceId: '', surface: 'hq' },
  { workspaceId: 'a/b', surface: 'hq' },
  { workspaceId: 'w'.repeat(129), surface: 'hq' },
]

test('malformed arguments never reach the database', async () => {
  const calls: Call[] = []
  const subject = authority(calls)
  const presented = { bridgeId: BRIDGE, origin: ORIGIN }
  const saved = { value: SESSION, expiresAt: 5 }
  for (const code of [undefined, 7, 'short', `${'c'.repeat(39)}!`]) {
    expect(await subject.redeemAndSave(code, presented, 1, saved)).toEqual({
      ok: false,
      reason: 'unknown',
    })
  }
  for (const where of MALFORMED_PRESENTATIONS) {
    expect((await subject.redeemAndSave(CODE, where, 1, saved)).ok).toBe(false)
  }
  for (const next of MALFORMED_SESSIONS) {
    expect((await subject.redeemAndSave(CODE, presented, 1, next)).ok).toBe(false)
  }
  for (const at of [undefined, '1', Number.POSITIVE_INFINITY]) {
    expect((await subject.redeemAndSave(CODE, presented, at, saved)).ok).toBe(false)
  }
  for (const value of [undefined, 7, 'short', `${SESSION}!`]) {
    expect(await subject.sessionContext(value)).toBeNull()
    expect(await subject.sessionLive(value, SCOPE)).toBe(false)
  }
  for (const scope of MALFORMED_SCOPES) {
    expect(await subject.allowlisted(scope)).toBe(false)
    expect(await subject.sessionLive(SESSION, scope)).toBe(false)
  }
  expect(calls).toEqual([])
})

function fakeBinding(live: boolean[]): SimAuthorityBinding & { asked: number } {
  const binding = {
    asked: 0,
    redeemAndSave: async () => ({ ok: false as const, reason: 'unknown' as const }),
    sessionContext: async () => null,
    allowlisted: async () => false,
    sessionLive: async () => {
      const answer = live[binding.asked] ?? false
      binding.asked += 1
      return answer
    },
  }
  return binding
}

const ASSET = { body: new Uint8Array([1]), contentType: 'text/javascript' } as never

test('a private read is served only when the session is live before and after it', async () => {
  const both = fakeBinding([true, true])
  expect(
    await openSimAuthorityStores(both).withSessionAsset(SESSION, SCOPE, async () => ASSET)
  ).toBe(ASSET)
  expect(both.asked).toBe(2)
})

test('a session that is not live is refused before the bucket is read', async () => {
  let reads = 0
  const binding = fakeBinding([false, true])
  const result = await openSimAuthorityStores(binding).withSessionAsset(
    SESSION,
    SCOPE,
    async () => {
      reads += 1
      return ASSET
    }
  )
  expect(result).toBeNull()
  expect(reads).toBe(0)
  expect(binding.asked).toBe(1)
})

test('a revocation that commits during the read refuses the bytes already read', async () => {
  let reads = 0
  const binding = fakeBinding([true, false])
  const result = await openSimAuthorityStores(binding).withSessionAsset(
    SESSION,
    SCOPE,
    async () => {
      reads += 1
      return ASSET
    }
  )
  expect(result).toBeNull()
  expect(reads).toBe(1)
})

test('the hosted stores never issue or redeem a code without its session', () => {
  const stores = openSimAuthorityStores(fakeBinding([]))
  expect(() => stores.store.issue({} as never)).toThrow()
  expect(() => stores.store.redeem('code', {} as never, 1)).toThrow()
})

test('only an object with every authority method is accepted as the binding', () => {
  expect(isSimAuthorityBinding(fakeBinding([]))).toBe(true)
  expect(isSimAuthorityBinding({ connectionString: 'postgresql://x' })).toBe(false)
  expect(isSimAuthorityBinding({ ...fakeBinding([]), allowlisted: true })).toBe(false)
  expect(isSimAuthorityBinding(null)).toBe(false)
})

/**
 * A binding that records every member the frame Worker touches. A minting or revoking member, or
 * any member outside the authority's four, would be recorded here if a public route reached it.
 */
function recordingBinding(touched: Set<string>) {
  const sessions = new Map<string, number>()
  const target: Record<string, unknown> = {
    redeemAndSave: async (
      code: string,
      _presented: unknown,
      _now: number,
      session: { value: string; expiresAt: number }
    ) => {
      if (code !== CODE) return { ok: false, reason: 'unknown' }
      sessions.set(session.value, session.expiresAt)
      return { ok: true, surface: 'hq' }
    },
    sessionContext: async (value: string) =>
      sessions.has(value) ? { ...SCOPE, expiresAt: sessions.get(value) } : null,
    allowlisted: async () => true,
    sessionLive: async (value: string) => sessions.has(value),
  }
  return new Proxy(target, {
    get(object, name) {
      if (typeof name === 'string') touched.add(name)
      // A real RPC stub answers any member name with a callable, so refusal has to come from the
      // Worker never asking for one.
      return object[name as string] ?? (async () => ({ ok: true }))
    },
  })
}

const PROBES: [string, string][] = [
  ['GET', '/'],
  ['GET', '/frame'],
  ['GET', '/frame.js'],
  ['GET', '/frame.css'],
  ['POST', '/session'],
  ['DELETE', '/session'],
  ['PUT', '/session'],
  ['GET', '/session'],
  ['POST', '/api/sim/launch'],
  ['POST', '/launch'],
  ['POST', '/mint'],
  ['POST', '/issue'],
  ['POST', '/revoke'],
  ['DELETE', '/revoke'],
  ['POST', '/authority/redeemAndSave'],
  ['POST', '/sessionLive'],
  ['GET', '/assets/agent-sim/engine.js'],
  ['POST', '/assets/agent-sim/engine.js'],
  ['GET', '/assets/agent-sim/../../revoke'],
  ['GET', '/rpc'],
  ['POST', '/__rpc'],
]

test('no public route on the frame Worker reaches a minting or revoking authority member', async () => {
  const touched = new Set<string>()
  const objects: Record<string, SimR2Object> = {
    'run/engine.js': { body: new Response('engine').body, httpMetadata: {} },
  }
  const env: SimWorkerEnvironment = {
    SIM_AUTHORITY: recordingBinding(touched),
    SIM_EXPORT: { get: async (key: string) => objects[key] ?? null },
    SIM_EXPORT_PREFIX: 'run',
    SIM_ORIGIN: ORIGIN,
    SIM_PARENT_ORIGINS: PARENT,
  }
  const instance = createSimHostWorker<SimWorkerEnvironment>(
    createSimWorkerComposition({
      contract: CONTRACT,
      frameScript: '// bootstrap',
      openStores: openSimAuthorityStores,
    })
  )
  const launched = await instance.fetch(
    new Request(`${ORIGIN}/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: JSON.stringify({ schemaVersion: 1, code: CODE, bridgeId: BRIDGE }),
    }),
    env
  )
  const cookie = launched.headers.get('set-cookie')?.split(';')[0] ?? ''
  expect(cookie).toBeTruthy()
  const engine = await instance.fetch(
    new Request(`${ORIGIN}/assets/agent-sim/engine.js`, { headers: { cookie } }),
    env
  )
  expect(await engine.text()).toBe('engine')

  for (const [method, path] of PROBES) {
    for (const headers of [{}, { cookie, origin: ORIGIN, 'content-type': 'application/json' }]) {
      const body = method === 'GET' ? undefined : JSON.stringify({ code: CODE, session: SESSION })
      await instance.fetch(new Request(`${ORIGIN}${path}`, { method, headers, body }), env)
    }
  }
  expect([...touched].toSorted()).toEqual(AUTHORITY_METHODS)
})

test('the app entrypoint exposes the four authority methods over RPC and no fetch handler', () => {
  // Run in its own process: the module mocks it needs would otherwise leak into later test files.
  const result = spawnSync(
    process.execPath,
    ['test', './apps/web/test/sim-authority-entrypoint.fixture.ts'],
    { cwd: resolve(import.meta.dir, '../../..'), encoding: 'utf8' }
  )
  expect(result.status).toBe(0, result.stdout + result.stderr)
  expect(result.stdout + result.stderr).toContain('1 pass')
})
