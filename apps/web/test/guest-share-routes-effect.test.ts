// Guest links (#409) through their real route modules and the Effect request boundary: the owner's
// writes refuse another origin before the session is read, a temporary session and a person who
// cannot write the conversation make no link, and the guest routes draw from a per-address budget
// before any database read. The store, the principal and the authorization seams are replaced.
import { withNativeAuthorityPorts } from './helpers/native-authority-ports'
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { Effect } from 'effect'

import { requestDatabaseLayer } from '../src/server/effect/database'

const WORKSPACE_ID = '00000000-0000-4000-8000-0000000000aa'
const CHANNEL_ID = '00000000-0000-4000-8000-0000000000c1'
const SHARE_ID = '00000000-0000-4000-8000-0000000000d1'
const SECRET = 'A'.repeat(43)

mock.module('server-only', () => ({}))
mock.module('@tanstack/solid-router', () => ({
  createFileRoute: (path: string) => (options: unknown) => ({ path, options }),
  useNavigate: () => () => undefined,
  useRouter: () => ({}),
  useSearch: () => ({}),
}))

const calls: string[] = []
let principalMode: 'user' | 'temporary' = 'user'
let writeAllowed = true

const share = {
  id: SHARE_ID,
  workspaceId: WORKSPACE_ID,
  channelId: CHANNEL_ID,
  allowFeedback: false,
  expiresAt: new Date('2031-01-01T00:00:00Z'),
  revokedAt: null,
  firstOpenedAt: null,
  lastOpenedAt: null,
  openCount: 0,
  bound: false,
  createdAt: new Date('2030-12-31T00:00:00Z'),
}

const actualDb = await import('@adea-ai/db')
mock.module('@adea-ai/db', () => ({
  ...actualDb,
  createGuestShare: async () => {
    calls.push('createGuestShare')
    return share
  },
  openGuestShare: async () => {
    calls.push('openGuestShare')
    return { status: 'missing' }
  },
  registerExternalAgentOAuthClient: async (input: unknown) => {
    calls.push('registerExternalAgentOAuthClient')
    return input
  },
}))

mock.module('../src/server/database', () => ({
  provideRequestDatabase: <A, E, R>(program: Effect.Effect<A, E, R>) =>
    Effect.provide(
      program,
      requestDatabaseLayer(() => ({ label: 'application-database' }) as never)
    ),
}))

const actualPrincipal = await import('../src/server/workspace-principal')
mock.module(
  '../src/server/workspace-principal',
  withNativeAuthorityPorts(() => ({
    ...actualPrincipal,
    resolveWorkspacePrincipal: async () => {
      calls.push('resolveWorkspacePrincipal')
      return {
        clearTemporaryCredential: false,
        principal: { kind: 'user', userId: 'user-1' },
        sessionRotated: false,
        temporary: principalMode === 'temporary',
      }
    },
  }))
)

const actualAuthorization = await import('../src/server/workspace-authorization')
mock.module(
  '../src/server/workspace-authorization',
  withNativeAuthorityPorts(() => ({
    ...actualAuthorization,
    authorizeConversationWrite: async (
      _principal: unknown,
      workspaceId: string,
      target: Record<string, string>
    ) => {
      calls.push(`authorizeConversationWrite:${workspaceId}:${target.channelId}`)
      return writeAllowed
    },
  }))
)

const { captureWorkerBindings } = await import('../src/server/worker-bindings')

type Handler = (context: { request: Request; params: Record<string, string> }) => Promise<Response>
const load = async (path: string) =>
  (await import(path)).Route.options.server.handlers as Record<string, Handler>
const sharesRoute = await load(
  '../src/start/routes/api/v1/workspaces/$workspaceId/channels/$channelId/guest-shares'
)
const openRoute = await load('../src/start/routes/api/guest-shares/open')
const registerRoute = await load('../src/start/routes/api/oauth/external-agents/register')

const previous = process.env.ADEA_GUEST_SHARES
beforeAll(() => {
  process.env.ADEA_GUEST_SHARES = 'enabled'
})
afterAll(() => {
  if (previous === undefined) delete process.env.ADEA_GUEST_SHARES
  else process.env.ADEA_GUEST_SHARES = previous
  captureWorkerBindings({})
})
beforeEach(() => {
  calls.length = 0
  principalMode = 'user'
  writeAllowed = true
  captureWorkerBindings({})
})

const create = (headers: Record<string, string> = {}) =>
  sharesRoute.POST!({
    request: new Request(
      `https://octy.test/api/v1/workspaces/${WORKSPACE_ID}/channels/${CHANNEL_ID}/guest-shares`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://octy.test', ...headers },
        body: JSON.stringify({ sealed: 'c2VhbGVk', lifetime: '1h' }),
      }
    ),
    params: { workspaceId: WORKSPACE_ID, channelId: CHANNEL_ID },
  })

const open = (address = '203.0.113.7') =>
  openRoute.POST!({
    request: new Request('https://octy.test/api/guest-shares/open', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': address },
      body: JSON.stringify({ shareId: SHARE_ID, token: SECRET, binding: SECRET }),
    }),
    params: {},
  })

describe('guest link routes', () => {
  test('the owner makes a link only after the conversation write check', async () => {
    const response = await create()
    expect(response.status).toBe(201)
    expect(calls).toEqual([
      'resolveWorkspacePrincipal',
      `authorizeConversationWrite:${WORKSPACE_ID}:${CHANNEL_ID}`,
      'createGuestShare',
    ])
  })

  test('someone who cannot write the conversation makes nothing', async () => {
    writeAllowed = false
    const response = await create()
    expect(response.status).toBe(404)
    expect(calls).not.toContain('createGuestShare')
  })

  test('a temporary session is refused before the write check', async () => {
    principalMode = 'temporary'
    const response = await create()
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ code: 'guest_share_account_required' })
    expect(calls).toEqual(['resolveWorkspacePrincipal'])
  })

  test('another site’s request is refused before the session is read', async () => {
    expect((await create({ origin: 'https://evil.test' })).status).toBe(403)
    expect((await create({ 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    expect((await create({ 'content-type': 'text/plain' })).status).toBe(415)
    expect(calls).toEqual([])
  })

  test('the guest routes draw from the address’s budget before any read', async () => {
    let allowed = true
    const keys: string[] = []
    captureWorkerBindings({
      GUEST_SHARE_LIMITER: {
        limit: async ({ key }: { key: string }) => {
          keys.push(key)
          return { success: allowed }
        },
      },
    })
    expect((await open()).status).toBe(404)
    expect(calls).toEqual(['openGuestShare'])
    allowed = false
    const limited = await open()
    expect(limited.status).toBe(429)
    expect(limited.headers.get('retry-after')).toBe('60')
    expect(calls).toEqual(['openGuestShare'])
    // The address itself never reaches the limiter, only a digest of it.
    expect(keys.every((key) => /^[0-9a-f]{32}$/.test(key) && !key.includes('203'))).toBe(true)
  })

  test('without the binding, or when it fails, this isolate still counts', async () => {
    captureWorkerBindings({
      GUEST_SHARE_LIMITER: {
        limit: async () => {
          throw new Error('limiter down')
        },
      },
    })
    const statuses: number[] = []
    for (let index = 0; index < 31; index += 1) statuses.push((await open('198.51.100.9')).status)
    expect(statuses.filter((status) => status === 404)).toHaveLength(30)
    expect(statuses.at(-1)).toBe(429)
    // Another address has its own budget.
    expect((await open('198.51.100.10')).status).toBe(404)
  })

  test('every address in one IPv6 /64 draws from the same budget', async () => {
    const statuses: number[] = []
    for (let index = 0; index < 30; index += 1)
      statuses.push((await open(`2001:db8:7:9::${(index + 1).toString(16)}`)).status)
    expect(statuses.every((status) => status === 404)).toBe(true)
    expect((await open('2001:db8:7:9:ffff:ffff:ffff:ffff')).status).toBe(429)
    // The next /64 is someone else.
    expect((await open('2001:db8:7:a::1')).status).toBe(404)
  })
})

const register = (address: string) =>
  registerRoute.POST!({
    request: new Request('https://octy.test/api/oauth/external-agents/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': address },
      body: JSON.stringify({ redirect_uris: ['https://connector.test/callback'] }),
    }),
    params: {},
  })

describe('registering an external agent’s OAuth client', () => {
  test('draws from the address’s budget before anything is written', async () => {
    let allowed = true
    const keys: string[] = []
    captureWorkerBindings({
      GUEST_SHARE_LIMITER: {
        limit: async ({ key }: { key: string }) => {
          keys.push(key)
          return { success: allowed }
        },
      },
    })
    expect((await register('203.0.113.7')).status).toBe(201)
    expect(calls).toEqual(['registerExternalAgentOAuthClient'])
    allowed = false
    const limited = await register('203.0.113.7')
    expect(limited.status).toBe(429)
    expect(limited.headers.get('retry-after')).toBe('60')
    expect(calls).toEqual(['registerExternalAgentOAuthClient'])
    // Its budget is apart from the guest link routes' for the same address.
    await open('203.0.113.7')
    expect(new Set(keys).size).toBe(2)
  })

  test('without the binding this isolate still counts', async () => {
    const statuses: number[] = []
    for (let index = 0; index < 31; index += 1)
      statuses.push((await register('198.51.100.20')).status)
    expect(statuses.filter((status) => status === 201)).toHaveLength(30)
    expect(statuses.at(-1)).toBe(429)
  })
})
