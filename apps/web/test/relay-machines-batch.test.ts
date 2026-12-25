// adea#292 (Dec 21): octy-web stays on Workers Free, 10 ms CPU per request. A window's machine
// picker polled four routes (keyring, runtime-nodes, presence, Octy host), each resolving the
// session and opening its own database connection. `relay/machines` answers all four from one
// request; the desktop session's relay read access is kept in the isolate for at most 30 s. These
// tests run the real routes, resolver and authorization with only the storage below them replaced.
import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { Effect } from 'effect'

import type { AgentHqDatabase } from '@adea-ai/db'

import { requestDatabaseLayer } from '../src/server/effect/database'

mock.module('server-only', () => ({}))
mock.module('@tanstack/solid-router', () => ({
  createFileRoute: (path: string) => (options: unknown) => ({ path, options }),
  useNavigate: () => () => undefined,
  useRouter: () => ({}),
  useSearch: () => ({}),
}))

const WORKSPACE_ID = '00000000-0000-4000-8000-0000000000aa'
const CP_WORKSPACE = 'wsp_01JABCDEF0123456789ABCDEFG'
const USER_ID = 'user-real'
const DESKTOP_ORIGIN = 'http://127.0.0.1:1420'
const SESSION_A = '00000000-0000-4000-8000-0000000000d1'
const SESSION_B = '00000000-0000-4000-8000-0000000000d2'
const CREDENTIAL = `adea_tmp_${'A'.repeat(43)}`
const DEVICE = `rnr_${'1'.repeat(26)}`
const FAKE_DATABASE = { label: 'request-database' } as unknown as AgentHqDatabase

const node = (id: string, owner: string, extra: Record<string, unknown> = {}) => ({
  id,
  ownerUserId: owner,
  controlPlaneRuntimeNodeRefId: `rnr_${id.padStart(26, '0')}`,
  displayName: `Machine ${id}`,
  pairingState: 'paired',
  forgottenAt: null,
  ...extra,
})

const state = {
  role: 'owner' as 'owner' | 'admin' | 'member' | null,
  inGroup: false,
  desktopReads: 0,
  sessionLive: true,
  sessionExpiresAt: Date.now() + 86_400_000,
  nodeReads: 0,
  nodeKeyReads: 0,
  audits: [] as string[],
  relayPaths: [] as string[],
  relay: {
    keyring: { status: 200, body: { workspaceId: CP_WORKSPACE, revision: 3 } } as {
      status: number
      body: unknown
    },
    presence: {
      status: 200,
      body: { machines: [{ deviceId: DEVICE, online: true, lastSeenAt: null }] },
    } as {
      status: number
      body: unknown
    },
    wraps: { status: 200, body: { wraps: [{ ckv: 1 }] } } as { status: number; body: unknown },
    host: { status: 200, body: { host: null, updatedAt: null } } as {
      status: number
      body: unknown
    },
  },
}

const membershipAndScope = () =>
  state.role
    ? {
        membership: { role: state.role, userId: USER_ID, workspaceId: WORKSPACE_ID },
        scope: { workspaceId: CP_WORKSPACE },
      }
    : { membership: null, scope: null }

const actualDb = await import('@adea-ai/db')
mock.module('@adea-ai/db', () => ({
  ...actualDb,
  resolveTemporaryUserSession: async () => ({ kind: 'user', userId: USER_ID }),
  findWorkspaceMembershipAndScope: async () => membershipAndScope(),
  findWorkspaceMembership: async () =>
    state.role ? { role: state.role, userId: USER_ID, workspaceId: WORKSPACE_ID } : null,
  resolveDesktopSessionRecord: async () => null,
  resolveDesktopSessionWithMembershipAndScope: async () => {
    state.desktopReads += 1
    return state.sessionLive
      ? {
          data: membershipAndScope(),
          session: {
            email: 'person@example.test',
            userId: USER_ID,
            sessionId: SESSION_A,
            expiresAt: state.sessionExpiresAt,
          },
        }
      : { data: { membership: null, scope: null }, session: null }
  },
  recordWorkspaceAuthorizationDecision: async (
    _database: unknown,
    record: { permission: string }
  ) => {
    state.audits.push(record.permission)
  },
  admittedToAnyGroup: async () => state.inGroup,
  listRuntimeNodesForUser: async (
    _database: unknown,
    _workspaceId: string,
    options?: { decision?: { permission: string }; withKeys?: boolean }
  ) => {
    // The list's own statement writes the record of the grant it is read under.
    if (options?.decision) state.audits.push(options.decision.permission)
    state.nodeReads += 1
    state.nodeKeyReads += options?.withKeys === false ? 0 : 1
    return [
      node('1', USER_ID),
      node('2', 'someone-else'),
      node('3', USER_ID, { forgottenAt: new Date(0), pairingState: 'revoked' }),
    ]
  },
  runtimeNodeIdsOwnedBy: async () => new Set(['1', '3']),
  revokeDesktopSessionRecord: async () => true,
}))

const actualDatabase = await import('../src/server/database')
mock.module('../src/server/database', () => ({
  ...actualDatabase,
  provideRequestDatabase: <A, E, R>(program: Effect.Effect<A, E, R>) =>
    Effect.provide(
      program,
      requestDatabaseLayer(() => FAKE_DATABASE)
    ),
}))

const {
  handlePiDeviceRelayMachines,
  handlePiDeviceRelayPresence,
  handlePiDeviceRelayKeyringRead,
  handlePiDeviceRelayOctyHost,
} = await import('../src/server/pi-device-relay-routes')
const cache = await import('../src/server/relay-access-cache')
const { desktopSessionResponse } = await import('../src/server/desktop-auth')

const namespace = {
  idFromName: (name: string) => name,
  get: () => ({
    fetch: async (request: Request) => {
      const url = new URL(request.url)
      state.relayPaths.push(`${request.method} ${url.pathname}`)
      if (url.pathname === '/machines') {
        const { keyring, presence, host } = state.relay
        if (keyring.status !== 200 && keyring.status !== 404)
          return new Response(null, { status: keyring.status })
        return Response.json({
          keyring: keyring.status === 200 ? JSON.stringify(keyring.body) : null,
          presence: presence.body,
          octyHost: host.body,
        })
      }
      const answer =
        url.pathname === '/keyring'
          ? state.relay.keyring
          : url.pathname === '/presence'
            ? state.relay.presence
            : url.pathname === '/octy-host'
              ? request.method === 'PUT'
                ? { status: 200, body: { host: null, updatedAt: null } }
                : state.relay.host
              : url.pathname === '/content-keys'
                ? state.relay.wraps
                : { status: 404, body: null }
      return answer.status === 200
        ? Response.json(answer.body)
        : new Response(null, { status: answer.status })
    },
  }),
}

const path = (route: string) => `https://adea.test/api/v1/workspaces/${WORKSPACE_ID}/${route}`
const desktop = (route: string, session = SESSION_A, method = 'GET', credential = 'd'.repeat(43)) =>
  new Request(path(route), {
    method,
    headers: {
      authorization: `Desktop ${credential}`,
      origin: DESKTOP_ORIGIN,
      'x-adea-desktop-session': session,
    },
  })
const guest = (route: string) =>
  new Request(path(route), { headers: { authorization: `Temporary ${CREDENTIAL}` } })
const params = { workspaceId: WORKSPACE_ID }

beforeEach(() => {
  cache.clearRelayAccessCache()
  state.role = 'owner'
  state.inGroup = false
  state.desktopReads = 0
  state.sessionLive = true
  state.sessionExpiresAt = Date.now() + 86_400_000
  state.nodeReads = 0
  state.nodeKeyReads = 0
  state.audits.length = 0
  state.relayPaths.length = 0
  state.relay.keyring = { status: 200, body: { workspaceId: CP_WORKSPACE, revision: 3 } }
  state.relay.presence = {
    status: 200,
    body: { machines: [{ deviceId: DEVICE, online: true, lastSeenAt: null }] },
  }
  state.relay.host = { status: 200, body: { host: null, updatedAt: null } }
})

describe('relay/machines answers the four picker reads in one request', () => {
  test('an owner gets the keyring, every unforgotten machine, presence and the Octy host', async () => {
    const response = await handlePiDeviceRelayMachines(guest('relay/machines'), params, {
      namespace,
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    const body = (await response.json()) as Record<string, unknown>
    expect(body.keyring).toEqual({ workspaceId: CP_WORKSPACE, revision: 3 })
    expect((body.nodes as { id: string }[]).map((entry) => entry.id)).toEqual(['1', '2'])
    expect(body.nodes as unknown[]).not.toContainEqual(
      expect.objectContaining({ forgottenAt: expect.anything() })
    )
    expect(body.presence).toEqual({
      machines: [{ deviceId: DEVICE, online: true, lastSeenAt: null }],
    })
    expect(body.octyHost).toEqual({ host: null, updatedAt: null })
    // One call to the relay object answers its three reads.
    expect(state.relayPaths).toEqual(['GET /machines'])
    expect(state.nodeReads).toBe(1)
    // The picker shows no key: the machines are listed without their keys' query.
    expect(state.nodeKeyReads).toBe(0)
    // The same `runtime.invoke` decision runtime-nodes records.
    expect(state.audits).toEqual(['runtime.invoke'])
  })

  test('a desktop session is one statement for the session, membership and scope', async () => {
    const response = await handlePiDeviceRelayMachines(desktop('relay/machines'), params, {
      namespace,
    })
    expect(response.status).toBe(200)
    expect(state.desktopReads).toBe(1)
  })

  test('a member in a group sees only machines they own, as runtime-nodes shows them', async () => {
    state.role = 'member'
    state.inGroup = true
    const body = (await (
      await handlePiDeviceRelayMachines(guest('relay/machines'), params, { namespace })
    ).json()) as { nodes: { id: string }[] }
    expect(body.nodes.map((entry) => entry.id)).toEqual(['1'])
  })

  test('a member outside any group gets no machines, but still the keyring', async () => {
    state.role = 'member'
    const body = (await (
      await handlePiDeviceRelayMachines(guest('relay/machines'), params, { namespace })
    ).json()) as Record<string, unknown>
    expect(body.nodes).toBeNull()
    expect(body.keyring).toEqual({ workspaceId: CP_WORKSPACE, revision: 3 })
    expect(state.nodeReads).toBe(0)
  })

  test('no keyring yet reads as null, as the keyring route answers it', async () => {
    state.relay.keyring = { status: 404, body: null }
    const body = (await (
      await handlePiDeviceRelayMachines(guest('relay/machines'), params, { namespace })
    ).json()) as Record<string, unknown>
    expect(body.keyring).toBeNull()
  })

  test('a relay that cannot answer fails the read; presence or a host that do not parse go null', async () => {
    state.relay.presence = { status: 200, body: { machines: 'not a list' } }
    state.relay.host = { status: 200, body: { host: 42 } }
    const partial = (await (
      await handlePiDeviceRelayMachines(guest('relay/machines'), params, { namespace })
    ).json()) as Record<string, unknown>
    expect(partial.presence).toBeNull()
    expect(partial.octyHost).toBeNull()
    expect(partial.nodes).not.toBeNull()
    state.relay.keyring = { status: 503, body: null }
    const failed = await handlePiDeviceRelayMachines(guest('relay/machines'), params, {
      namespace,
    })
    expect(failed.status).toBe(503)
  })

  test('a caller with no membership is refused before the relay is asked', async () => {
    state.role = null
    const response = await handlePiDeviceRelayMachines(guest('relay/machines'), params, {
      namespace,
    })
    expect(response.status).toBe(404)
    expect(state.relayPaths).toEqual([])
    expect(state.nodeReads).toBe(0)
  })
})

const readKeyring = async (query: string) => {
  const response = await handlePiDeviceRelayKeyringRead(desktop(`relay/keyring${query}`), params, {
    namespace,
  })
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

describe("a desktop session's relay read access is kept in the isolate for at most 30 s", () => {
  test('polled reads with the same credential resolve the session once', async () => {
    for (const read of [
      () => handlePiDeviceRelayPresence(desktop('relay/presence'), params, { namespace }),
      () => handlePiDeviceRelayKeyringRead(desktop('relay/keyring'), params, { namespace }),
      () => handlePiDeviceRelayOctyHost(desktop('relay/octy-host'), params, { namespace }),
      () => handlePiDeviceRelayMachines(desktop('relay/machines'), params, { namespace }),
    ])
      expect((await read()).status).toBe(200)
    expect(state.desktopReads).toBe(1)
  })

  test("a machine's round reads the keyring and its wraps at once, never on a kept access", async () => {
    const recipient = `?recipient=dpk_${'a'.repeat(32)}`
    const plain = await readKeyring('')
    expect(plain.body).not.toHaveProperty('wraps')
    expect((await readKeyring(recipient)).body).toEqual({ ...plain.body, wraps: [{ ckv: 1 }] })
    await readKeyring(recipient)
    // The kept access of the plain read answered neither of the two.
    expect(state.desktopReads).toBe(3)
    // Wraps the relay cannot read, or a recipient that is no key id, leave the keyring answer as is.
    state.relay.wraps = { status: 503, body: null }
    expect(await readKeyring(recipient)).toEqual(plain)
    state.relay.wraps = { status: 200, body: { wraps: [{ ckv: 1 }] } }
    expect(await readKeyring('?recipient=other')).toEqual(plain)
    // A session that ended is refused, though the plain read's access is still kept.
    state.sessionLive = false
    expect((await readKeyring(recipient)).status).toBe(401)
  })

  test('another session or another credential is resolved on its own', async () => {
    await handlePiDeviceRelayPresence(desktop('relay/presence'), params, { namespace })
    await handlePiDeviceRelayPresence(desktop('relay/presence', SESSION_B), params, { namespace })
    await handlePiDeviceRelayPresence(
      desktop('relay/presence', SESSION_A, 'GET', 'e'.repeat(43)),
      params,
      { namespace }
    )
    expect(state.desktopReads).toBe(3)
  })

  test('sign-out drops the kept access, so the next read is refused at once', async () => {
    expect(
      (await handlePiDeviceRelayPresence(desktop('relay/presence'), params, { namespace })).status
    ).toBe(200)
    state.sessionLive = false
    cache.forgetRelayAccess(SESSION_A)
    expect(
      (await handlePiDeviceRelayPresence(desktop('relay/presence'), params, { namespace })).status
    ).toBe(401)
    expect(state.desktopReads).toBe(2)
  })

  test("the sign-out route drops the session's kept access in its isolate", async () => {
    await handlePiDeviceRelayPresence(desktop('relay/presence'), params, { namespace })
    expect(cache.relayAccessCacheSize()).toBe(1)
    const signedOut = await desktopSessionResponse(
      desktop('../../../auth/desktop/logout'),
      'logout',
      {
        database: () => FAKE_DATABASE,
        environment: {},
      }
    )
    expect(signedOut.status).toBe(204)
    expect(cache.relayAccessCacheSize()).toBe(0)
  })

  test('a refusal is never kept', async () => {
    state.sessionLive = false
    await handlePiDeviceRelayPresence(desktop('relay/presence'), params, { namespace })
    state.sessionLive = true
    expect(
      (await handlePiDeviceRelayPresence(desktop('relay/presence'), params, { namespace })).status
    ).toBe(200)
    expect(state.desktopReads).toBe(2)
    state.role = null
    cache.clearRelayAccessCache()
    await handlePiDeviceRelayPresence(desktop('relay/presence'), params, { namespace })
    await handlePiDeviceRelayPresence(desktop('relay/presence'), params, { namespace })
    expect(state.desktopReads).toBe(4)
  })

  test('writes and browser sessions always resolve afresh', async () => {
    await handlePiDeviceRelayPresence(desktop('relay/presence'), params, { namespace })
    const put = new Request(path('relay/octy-host'), {
      method: 'PUT',
      headers: {
        authorization: `Desktop ${'d'.repeat(43)}`,
        origin: DESKTOP_ORIGIN,
        'x-adea-desktop-session': SESSION_A,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ host: null }),
    })
    expect((await handlePiDeviceRelayOctyHost(put, params, { namespace })).status).toBe(200)
    expect(state.desktopReads).toBe(2)
    await handlePiDeviceRelayPresence(guest('relay/presence'), params, { namespace })
    await handlePiDeviceRelayPresence(guest('relay/presence'), params, { namespace })
    expect(cache.relayAccessCacheSize()).toBe(1)
  })

  test("an entry lapses after 30 s, and never outlives the session's own expiry", () => {
    cache.rememberRelayAccess(`${SESSION_A}:k1`, 'kept', { now: 1_000 })
    expect(cache.readRelayAccess(`${SESSION_A}:k1`, 1_000 + 29_999)).toBe('kept')
    expect(cache.readRelayAccess(`${SESSION_A}:k1`, 1_000 + 30_000)).toBeUndefined()
    cache.rememberRelayAccess(`${SESSION_A}:k2`, 'kept', { now: 1_000, sessionExpiresAt: 6_000 })
    expect(cache.readRelayAccess(`${SESSION_A}:k2`, 5_999)).toBe('kept')
    expect(cache.readRelayAccess(`${SESSION_A}:k2`, 6_000)).toBeUndefined()
    cache.rememberRelayAccess(`${SESSION_A}:k3`, 'kept', { now: 1_000, sessionExpiresAt: 900 })
    expect(cache.relayAccessCacheSize()).toBe(0)
  })

  test('the isolate keeps a bounded number of entries, oldest out first', () => {
    for (let index = 0; index <= cache.RELAY_ACCESS_MAX_ENTRIES; index += 1)
      cache.rememberRelayAccess(`s${index}:k`, index)
    expect(cache.relayAccessCacheSize()).toBe(cache.RELAY_ACCESS_MAX_ENTRIES)
    expect(cache.readRelayAccess('s0:k')).toBeUndefined()
    expect(cache.readRelayAccess(`s${cache.RELAY_ACCESS_MAX_ENTRIES}:k`)).toBe(
      cache.RELAY_ACCESS_MAX_ENTRIES
    )
  })
})
