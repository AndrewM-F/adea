// Pins the read-state and search routes' status, headers and JSON body (success and each error
// path) before the W-misc family moves onto the Effect request boundary (adea#286). The DB store
// calls and the principal/authorization seams are replaced; the route modules, the request scope,
// the desktop guard and the response helpers are the real ones.
import { withNativeAuthorityPorts } from './helpers/native-authority-ports'
import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { Effect } from 'effect'

import { requestDatabaseLayer } from '../src/server/effect/database'

const WORKSPACE_ID = '00000000-0000-4000-8000-0000000000aa'
const CHANNEL_ID = '00000000-0000-4000-8000-0000000000cc'
const THREAD_ID = '00000000-0000-4000-8000-0000000000ee'
const PRINCIPAL = { kind: 'user' as const, userId: 'user-1' }
const READ_STATE = [{ channelId: CHANNEL_ID, lastReadSequence: 3, unreadCount: 0 }]
const SEARCH_RESULT = { hits: [{ id: 'message-1' }], total: 1 }

mock.module('server-only', () => ({}))
mock.module('@tanstack/solid-router', () => ({
  createFileRoute: (path: string) => (options: unknown) => ({ path, options }),
}))

// What each seam was asked, and what it should do next.
type Call = { args: unknown[]; name: string }
const calls: Call[] = []
const failures = new Map<string, unknown>()
let principalMode: string | null = null

const actualDb = await import('@adea-ai/db')
mock.module('@adea-ai/db', () => ({
  ...actualDb,
  listReadStateForUser: async (...args: unknown[]) => {
    calls.push({ args, name: 'listReadStateForUser' })
    if (failures.has('store')) throw failures.get('store')
    return READ_STATE
  },
  markAllChannelsRead: async (...args: unknown[]) => {
    calls.push({ args, name: 'markAllChannelsRead' })
    if (failures.has('store')) throw failures.get('store')
    return READ_STATE
  },
  markChannelReadState: async (...args: unknown[]) => {
    calls.push({ args, name: 'markChannelReadState' })
    if (failures.has('store')) throw failures.get('store')
    return READ_STATE
  },
  markThreadReadState: async (...args: unknown[]) => {
    calls.push({ args, name: 'markThreadReadState' })
    if (failures.has('store')) throw failures.get('store')
    return READ_STATE
  },
  searchWorkspaceForUser: async (...args: unknown[]) => {
    calls.push({ args, name: 'searchWorkspaceForUser' })
    if (failures.has('search')) throw failures.get('search')
    return SEARCH_RESULT
  },
}))

const DATABASE = { label: 'application-database' }
const applicationDatabaseMock = () => {
  calls.push({ args: [], name: 'applicationDatabase' })
  return DATABASE
}
mock.module('../src/server/database', () => ({
  provideRequestDatabase: <A, E, R>(program: Effect.Effect<A, E, R>) =>
    Effect.provide(program, requestDatabaseLayer(applicationDatabaseMock)),
}))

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
const readStateRoute = await load(`${base}/read-state`)
const channelRoute = await load(`${base}/read-state/channels/$channelId`)
const threadRoute = await load(`${base}/read-state/threads/$threadRootMessageId`)
const searchRoute = await load(`${base}/search`)

type Options = {
  body?: string | unknown
  headers?: Record<string, string>
  principal?: 'user' | 'temporary' | 'none' | 'outage'
  authz?: 'allow' | 'deny'
  store?: unknown
  search?: unknown
  origin?: string
  desktop?: boolean
}

function send(method: string, path: string, options: Options = {}): Request {
  const headers = new Headers(options.headers ?? {})
  principalMode = options.principal ?? 'user'
  if (options.desktop) headers.set('x-adea-client', 'desktop')
  if (options.origin) headers.set('origin', options.origin)
  if (options.authz === 'deny') failures.set('authorize', 'deny')
  if (options.store !== undefined) failures.set('store', options.store)
  if (options.search !== undefined) failures.set('search', options.search)
  let body: string | undefined
  if (options.body !== undefined) {
    headers.set('content-type', 'application/json')
    body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body)
  }
  return new Request(`https://adea.test${path}`, { body, headers, method })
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

const readPath = `/api/v1/workspaces/${WORKSPACE_ID}/read-state`
const channelPath = `${readPath}/channels/${CHANNEL_ID}`
const threadPath = `${readPath}/threads/${THREAD_ID}`
const searchPath = `/api/v1/workspaces/${WORKSPACE_ID}/search`
const params = { workspaceId: WORKSPACE_ID }
const unavailable = { code: 'workspace_unavailable', message: 'Workspace unavailable' }
const invalid = { code: 'invalid_request', message: 'Invalid request' }
const readStateBody = { readState: READ_STATE }

beforeEach(() => {
  calls.length = 0
  failures.clear()
  principalMode = null
})

describe('read-state GET', () => {
  test('answers the read state with private no-store caching', async () => {
    const response = await readStateRoute.GET!({
      request: send('GET', readPath),
      params,
    })
    expect(await snapshot(response)).toEqual({
      body: readStateBody,
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(calls.find((call) => call.name === 'listReadStateForUser')?.args).toEqual([
      DATABASE,
      WORKSPACE_ID,
      PRINCIPAL,
    ])
    expect(calls.find((call) => call.name === 'authorizeWorkspace')?.args).toEqual([
      'workspace.read',
      WORKSPACE_ID,
    ])
  })

  test('sets the session cookie for a temporary principal', async () => {
    const response = await readStateRoute.GET!({
      request: send('GET', readPath, { principal: 'temporary' }),
      params,
    })
    const snap = await snapshot(response)
    expect(snap.status).toBe(200)
    expect(snap.setCookie).toContain('created-credential')
  })

  test('answers 401 workspace_unavailable without a principal', async () => {
    const response = await readStateRoute.GET!({
      request: send('GET', readPath, { principal: 'none' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 401 })
    expect(calls.some((call) => call.name === 'listReadStateForUser')).toBe(false)
  })

  test('answers 404 workspace_unavailable when the workspace is denied', async () => {
    const response = await readStateRoute.GET!({
      request: send('GET', readPath, { authz: 'deny' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('answers 403 from the desktop origin guard before resolving the principal', async () => {
    const response = await readStateRoute.GET!({
      request: send('GET', readPath, { desktop: true, origin: 'https://evil.test' }),
      params,
    })
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual(unavailable)
    expect(calls.some((call) => call.name === 'resolveWorkspacePrincipal')).toBe(false)
  })

  test('answers 400 invalid_request when the store throws', async () => {
    const response = await readStateRoute.GET!({
      request: send('GET', readPath, { store: new Error('boom') }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
  })

  test('answers 404 when the store reports the workspace unavailable', async () => {
    const response = await readStateRoute.GET!({
      request: send('GET', readPath, { store: new Error('store unavailable') }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('lets a principal resolution failure escape as the original error', async () => {
    await expect(
      readStateRoute.GET!({ request: send('GET', readPath, { principal: 'outage' }), params })
    ).rejects.toThrow('session store down')
  })
})

describe('read-state POST (read_all)', () => {
  test('marks every channel read and answers the read state', async () => {
    const response = await readStateRoute.POST!({
      request: send('POST', readPath, { body: { action: 'read_all' } }),
      params,
    })
    expect(await snapshot(response)).toEqual({
      body: readStateBody,
      cacheControl: null,
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(calls.find((call) => call.name === 'markAllChannelsRead')?.args).toEqual([
      DATABASE,
      WORKSPACE_ID,
      PRINCIPAL,
    ])
    expect(calls.find((call) => call.name === 'authorizeWorkspace')?.args).toEqual([
      'workspace.update',
      WORKSPACE_ID,
    ])
  })

  test.each([
    ['unparseable JSON', '{nope'],
    ['an unknown action', { action: 'read' }],
    ['an extra key', { action: 'read_all', extra: 1 }],
    ['an array', ['read_all']],
    ['null', null],
  ])('answers 400 for %s before any store call', async (_label, body) => {
    const response = await readStateRoute.POST!({
      request: send('POST', readPath, { body }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
    expect(calls.some((call) => call.name === 'markAllChannelsRead')).toBe(false)
  })

  test('answers 400 invalid_request when the store throws', async () => {
    const response = await readStateRoute.POST!({
      request: send('POST', readPath, { body: { action: 'read_all' }, store: new Error('x') }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
  })

  test('answers 404 when the workspace is denied for update', async () => {
    const response = await readStateRoute.POST!({
      request: send('POST', readPath, { authz: 'deny', body: { action: 'read_all' } }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })
})

describe('read-state channel POST', () => {
  test('marks one channel and answers the read state', async () => {
    const response = await channelRoute.POST!({
      request: send('POST', channelPath, { body: { action: 'read', lastReadSequence: 3 } }),
      params: { ...params, channelId: CHANNEL_ID },
    })
    expect(await snapshot(response)).toMatchObject({ body: readStateBody, status: 200 })
    expect(calls.find((call) => call.name === 'markChannelReadState')?.args).toEqual([
      DATABASE,
      WORKSPACE_ID,
      CHANNEL_ID,
      PRINCIPAL,
      'read',
      3,
    ])
  })

  test('answers 404 for a channel id that is not a UUID, before resolving the principal', async () => {
    const response = await channelRoute.POST!({
      request: send('POST', `${readPath}/channels/not-a-uuid`, {
        body: { action: 'read' },
      }),
      params: { ...params, channelId: 'not-a-uuid' },
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
    expect(calls.some((call) => call.name === 'resolveWorkspacePrincipal')).toBe(false)
  })

  test('answers 401 without a principal', async () => {
    const response = await channelRoute.POST!({
      request: send('POST', channelPath, { body: { action: 'read' }, principal: 'none' }),
      params: { ...params, channelId: CHANNEL_ID },
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 401 })
  })

  test.each([
    ['unparseable JSON', '{nope'],
    ['a bad action', { action: 'archive' }],
    ['a bad sequence', { action: 'read', lastReadSequence: -1 }],
    ['a stray channelId', { action: 'read', channelId: CHANNEL_ID }],
  ])('answers 400 for %s', async (_label, body) => {
    const response = await channelRoute.POST!({
      request: send('POST', channelPath, { body }),
      params: { ...params, channelId: CHANNEL_ID },
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
    expect(calls.some((call) => call.name === 'markChannelReadState')).toBe(false)
  })

  test('answers 400 invalid_request when the store throws', async () => {
    const response = await channelRoute.POST!({
      request: send('POST', channelPath, {
        body: { action: 'read' },
        store: new Error('x'),
      }),
      params: { ...params, channelId: CHANNEL_ID },
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
  })
})

describe('read-state thread POST', () => {
  test('marks one thread in its channel and answers the read state', async () => {
    const response = await threadRoute.POST!({
      request: send('POST', threadPath, {
        body: { action: 'unread', channelId: CHANNEL_ID, lastReadSequence: 7 },
      }),
      params: { ...params, threadRootMessageId: THREAD_ID },
    })
    expect(await snapshot(response)).toMatchObject({ body: readStateBody, status: 200 })
    expect(calls.find((call) => call.name === 'markThreadReadState')?.args).toEqual([
      DATABASE,
      WORKSPACE_ID,
      CHANNEL_ID,
      THREAD_ID,
      PRINCIPAL,
      'unread',
      7,
    ])
  })

  test('answers 404 for a thread root id that is not a UUID', async () => {
    const response = await threadRoute.POST!({
      request: send('POST', `${readPath}/threads/nope`, {
        body: { action: 'read', channelId: CHANNEL_ID },
      }),
      params: { ...params, threadRootMessageId: 'nope' },
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('answers 400 when the channel id is missing', async () => {
    const response = await threadRoute.POST!({
      request: send('POST', threadPath, { body: { action: 'read' } }),
      params: { ...params, threadRootMessageId: THREAD_ID },
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
    expect(calls.some((call) => call.name === 'markThreadReadState')).toBe(false)
  })

  test('answers 400 invalid_request when the store throws', async () => {
    const response = await threadRoute.POST!({
      request: send('POST', threadPath, {
        body: { action: 'read', channelId: CHANNEL_ID },
        store: new Error('x'),
      }),
      params: { ...params, threadRootMessageId: THREAD_ID },
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
  })
})

describe('search GET', () => {
  test('answers the search result with private no-store caching', async () => {
    const response = await searchRoute.GET!({
      request: send('GET', `${searchPath}?q=hello&limit=5&offset=10`),
      params,
    })
    expect(await snapshot(response)).toEqual({
      body: SEARCH_RESULT,
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(calls.find((call) => call.name === 'searchWorkspaceForUser')?.args).toEqual([
      DATABASE,
      WORKSPACE_ID,
      PRINCIPAL,
      'hello',
      { limit: 5, offset: 10 },
    ])
  })

  test('passes an empty query and no paging when none is given', async () => {
    await searchRoute.GET!({ request: send('GET', searchPath), params })
    expect(calls.find((call) => call.name === 'searchWorkspaceForUser')?.args).toEqual([
      DATABASE,
      WORKSPACE_ID,
      PRINCIPAL,
      '',
      {},
    ])
  })

  test.each([
    ['limit 0', '?limit=0'],
    ['limit 51', '?limit=51'],
    ['limit not a number', '?limit=abc'],
    ['offset 5001', '?offset=5001'],
    ['negative offset', '?offset=-1'],
  ])('answers 400 for %s before searching', async (_label, query) => {
    const response = await searchRoute.GET!({
      request: send('GET', `${searchPath}${query}`),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
    expect(calls.some((call) => call.name === 'searchWorkspaceForUser')).toBe(false)
  })

  test('answers 404 when the search store reports unavailable', async () => {
    const response = await searchRoute.GET!({
      request: send('GET', `${searchPath}?q=x`, { search: new Error('index unavailable') }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('answers 400 for any other search failure', async () => {
    const response = await searchRoute.GET!({
      request: send('GET', `${searchPath}?q=x`, { search: new Error('syntax') }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
  })

  test('answers 404 when the workspace is denied', async () => {
    const response = await searchRoute.GET!({
      request: send('GET', `${searchPath}?q=x`, { authz: 'deny' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })
})
