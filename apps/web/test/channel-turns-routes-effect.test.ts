// Pins the lead-turn, addressed-turn, channel message POST and runtime-node retention receipt
// routes' status, headers and JSON body (success and each error path) before the channel turn
// family moves onto the Effect request boundary (adea#286). The DB store calls and the
// principal/authorization seams are replaced; the route modules, the request scope, the desktop
// guard and the response helpers are the real ones.
import { withNativeAuthorityPorts } from './helpers/native-authority-ports'
import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { Effect } from 'effect'

import { requestDatabaseLayer } from '../src/server/effect/database'
import {
  channelLeadTurnResponseProblems,
  channelLeadTurnsResponseProblems,
} from './contracts/lead-turn-encoded'

const WORKSPACE_ID = '00000000-0000-4000-8000-0000000000aa'
const CHANNEL_ID = '00000000-0000-4000-8000-0000000000cc'
const GROUP_CHANNEL_ID = '00000000-0000-4000-8000-0000000000c2'
const TURN_ID = '00000000-0000-4000-8000-0000000000d1'
const MESSAGE_ID = '00000000-0000-4000-8000-0000000000e1'
const AGENT_ID = '00000000-0000-4000-8000-0000000000a1'
const BODY_REF_ID = '00000000-0000-4000-8000-0000000000b1'
const RUNTIME_NODE_ID = '00000000-0000-4000-8000-0000000000f1'
const PRINCIPAL = { kind: 'user' as const, userId: 'user-1' }
const DATABASE = { label: 'application-database' }
const MESSAGE = { id: MESSAGE_ID, sequence: 7 }
const GROUP_REQUEST = { agentIds: [AGENT_ID], schemaVersion: 'group-address/v1' }
// A lead turn as the product returns it: the client's ApiLeadTurnStatus (adea-lead-turn/v1), so the
// route bodies below are checked against the encoded contract (test/contracts/lead-turn-encoded.ts).
const LEAD_TURN = {
  schemaVersion: 'adea-lead-turn/v1',
  intentId: '5b1d8f0e-6c1a-4f5e-9a7b-2c3d4e5f6a7b',
  messageId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
  state: 'running',
  availability: 'available',
}
const TURN = { id: TURN_ID, status: 'queued' }

mock.module('server-only', () => ({}))
// The router's hooks are named here too: a module another test file loads in the same run imports them,
// and a mock that leaves them out fails that file's link step. The real module does not load under bun.
mock.module('@tanstack/solid-router', () => ({
  createFileRoute: (path: string) => (options: unknown) => ({ path, options }),
  useNavigate: () => () => undefined,
  useRouter: () => ({}),
  useSearch: () => ({}),
}))

type Call = { args: unknown[]; name: string }
const calls: Call[] = []
const failures = new Map<string, unknown>()
let principalMode: string | null = null
let channelKind: 'direct' | 'group' = 'direct'
let addressCreated = true

const { OLD_HOME_SWEEP_READS } = await import('../src/server/old-home-sweep')
const actualDb = await import('@adea-ai/db')
mock.module('@adea-ai/db', () => ({
  ...actualDb,
  addressGroupTurn: async (...args: unknown[]) => {
    calls.push({ args, name: 'addressGroupTurn' })
    if (failures.has('addressTurn')) throw failures.get('addressTurn')
    return { created: addressCreated, dispatch: { state: 'pending' }, turn: TURN }
  },
  cancelGroupTurn: async (...args: unknown[]) => {
    calls.push({ args, name: 'cancelGroupTurn' })
    if (failures.has('cancelTurn')) throw failures.get('cancelTurn')
    return { runtimeCancelRequested: true, turn: { ...TURN, status: 'cancelled' } }
  },
  createLeadTurn: async (...args: unknown[]) => {
    calls.push({ args, name: 'createLeadTurn' })
    if (failures.has('createLeadTurn')) throw failures.get('createLeadTurn')
    return { leadTurn: LEAD_TURN, message: MESSAGE }
  },
  createMessage: async (...args: unknown[]) => {
    calls.push({ args, name: 'createMessage' })
    if (failures.has('createMessage')) throw failures.get('createMessage')
    return MESSAGE
  },
  getChannelForUser: async (...args: unknown[]) => {
    calls.push({ args, name: 'getChannelForUser' })
    if (failures.has('getChannel')) throw failures.get('getChannel')
    if (failures.has('channelAccess')) throw failures.get('channelAccess')
    return { id: CHANNEL_ID, kind: channelKind }
  },
  listAddressedTurnsForUser: async (...args: unknown[]) => {
    calls.push({ args, name: 'listAddressedTurnsForUser' })
    if (failures.has('listTurns')) throw failures.get('listTurns')
    return { nextAfter: null, turns: [TURN] }
  },
  postGroupChannelMessage: async (...args: unknown[]) => {
    calls.push({ args, name: 'postGroupChannelMessage' })
    if (failures.has('postGroup')) throw failures.get('postGroup')
    return { ...MESSAGE, hasGroupAddressRequest: false }
  },
  readGroupAddressRequest: async (...args: unknown[]) => {
    calls.push({ args, name: 'readGroupAddressRequest' })
    if (failures.has('readGroupRequest')) throw failures.get('readGroupRequest')
    return GROUP_REQUEST
  },
  readChannelKind: async (...args: unknown[]) => {
    calls.push({ args, name: 'readChannelKind' })
    if (failures.has('getChannel')) throw failures.get('getChannel')
    return channelKind
  },
  recordRuntimeNodeRetentionReceipt: async (...args: unknown[]) => {
    calls.push({ args, name: 'recordRuntimeNodeRetentionReceipt' })
    const failure = failures.get('receipt')
    if (failure) throw failure
    return { outcome: 'recorded', receipt: { id: 'receipt-1' } }
  },
}))

const openDatabase = () => {
  calls.push({ args: [], name: 'applicationDatabase' })
  return DATABASE
}
mock.module('../src/server/database', () => ({
  provideRequestDatabase: <A, E, R>(program: Effect.Effect<A, E, R>) =>
    Effect.provide(program, requestDatabaseLayer(openDatabase)),
}))

const actualLeadProduct = await import('../src/server/lead-turn-product')
mock.module(
  '../src/server/lead-turn-product',
  withNativeAuthorityPorts(() => ({
    ...actualLeadProduct,
    createLeadTurnProduct: (database: unknown) => {
      calls.push({ args: [database], name: 'createLeadTurnProduct' })
      return {
        latest: async (...args: unknown[]) => {
          calls.push({ args, name: 'latest' })
          if (failures.has('leadTurn')) throw failures.get('leadTurn')
          return LEAD_TURN
        },
        latestForTarget: async (...args: unknown[]) => {
          calls.push({ args, name: 'latestForTarget' })
          if (failures.has('leadTurn')) throw failures.get('leadTurn')
          return LEAD_TURN
        },
        recent: async (...args: unknown[]) => {
          calls.push({ args, name: 'recent' })
          if (failures.has('leadTurn')) throw failures.get('leadTurn')
          return [LEAD_TURN]
        },
        status: async (...args: unknown[]) => {
          calls.push({ args, name: 'status' })
          return LEAD_TURN
        },
      }
    },
  }))
)

const actualPrincipal = await import('../src/server/workspace-principal')
mock.module(
  '../src/server/workspace-principal',
  withNativeAuthorityPorts(() => ({
    ...actualPrincipal,
    resolveWorkspacePrincipal: async (_request: Request) => {
      calls.push({ args: [], name: 'resolveWorkspacePrincipal' })
      if (principalMode === 'outage') throw new Error('session store down')
      if (principalMode === 'none') return null
      const temporary = principalMode === 'temporary'
      return {
        clearTemporaryCredential: false,
        ...(temporary
          ? { createdCredential: 'created-credential', expiresAt: new Date('2031-01-01T00:00:00Z') }
          : {}),
        principal: PRINCIPAL,
        sessionRotated: false,
        temporary,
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
      target: unknown
    ) => {
      calls.push({ args: [workspaceId, target], name: 'authorizeConversationWrite' })
      return !failures.has('authorize')
    },
    authorizeWorkspace: async (_principal: unknown, permission: string, workspaceId: string) => {
      calls.push({ args: [permission, workspaceId], name: 'authorizeWorkspace' })
      return { allowed: !failures.has('authorize') }
    },
  }))
)

type Handler = (context: { request: Request; params: Record<string, string> }) => Promise<Response>
type Handlers = Record<string, Handler>
const load = async (path: string) => (await import(path)).Route.options.server.handlers as Handlers

const base = '../src/start/routes/api/v1/workspaces/$workspaceId'
const leadTurnRoute = await load(`${base}/channels/$channelId/lead-turn`)
const leadTurnsRoute = await load(`${base}/channels/$channelId/lead-turns`)
const turnsRoute = await load(`${base}/channels/$channelId/turns`)
const cancelRoute = await load(`${base}/channels/$channelId/turns/$turnId/cancel`)
const messagesRoute = await load(`${base}/channels/$channelId/messages`)
const receiptRoute = await load(`${base}/runtime-nodes/$runtimeNodeId/retention/cleanup-receipts`)

type Options = {
  authz?: 'allow' | 'deny'
  body?: string | unknown
  desktop?: boolean
  fail?: Record<string, unknown>
  headers?: Record<string, string>
  method?: string
  origin?: string
  principal?: 'user' | 'temporary' | 'none' | 'outage'
  rawBody?: string
}

function send(path: string, options: Options = {}): Request {
  const headers = new Headers(options.headers ?? {})
  principalMode = options.principal ?? 'user'
  if (options.desktop) headers.set('x-adea-client', 'desktop')
  if (options.origin) headers.set('origin', options.origin)
  if (options.authz === 'deny') failures.set('authorize', 'deny')
  for (const [name, error] of Object.entries(options.fail ?? {})) failures.set(name, error)
  let body: string | undefined
  if (options.rawBody !== undefined) {
    headers.set('content-type', 'application/json')
    body = options.rawBody
  } else if (options.body !== undefined) {
    headers.set('content-type', 'application/json')
    body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body)
  }
  return new Request(`https://adea.test${path}`, {
    body,
    headers,
    method: options.method ?? 'POST',
  })
}

async function snapshot(response: Response) {
  return {
    body: await response.json().catch(() => null),
    cacheControl: response.headers.get('cache-control'),
    contentType: response.headers.get('content-type'),
    setCookie: response.headers.get('set-cookie'),
    status: response.status,
  }
}

const channelPath = `/api/v1/workspaces/${WORKSPACE_ID}/channels/${CHANNEL_ID}`
const leadTurnPath = `${channelPath}/lead-turn`
const leadTurnsPath = `${channelPath}/lead-turns`
const turnsPath = `${channelPath}/turns`
const cancelPath = `${turnsPath}/${TURN_ID}/cancel`
const messagesPath = `${channelPath}/messages`
const receiptPath = `/api/v1/workspaces/${WORKSPACE_ID}/runtime-nodes/${RUNTIME_NODE_ID}/retention/cleanup-receipts`
const params = { workspaceId: WORKSPACE_ID, channelId: CHANNEL_ID }
const unavailable = { code: 'workspace_unavailable', message: 'Workspace unavailable' }
const invalid = { code: 'invalid_request', message: 'Invalid request' }
const validTurn = {
  agentId: AGENT_ID,
  dispatchRevision: 1,
  parentTurnId: null,
  triggerMessageId: MESSAGE_ID,
}
const validMessage = { bodyContentRefId: BODY_REF_ID }
const idem = { 'idempotency-key': 'key-1' }

class AddressedError extends Error {
  readonly reason: string
  constructor(reason: string) {
    super(reason)
    this.name = 'AddressedTurnError'
    this.reason = reason
  }
}

beforeEach(() => {
  calls.length = 0
  failures.clear()
  principalMode = null
  channelKind = 'direct'
  addressCreated = true
})

describe('lead-turn GET', () => {
  test('answers the latest lead turn with private no-store caching', async () => {
    const response = await leadTurnRoute.GET!({
      request: send(leadTurnPath, { method: 'GET' }),
      params,
    })
    const shot = await snapshot(response)
    expect(shot).toEqual({
      body: { leadTurn: LEAD_TURN },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    // The live serialization of the read route, checked against the encoded client contract.
    expect(channelLeadTurnResponseProblems(shot.body)).toEqual([])
    expect(calls.find((call) => call.name === 'latest')?.args).toEqual([
      WORKSPACE_ID,
      CHANNEL_ID,
      'user-1',
    ])
  })

  test('answers the latest lead turn for a trimmed target session', async () => {
    const response = await leadTurnRoute.GET!({
      request: send(`${leadTurnPath}?targetSessionId=%20sess-1%20`, { method: 'GET' }),
      params,
    })
    expect((await snapshot(response)).status).toBe(200)
    expect(calls.find((call) => call.name === 'latestForTarget')?.args).toEqual([
      WORKSPACE_ID,
      CHANNEL_ID,
      'sess-1',
      'user-1',
    ])
  })

  test('sets the session cookie for a temporary principal', async () => {
    const response = await leadTurnRoute.GET!({
      request: send(leadTurnPath, { method: 'GET', principal: 'temporary' }),
      params,
    })
    expect((await snapshot(response)).setCookie).toContain('created-credential')
  })

  test('answers 403 from the desktop origin guard before resolving the principal', async () => {
    const response = await leadTurnRoute.GET!({
      request: send(leadTurnPath, {
        desktop: true,
        method: 'GET',
        origin: 'https://evil.test',
      }),
      params,
    })
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual(unavailable)
    expect(calls.some((call) => call.name === 'resolveWorkspacePrincipal')).toBe(false)
  })

  test('answers 404 for a workspace id that is not a UUID, before the principal', async () => {
    const response = await leadTurnRoute.GET!({
      request: send(leadTurnPath, { method: 'GET' }),
      params: { workspaceId: 'not-a-uuid', channelId: CHANNEL_ID },
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
    expect(calls.some((call) => call.name === 'resolveWorkspacePrincipal')).toBe(false)
  })

  test('answers 401 without a principal', async () => {
    const response = await leadTurnRoute.GET!({
      request: send(leadTurnPath, { method: 'GET', principal: 'none' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 401 })
  })

  test('answers 404 when workspace.read is denied', async () => {
    const response = await leadTurnRoute.GET!({
      request: send(leadTurnPath, { authz: 'deny', method: 'GET' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
    expect(calls.find((call) => call.name === 'authorizeWorkspace')?.args).toEqual([
      'workspace.read',
      WORKSPACE_ID,
    ])
  })

  test.each([
    ['an unknown query key', `${leadTurnPath}?bogus=1`],
    ['an empty target session', `${leadTurnPath}?targetSessionId=%20%20`],
    ['a target session over 256 characters', `${leadTurnPath}?targetSessionId=${'s'.repeat(257)}`],
  ])('answers 400 invalid_request for %s', async (_label, url) => {
    const response = await leadTurnRoute.GET!({
      request: send(url, { method: 'GET' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
    expect(calls.some((call) => call.name === 'createLeadTurnProduct')).toBe(false)
  })

  test('answers 404 workspace_unavailable when the lead-turn read throws', async () => {
    const response = await leadTurnRoute.GET!({
      request: send(leadTurnPath, { fail: { leadTurn: new Error('db down') }, method: 'GET' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })
})

const readLeadTurns = (limit: number, credential: string, desktop = true) =>
  leadTurnsRoute.GET!({
    request: send(`${leadTurnsPath}?limit=${limit}`, {
      method: 'GET',
      ...(desktop
        ? {
            desktop: true,
            origin: 'http://127.0.0.1:4789',
            headers: {
              authorization: `Desktop ${credential}`,
              'x-adea-desktop-session': 'session-1',
            },
          }
        : {}),
    }),
    params,
  })

describe('lead-turns GET', () => {
  test('slows an older desktop Home that sweeps every conversation, before any database read', async () => {
    for (let count = 0; count < OLD_HOME_SWEEP_READS; count += 1)
      expect((await readLeadTurns(1, 'one')).status).toBe(200)
    calls.length = 0
    const slowed = await readLeadTurns(1, 'one')
    expect(slowed.status).toBe(429)
    expect(Number(slowed.headers.get('retry-after'))).toBeGreaterThan(0)
    expect(slowed.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:4789')
    expect(calls).toEqual([])
    // An open conversation's own reads, another credential and the web are not held to it.
    expect((await readLeadTurns(5, 'one')).status).toBe(200)
    expect((await readLeadTurns(1, 'two')).status).toBe(200)
    for (let count = 0; count <= OLD_HOME_SWEEP_READS; count += 1)
      expect((await readLeadTurns(1, '', false)).status).toBe(200)
  })

  test('lists the most recent lead turns with the default limit', async () => {
    const response = await leadTurnsRoute.GET!({
      request: send(leadTurnsPath, { method: 'GET' }),
      params,
    })
    const shot = await snapshot(response)
    expect(channelLeadTurnsResponseProblems(shot.body)).toEqual([])
    expect(shot).toEqual({
      body: { leadTurns: [LEAD_TURN] },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(calls.find((call) => call.name === 'recent')?.args).toEqual([
      WORKSPACE_ID,
      CHANNEL_ID,
      'user-1',
      20,
    ])
  })

  test('forwards an explicit limit', async () => {
    const response = await leadTurnsRoute.GET!({
      request: send(`${leadTurnsPath}?limit=5`, { method: 'GET' }),
      params,
    })
    expect(response.status).toBe(200)
    expect(calls.find((call) => call.name === 'recent')?.args[3]).toBe(5)
  })

  test('answers 403 from the desktop origin guard', async () => {
    const response = await leadTurnsRoute.GET!({
      request: send(leadTurnsPath, { desktop: true, method: 'GET', origin: 'https://evil.test' }),
      params,
    })
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual(unavailable)
  })

  test('answers 401 without a principal and 404 when workspace.read is denied', async () => {
    const none = await leadTurnsRoute.GET!({
      request: send(leadTurnsPath, { method: 'GET', principal: 'none' }),
      params,
    })
    expect(none.status).toBe(401)
    const denied = await leadTurnsRoute.GET!({
      request: send(leadTurnsPath, { authz: 'deny', method: 'GET' }),
      params,
    })
    expect(await snapshot(denied)).toMatchObject({ body: unavailable, status: 404 })
  })

  test.each(['0', '101', '500', 'x', '007'])('answers 400 for limit %s', async (limit) => {
    const response = await leadTurnsRoute.GET!({
      request: send(`${leadTurnsPath}?limit=${limit}`, { method: 'GET' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
  })

  test('answers 404 workspace_unavailable when the recent read throws', async () => {
    const response = await leadTurnsRoute.GET!({
      request: send(leadTurnsPath, { fail: { leadTurn: new Error('db down') }, method: 'GET' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })
})

describe('addressed turns GET', () => {
  test('pages the channel turns with private no-store caching', async () => {
    const response = await turnsRoute.GET!({
      request: send(`${turnsPath}?limit=3`, { method: 'GET' }),
      params,
    })
    expect(await snapshot(response)).toEqual({
      body: { nextAfter: null, turns: [TURN] },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(calls.find((call) => call.name === 'listAddressedTurnsForUser')?.args[4]).toEqual({
      limit: 3,
    })
  })

  test('reads one group address request by message id', async () => {
    const response = await turnsRoute.GET!({
      request: send(`${turnsPath}?requestMessageId=${MESSAGE_ID}`, { method: 'GET' }),
      params,
    })
    expect(await snapshot(response)).toEqual({
      body: { groupAddressRequest: GROUP_REQUEST },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
  })

  test('answers 403 from the desktop origin guard before resolving the principal', async () => {
    const response = await turnsRoute.GET!({
      request: send(turnsPath, { desktop: true, method: 'GET', origin: 'https://evil.test' }),
      params,
    })
    expect(response.status).toBe(403)
    expect(calls.some((call) => call.name === 'resolveWorkspacePrincipal')).toBe(false)
  })

  test('answers 401 without a principal and 404 when workspace.read is denied', async () => {
    const none = await turnsRoute.GET!({
      request: send(turnsPath, { method: 'GET', principal: 'none' }),
      params,
    })
    expect(await snapshot(none)).toMatchObject({ body: unavailable, status: 401 })
    const denied = await turnsRoute.GET!({
      request: send(turnsPath, { authz: 'deny', method: 'GET' }),
      params,
    })
    expect(await snapshot(denied)).toMatchObject({ body: unavailable, status: 404 })
  })

  test.each([
    ['an unknown query key', `${turnsPath}?after=${MESSAGE_ID}&bogus=1`],
    [
      'a request message id with a second key',
      `${turnsPath}?requestMessageId=${MESSAGE_ID}&limit=1`,
    ],
    ['a request message id that is not a UUID', `${turnsPath}?requestMessageId=nope`],
    ['a limit above 200', `${turnsPath}?limit=201`],
  ])('answers 400 invalid_request for %s', async (_label, url) => {
    const response = await turnsRoute.GET!({ request: send(url, { method: 'GET' }), params })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
  })

  test('answers an unavailable coordinator reason as 404 on the page read', async () => {
    const response = await turnsRoute.GET!({
      request: send(turnsPath, {
        fail: { listTurns: new AddressedError('agent_unknown') },
        method: 'GET',
      }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('answers a replay read failure as a retryable 503 on the page read', async () => {
    const response = await turnsRoute.GET!({
      request: send(turnsPath, { fail: { listTurns: new Error('db down') }, method: 'GET' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({
      body: { code: 'turns_read_failed', message: 'Addressed turns could not be read; retry' },
      status: 503,
    })
  })

  test('answers a replay read failure as a retryable 503 on the request-message read', async () => {
    const response = await turnsRoute.GET!({
      request: send(`${turnsPath}?requestMessageId=${MESSAGE_ID}`, {
        fail: { readGroupRequest: new Error('db down') },
        method: 'GET',
      }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({
      body: { code: 'turns_read_failed', message: 'Addressed turns could not be read; retry' },
      status: 503,
    })
  })
})

describe('addressed turns POST', () => {
  test('admits a new turn with 201 and no-store caching', async () => {
    const response = await turnsRoute.POST!({
      request: send(turnsPath, { body: validTurn }),
      params,
    })
    expect(await snapshot(response)).toEqual({
      body: { created: true, dispatch: { state: 'pending' }, turn: TURN },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 201,
    })
    expect(calls.find((call) => call.name === 'authorizeConversationWrite')?.args).toEqual([
      WORKSPACE_ID,
      { channelId: CHANNEL_ID },
    ])
  })

  test('answers 200 for a replayed turn that was already admitted', async () => {
    addressCreated = false
    const response = await turnsRoute.POST!({
      request: send(turnsPath, { body: validTurn }),
      params,
    })
    expect((await snapshot(response)).status).toBe(200)
  })

  test('answers 403 from the desktop origin guard before the principal', async () => {
    const response = await turnsRoute.POST!({
      request: send(turnsPath, { body: validTurn, desktop: true, origin: 'https://evil.test' }),
      params,
    })
    expect(response.status).toBe(403)
    expect(calls.some((call) => call.name === 'resolveWorkspacePrincipal')).toBe(false)
  })

  test('answers 401 without a principal before reading the body', async () => {
    const response = await turnsRoute.POST!({
      request: send(turnsPath, { body: validTurn, principal: 'none' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 401 })
    expect(calls.some((call) => call.name === 'addressGroupTurn')).toBe(false)
  })

  test('answers 404 when the conversation write is denied', async () => {
    const response = await turnsRoute.POST!({
      request: send(turnsPath, { authz: 'deny', body: validTurn }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
    expect(calls.some((call) => call.name === 'addressGroupTurn')).toBe(false)
  })

  test.each([
    ['malformed JSON', { rawBody: '{nope' }],
    ['an unknown key', { body: { ...validTurn, extra: true } }],
    ['a dispatch revision of zero', { body: { ...validTurn, dispatchRevision: 0 } }],
    [
      'a body over the byte limit',
      { body: { ...validTurn, parentTurnId: null, pad: 'x'.repeat(1100) } },
    ],
  ])('answers 400 invalid_request for %s', async (_label, options) => {
    const response = await turnsRoute.POST!({ request: send(turnsPath, options), params })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
    expect(calls.some((call) => call.name === 'addressGroupTurn')).toBe(false)
  })

  test('answers a coordinator conflict with its reason', async () => {
    const response = await turnsRoute.POST!({
      request: send(turnsPath, {
        body: validTurn,
        fail: { addressTurn: new AddressedError('turn_superseded') },
      }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({
      body: {
        code: 'turn_conflict',
        message: 'Addressed turn conflict',
        reason: 'turn_superseded',
      },
      status: 409,
    })
  })

  test('answers a coordinator runtime refusal as 403', async () => {
    const response = await turnsRoute.POST!({
      request: send(turnsPath, {
        body: validTurn,
        fail: { addressTurn: new AddressedError('turn_runtime_not_permitted') },
      }),
      params,
    })
    expect(response.status).toBe(403)
    expect((await response.json()).code).toBe('turn_runtime_not_permitted')
  })

  test('answers an unknown store failure through the shared conversation table', async () => {
    const response = await turnsRoute.POST!({
      request: send(turnsPath, { body: validTurn, fail: { addressTurn: new Error('boom') } }),
      params,
    })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual(invalid)
  })
})

describe('addressed turn cancel POST', () => {
  test('cancels the turn and answers its cancel result with no-store caching', async () => {
    const response = await cancelRoute.POST!({
      request: send(cancelPath, { body: {} }),
      params: { ...params, turnId: TURN_ID },
    })
    expect(await snapshot(response)).toEqual({
      body: { runtimeCancelRequested: true, turn: { ...TURN, status: 'cancelled' } },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
  })

  test('cancels a bodiless request', async () => {
    const response = await cancelRoute.POST!({
      request: send(cancelPath, { headers: { 'content-length': '0' } }),
      params: { ...params, turnId: TURN_ID },
    })
    expect(response.status).toBe(200)
  })

  test('answers 404 for a turn id that is not a UUID, before the principal', async () => {
    const response = await cancelRoute.POST!({
      request: send(cancelPath, { body: {} }),
      params: { ...params, turnId: 'nope' },
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
    expect(calls.some((call) => call.name === 'resolveWorkspacePrincipal')).toBe(false)
  })

  test('answers 401 without a principal and 404 when the write is denied', async () => {
    const none = await cancelRoute.POST!({
      request: send(cancelPath, { body: {}, principal: 'none' }),
      params: { ...params, turnId: TURN_ID },
    })
    expect(none.status).toBe(401)
    const denied = await cancelRoute.POST!({
      request: send(cancelPath, { authz: 'deny', body: {} }),
      params: { ...params, turnId: TURN_ID },
    })
    expect(denied.status).toBe(404)
  })

  test.each([
    ['a body with a key', { body: { reason: 'x' } }],
    ['a JSON array body', { rawBody: '[]' }],
    ['malformed JSON', { rawBody: '{nope' }],
  ])('answers 400 invalid_request for %s', async (_label, options) => {
    const response = await cancelRoute.POST!({
      request: send(cancelPath, options),
      params: { ...params, turnId: TURN_ID },
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
    expect(calls.some((call) => call.name === 'cancelGroupTurn')).toBe(false)
  })

  test('answers a coordinator unavailable reason as 404', async () => {
    const response = await cancelRoute.POST!({
      request: send(cancelPath, {
        body: {},
        fail: { cancelTurn: new AddressedError('turn_cancel_unauthorized') },
      }),
      params: { ...params, turnId: TURN_ID },
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })
})

describe('channel messages POST', () => {
  test('posts a direct message with 201 and no-store caching', async () => {
    const response = await messagesRoute.POST!({
      request: send(messagesPath, { body: validMessage, headers: idem }),
      params,
    })
    expect(await snapshot(response)).toEqual({
      body: { message: MESSAGE },
      cacheControl: null,
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 201,
    })
    expect(calls.find((call) => call.name === 'createMessage')?.args[4]).toMatchObject({
      bodyContentRefId: BODY_REF_ID,
      idempotencyKey: 'key-1',
      sender: PRINCIPAL,
    })
  })

  test('posts a lead turn in a direct channel with 201', async () => {
    const response = await messagesRoute.POST!({
      request: send(messagesPath, {
        body: { ...validMessage, leadTurn: true },
        headers: idem,
      }),
      params,
    })
    expect(response.status).toBe(201)
    expect(await response.json()).toEqual({ leadTurn: LEAD_TURN, message: MESSAGE })
    expect(calls.some((call) => call.name === 'createLeadTurn')).toBe(true)
  })

  test('posts a group message and reads back its group address request', async () => {
    channelKind = 'group'
    const response = await messagesRoute.POST!({
      request: send(messagesPath, {
        body: {
          ...validMessage,
          groupAddressRequest: { agentIds: [AGENT_ID], schemaVersion: 'group-address/v1' },
        },
        headers: idem,
      }),
      params: { ...params, channelId: GROUP_CHANNEL_ID },
    })
    expect(await snapshot(response)).toEqual({
      body: {
        groupAddressRequest: GROUP_REQUEST,
        message: { ...MESSAGE, hasGroupAddressRequest: true },
      },
      cacheControl: null,
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 201,
    })
  })

  test('posts a group lead turn with 201', async () => {
    channelKind = 'group'
    const response = await messagesRoute.POST!({
      request: send(messagesPath, { body: { ...validMessage, leadTurn: true }, headers: idem }),
      params,
    })
    expect(response.status).toBe(201)
    expect(calls.some((call) => call.name === 'postGroupChannelMessage')).toBe(true)
  })

  test('answers 403 from the desktop origin guard before the principal', async () => {
    const response = await messagesRoute.POST!({
      request: send(messagesPath, {
        body: validMessage,
        desktop: true,
        headers: idem,
        origin: 'https://evil.test',
      }),
      params,
    })
    expect(response.status).toBe(403)
    expect(calls.some((call) => call.name === 'resolveWorkspacePrincipal')).toBe(false)
  })

  test('answers 401 without a principal before reading the body', async () => {
    const response = await messagesRoute.POST!({
      request: send(messagesPath, { body: validMessage, headers: idem, principal: 'none' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 401 })
  })

  test('answers 404 when the conversation write is denied', async () => {
    const response = await messagesRoute.POST!({
      request: send(messagesPath, { authz: 'deny', body: validMessage, headers: idem }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })

  test.each([
    ['no idempotency key', { body: validMessage }],
    ['malformed JSON', { headers: idem, rawBody: '{nope' }],
    ['plain text', { body: { ...validMessage, bodyText: 'hi' }, headers: idem }],
    ['neither a body ref nor a sealed body', { body: {}, headers: idem }],
    [
      'a handoff target without desktop host mediation',
      { body: { ...validMessage, handoffTarget: { kind: 'session' } }, headers: idem },
    ],
    [
      'a message id without a sealed body',
      { body: { ...validMessage, messageId: MESSAGE_ID }, headers: idem },
    ],
  ])('answers 400 invalid_request for %s', async (_label, options) => {
    const response = await messagesRoute.POST!({ request: send(messagesPath, options), params })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
    expect(calls.some((call) => call.name === 'createMessage')).toBe(false)
  })

  test('answers 400 for a lead turn that also carries a group address request in a group', async () => {
    channelKind = 'group'
    const response = await messagesRoute.POST!({
      request: send(messagesPath, {
        body: {
          ...validMessage,
          groupAddressRequest: { agentIds: [AGENT_ID], schemaVersion: 'group-address/v1' },
          leadTurn: true,
        },
        headers: idem,
      }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
  })

  test('answers 400 for a group address request in a direct channel', async () => {
    const response = await messagesRoute.POST!({
      request: send(messagesPath, {
        body: {
          ...validMessage,
          groupAddressRequest: { agentIds: [AGENT_ID], schemaVersion: 'group-address/v1' },
        },
        headers: idem,
      }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
  })

  test('answers 404, not 400, for a request no writer takes in an unreadable channel', async () => {
    const response = await messagesRoute.POST!({
      request: send(messagesPath, {
        body: {
          ...validMessage,
          groupAddressRequest: { agentIds: [AGENT_ID], schemaVersion: 'group-address/v1' },
        },
        fail: { channelAccess: new Error('Channel unavailable') },
        headers: idem,
      }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
    expect(calls.some((call) => call.name === 'createMessage')).toBe(false)
  })

  test('answers an unknown store failure through the shared conversation table', async () => {
    const response = await messagesRoute.POST!({
      request: send(messagesPath, {
        body: validMessage,
        fail: { createMessage: new Error('boom') },
        headers: idem,
      }),
      params,
    })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual(invalid)
  })

  test('answers a channel lookup failure through the shared conversation table', async () => {
    const response = await messagesRoute.POST!({
      request: send(messagesPath, {
        body: validMessage,
        fail: { getChannel: new Error('lookup down') },
        headers: idem,
      }),
      params,
    })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual(invalid)
  })
})

describe('runtime-node retention cleanup receipt POST', () => {
  const receiptBody = { signed: 'envelope' }

  test('records the receipt and answers its outcome with no-store caching', async () => {
    const response = await receiptRoute.POST!({
      request: send(receiptPath, { body: receiptBody }),
      params: { workspaceId: WORKSPACE_ID, runtimeNodeId: RUNTIME_NODE_ID },
    })
    expect(await snapshot(response)).toEqual({
      body: { outcome: 'recorded', receiptId: 'receipt-1' },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
  })

  test('answers 403 from the desktop origin guard with no-store caching', async () => {
    const response = await receiptRoute.POST!({
      request: send(receiptPath, { body: receiptBody, desktop: true, origin: 'https://evil.test' }),
      params: { workspaceId: WORKSPACE_ID, runtimeNodeId: RUNTIME_NODE_ID },
    })
    expect(response.status).toBe(403)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
  })

  test('answers 404 for ids that are not UUIDs, before reading the body', async () => {
    const response = await receiptRoute.POST!({
      request: send(receiptPath, { body: receiptBody }),
      params: { workspaceId: WORKSPACE_ID, runtimeNodeId: 'node-1' },
    })
    expect(await snapshot(response)).toMatchObject({
      body: { code: 'runtime_node_unavailable' },
      status: 404,
    })
    expect(calls.some((call) => call.name === 'recordRuntimeNodeRetentionReceipt')).toBe(false)
  })

  test('answers 400 invalid_request for malformed or oversized JSON', async () => {
    const malformed = await receiptRoute.POST!({
      request: send(receiptPath, { rawBody: '{nope' }),
      params: { workspaceId: WORKSPACE_ID, runtimeNodeId: RUNTIME_NODE_ID },
    })
    expect(await snapshot(malformed)).toMatchObject({
      body: { code: 'invalid_request' },
      status: 400,
    })
    const oversized = await receiptRoute.POST!({
      request: send(receiptPath, { body: { pad: 'x'.repeat(5000) } }),
      params: { workspaceId: WORKSPACE_ID, runtimeNodeId: RUNTIME_NODE_ID },
    })
    expect(await snapshot(oversized)).toMatchObject({
      body: { code: 'invalid_request' },
      status: 400,
    })
  })

  test.each([
    [
      'a receipt store refusal',
      new actualDb.RuntimeNodeReceiptError(),
      404,
      'runtime_node_unavailable',
    ],
    [
      'an invalid receipt',
      new actualDb.RetentionCleanupError('invalid_input' as never),
      400,
      'invalid_request',
    ],
    [
      'an untrusted receipt',
      new actualDb.RetentionCleanupError('receipt_untrusted' as never),
      404,
      'runtime_node_unavailable',
    ],
    [
      'a retention hold conflict',
      new actualDb.RetentionCleanupError('hold_active' as never),
      409,
      'retention_hold_active',
    ],
    ['an unknown failure', new Error('db down'), 503, 'runtime_node_unavailable'],
  ])('answers %s', async (_label, error, status, code) => {
    const response = await receiptRoute.POST!({
      request: send(receiptPath, { body: receiptBody, fail: { receipt: error } }),
      params: { workspaceId: WORKSPACE_ID, runtimeNodeId: RUNTIME_NODE_ID },
    })
    expect(await snapshot(response)).toMatchObject({ body: { code }, status })
  })
})
