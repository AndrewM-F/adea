// Pins the channel and message routes' status, headers and JSON body (success and each error path)
// before the channel family moves onto the Effect request boundary (adea#286). The DB store calls
// and the principal/authorization seams are replaced; the route modules, the request scope, the
// desktop guard and the response helpers are the real ones. A store call that throws is pinned too:
// the route either answers it (conversation error table) or lets it reject (a defect).
import { withNativeAuthorityPorts } from './helpers/native-authority-ports'
import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { Effect } from 'effect'

import { requestDatabaseLayer } from '../src/server/effect/database'

const WORKSPACE_ID = '00000000-0000-4000-8000-0000000000aa'
const CHANNEL_ID = '00000000-0000-4000-8000-0000000000c1'
const MESSAGE_ID = '00000000-0000-4000-8000-0000000000d1'
const AGENT_ID = '00000000-0000-4000-8000-0000000000e1'
const PROJECT_ID = '00000000-0000-4000-8000-0000000000f1'
const TASK_ID = '00000000-0000-4000-8000-00000000007a'
const CONTENT_ID = '00000000-0000-4000-8000-0000000000b1'
const USER_ID = '00000000-0000-4000-8000-0000000000a2'
const PRINCIPAL = { kind: 'user' as const, userId: 'user-1' }
const CHANNEL = { id: CHANNEL_ID, kind: 'group', title: 'Team', version: 3 }
const DIRECT_CHANNEL = { id: CHANNEL_ID, kind: 'direct_agent', title: 'Ada', version: 3 }
const MESSAGE = { id: MESSAGE_ID, sequence: 4, version: 2 }
const MESSAGE_PAGE = { messages: [MESSAGE], nextAfterSequence: 4 }

mock.module('server-only', () => ({}))
// The router's hooks are named here too: a module another test file loads in the same run imports
// them, and a mock that leaves them out fails that file's link step.
mock.module('@tanstack/solid-router', () => ({
  createFileRoute: (path: string) => (options: unknown) => ({ path, options }),
  useNavigate: () => () => undefined,
  useRouter: () => ({}),
  useSearch: () => ({}),
}))

type Call = { args: unknown[]; name: string }
const calls: Call[] = []
const failures = new Map<string, unknown>()
// Per-test overrides of what a store call returns (keyed by function name).
const returns = new Map<string, unknown>()
let principalMode: string | null = null
let writeAllowed = true

/** A store seam: records the call, throws what the test set for it, or returns its value. */
function seam(name: string, fallback: unknown) {
  return async (...args: unknown[]) => {
    calls.push({ args, name })
    if (failures.has(name)) throw failures.get(name)
    return returns.has(name) ? returns.get(name) : fallback
  }
}

const actualDb = await import('@adea-ai/db')
mock.module('@adea-ai/db', () => ({
  ...actualDb,
  archiveChannel: seam('archiveChannel', CHANNEL),
  convertDirectConversationToGroup: seam('convertDirectConversationToGroup', {
    channel: CHANNEL,
  }),
  createDirectAgentChannel: seam('createDirectAgentChannel', CHANNEL),
  createDirectAgentTopic: seam('createDirectAgentTopic', CHANNEL),
  createGroupChannelFromSelection: seam('createGroupChannelFromSelection', { channel: CHANNEL }),
  createProjectChannel: seam('createProjectChannel', CHANNEL),
  deleteMessage: seam('deleteMessage', MESSAGE),
  editMessage: seam('editMessage', MESSAGE),
  findGroupParticipationGrant: seam('findGroupParticipationGrant', {
    grantId: 'grant-1',
    kind: 'enlistment',
  }),
  findGroupSharingGrant: seam('findGroupSharingGrant', {
    grantId: 'grant-2',
    kind: 'sharing',
    revision: 2,
  }),
  getChannelForUser: seam('getChannelForUser', CHANNEL),
  getMessageForUser: seam('getMessageForUser', MESSAGE),
  listChannelsForUser: seam('listChannelsForUser', [CHANNEL]),
  listMessagesForUser: seam('listMessagesForUser', MESSAGE_PAGE),
  loadGroupAdmission: seam('loadGroupAdmission', { admitted: true }),
  readGroupStandingModel: seam('readGroupStandingModel', { channelId: CHANNEL_ID, members: [] }),
  revokeGroupGrant: seam('revokeGroupGrant', { revoked: true }),
  setChannelParticipants: seam('setChannelParticipants', CHANNEL),
  setGroupChannelParticipantsFromSelection: seam('setGroupChannelParticipantsFromSelection', {
    channel: CHANNEL,
  }),
  shareGroupHistory: seam('shareGroupHistory', { shared: true }),
  updateChannel: seam('updateChannel', CHANNEL),
}))

const DATABASE = { label: 'application-database' }
const openDatabase = () => {
  calls.push({ args: [], name: 'applicationDatabase' })
  return DATABASE
}
mock.module('../src/server/database', () => ({
  provideRequestDatabase: <A, E, R>(program: Effect.Effect<A, E, R>) =>
    Effect.provide(program, requestDatabaseLayer(openDatabase)),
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
    authorizeConversationWrite: async (
      _principal: unknown,
      workspaceId: string,
      target: Record<string, string>
    ) => {
      calls.push({ args: [workspaceId, target], name: 'authorizeConversationWrite' })
      return writeAllowed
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
const channelsRoute = await load(`${base}/channels`)
const channelRoute = await load(`${base}/channels/$channelId`)
const messageRoute = await load(`${base}/messages/$messageId`)
const channelMessagesRoute = await load(`${base}/channels/$channelId/messages`)
const standingRoute = await load(`${base}/channels/$channelId/standing`)
const participantsRoute = await load(`${base}/channels/$channelId/participants`)
const revocationsRoute = await load(`${base}/channels/$channelId/revocations`)
const sharesRoute = await load(`${base}/channels/$channelId/shares`)

type Options = {
  authz?: 'allow' | 'deny'
  body?: string | unknown
  desktop?: boolean
  fail?: Record<string, unknown>
  headers?: Record<string, string>
  origin?: string
  principal?: 'user' | 'temporary' | 'none' | 'outage'
  returns?: Record<string, unknown>
  writeAllowed?: boolean
}

function send(method: string, path: string, options: Options = {}): Request {
  const headers = new Headers(options.headers)
  // Each request sets its own seams: nothing a previous request in the same test set carries over.
  failures.clear()
  returns.clear()
  principalMode = options.principal ?? 'user'
  writeAllowed = options.writeAllowed ?? true
  if (options.desktop) headers.set('x-adea-client', 'desktop')
  if (options.origin) headers.set('origin', options.origin)
  if (options.authz === 'deny') failures.set('authorize', 'deny')
  for (const [name, error] of Object.entries(options.fail ?? {})) failures.set(name, error)
  for (const [name, value] of Object.entries(options.returns ?? {})) returns.set(name, value)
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

/** The route's answer, or the value it rejected with (a defect the Worker entry rethrows). */
async function settle(promise: Promise<Response>) {
  try {
    return await snapshot(await promise)
  } catch (error) {
    return { thrown: error instanceof Error ? error.message : String(error) }
  }
}

const channelPath = `/api/v1/workspaces/${WORKSPACE_ID}/channels`
const channelOne = `${channelPath}/${CHANNEL_ID}`
const messagesPath = `${channelOne}/messages`
const messageOne = `/api/v1/workspaces/${WORKSPACE_ID}/messages/${MESSAGE_ID}`
const context = (params: Record<string, string> = {}) => ({ workspaceId: WORKSPACE_ID, ...params })

const page = (query = '') => `${messagesPath}${query}`
const IDEM = { 'idempotency-key': 'key-1' }
const VERSION = { 'if-match': '3' }

beforeEach(() => {
  calls.length = 0
  failures.clear()
  returns.clear()
  principalMode = null
  writeAllowed = true
})

const UNAVAILABLE = { code: 'workspace_unavailable', message: 'Workspace unavailable' }
const INVALID = { code: 'invalid_request', message: 'Invalid request' }

describe('channel list and create (channels.ts)', () => {
  test('GET lists the readable channels, uncached', async () => {
    const r = await settle(
      channelsRoute.GET({ request: send('GET', channelPath), params: context() })
    )
    expect(r).toEqual({
      body: [CHANNEL],
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
  })

  test('GET without a principal is 401; a denied read is 404', async () => {
    const none = await settle(
      channelsRoute.GET({
        request: send('GET', channelPath, { principal: 'none' }),
        params: context(),
      })
    )
    expect(none.status).toBe(401)
    expect(none.body).toEqual(UNAVAILABLE)
    const denied = await settle(
      channelsRoute.GET({ request: send('GET', channelPath, { authz: 'deny' }), params: context() })
    )
    expect(denied.status).toBe(404)
    expect(denied.body).toEqual(UNAVAILABLE)
  })

  test('GET: a store throw is a defect and rejects unchanged', async () => {
    const r = await settle(
      channelsRoute.GET({
        request: send('GET', channelPath, { fail: { listChannelsForUser: new Error('boom') } }),
        params: context(),
      })
    )
    expect(r).toEqual({ thrown: 'boom' })
  })

  test('GET from an untrusted desktop origin answers the guard', async () => {
    const r = await settle(
      channelsRoute.GET({
        request: send('GET', channelPath, { desktop: true, origin: 'https://evil.test' }),
        params: context(),
      })
    )
    expect(calls.some((c) => c.name === 'resolveWorkspacePrincipal')).toBe(false)
    expect(r.status).toBeGreaterThanOrEqual(400)
  })

  test('POST creates a project channel (201) and forwards the idempotency key and task', async () => {
    const r = await settle(
      channelsRoute.POST({
        request: send('POST', channelPath, {
          body: { kind: 'project', projectId: PROJECT_ID, taskId: TASK_ID, title: 'Team' },
          headers: IDEM,
        }),
        params: context(),
      })
    )
    expect(r).toEqual({
      body: { channel: CHANNEL },
      cacheControl: null,
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 201,
    })
    const call = calls.find((c) => c.name === 'createProjectChannel')
    expect(call?.args[2]).toBe(PROJECT_ID)
    expect(call?.args[4]).toEqual({ idempotencyKey: 'key-1', taskId: TASK_ID, title: 'Team' })
  })

  test('POST creates a new direct topic (201) and an existing direct channel (201)', async () => {
    const topic = await settle(
      channelsRoute.POST({
        request: send('POST', channelPath, {
          body: {
            agentId: AGENT_ID,
            kind: 'direct_agent',
            mode: 'new_topic',
            projectId: PROJECT_ID,
            title: 'Ada',
          },
          headers: IDEM,
        }),
        params: context(),
      })
    )
    expect(topic.status).toBe(201)
    expect(calls.some((c) => c.name === 'createDirectAgentTopic')).toBe(true)
    const direct = await settle(
      channelsRoute.POST({
        request: send('POST', channelPath, {
          body: { agentId: AGENT_ID, kind: 'direct_agent', title: 'Ada' },
          headers: { 'idempotency-key': `direct-agent:${AGENT_ID}` },
        }),
        params: context(),
      })
    )
    expect(direct).toMatchObject({ body: { channel: CHANNEL }, status: 201 })
  })

  test('POST direct with a foreign idempotency key is 400 and writes nothing', async () => {
    const r = await settle(
      channelsRoute.POST({
        request: send('POST', channelPath, {
          body: { agentId: AGENT_ID, kind: 'direct_agent', title: 'Ada' },
          headers: IDEM,
        }),
        params: context(),
      })
    )
    expect(r).toMatchObject({ body: INVALID, status: 400 })
    expect(calls.some((c) => c.name === 'createDirectAgentChannel')).toBe(false)
  })

  test('POST creates a group with a qualified selection (201)', async () => {
    const r = await settle(
      channelsRoute.POST({
        request: send('POST', channelPath, {
          body: {
            channelId: CHANNEL_ID,
            kind: 'group',
            projectId: PROJECT_ID,
            selection: { humans: [USER_ID] },
            title: 'Team',
          },
          headers: IDEM,
        }),
        params: context(),
      })
    )
    expect(r).toMatchObject({ body: { channel: CHANNEL }, status: 201 })
    const call = calls.find((c) => c.name === 'createGroupChannelFromSelection')
    expect(call?.args[2]).toEqual(PRINCIPAL)
    expect(call?.args[3]).toMatchObject({
      channelId: CHANNEL_ID,
      idempotencyKey: 'key-1',
      projectId: PROJECT_ID,
      selection: { agents: [], humans: [USER_ID] },
      title: 'Team',
    })
  })

  test('POST group without a channel id still creates one (201)', async () => {
    const r = await settle(
      channelsRoute.POST({
        request: send('POST', channelPath, {
          body: { kind: 'group', title: 'Team' },
          headers: IDEM,
        }),
        params: context(),
      })
    )
    expect(r.status).toBe(201)
    const call = calls.find((c) => c.name === 'createGroupChannelFromSelection')
    // Its id then follows from the idempotency key, so a request sent again finds the same group.
    expect(call?.args[3]).toMatchObject({ idempotencyKey: 'key-1' })
    expect(call?.args[3]).not.toHaveProperty('channelId')
    expect(call?.args[3]).not.toHaveProperty('projectId')
  })

  test('POST refuses malformed input with 400 and writes nothing', async () => {
    const cases: Options[] = [
      { body: '{not json', headers: IDEM },
      { body: { kind: 'project', projectId: PROJECT_ID, title: 'Team' } },
      {
        body: { kind: 'project', projectId: PROJECT_ID, title: 'Team' },
        headers: { 'idempotency-key': 'x'.repeat(129) },
      },
      { body: { kind: 'other', title: 'Team' }, headers: IDEM },
      { body: { kind: 'project', projectId: PROJECT_ID, title: '   ' }, headers: IDEM },
      { body: { kind: 'project', projectId: PROJECT_ID, title: 'y'.repeat(121) }, headers: IDEM },
      { body: { kind: 'project', title: 'Team' }, headers: IDEM },
      {
        body: { kind: 'project', projectId: PROJECT_ID, taskId: 'bad', title: 'Team' },
        headers: IDEM,
      },
      { body: { kind: 'group', selection: { humans: ['bad'] }, title: 'Team' }, headers: IDEM },
      { body: { kind: 'group', taskId: TASK_ID, title: 'Team' }, headers: IDEM },
      { body: { kind: 'group', projectId: 'bad', title: 'Team' }, headers: IDEM },
      { body: { kind: 'group', grants: [], title: 'Team' }, headers: IDEM },
      { body: { agentId: 'bad', kind: 'direct_agent', title: 'Ada' }, headers: IDEM },
      {
        body: { agentId: AGENT_ID, kind: 'direct_agent', mode: 'other', title: 'Ada' },
        headers: IDEM,
      },
      { body: { agentId: AGENT_ID, kind: 'direct_agent', extra: 1, title: 'Ada' }, headers: IDEM },
    ]
    for (const options of cases) {
      const r = await settle(
        channelsRoute.POST({ request: send('POST', channelPath, options), params: context() })
      )
      expect(r).toMatchObject({ body: INVALID, status: 400 })
    }
    expect(calls.some((c) => c.name.startsWith('create'))).toBe(false)
  })

  test('POST maps each conversation error the way the table always has', async () => {
    const group = Object.assign(new Error('Group grant rejected'), {
      name: 'GroupCreationError',
      rejections: [{ reason: 'no standing' }],
    })
    const cases: [unknown, number, unknown][] = [
      [
        new Error('Project read-only'),
        403,
        { code: 'project_read_only', message: 'Project read-only' },
      ],
      [
        new Error('Channel version conflict'),
        409,
        { code: 'conversation_conflict', message: 'Channel version conflict' },
      ],
      [new Error('Channel unavailable'), 404, UNAVAILABLE],
      [new Error('Plan citations invalid'), 400, INVALID],
      [
        group,
        400,
        {
          code: 'group_grant_rejected',
          message: 'Group grant rejected',
          rejections: [{ reason: 'no standing' }],
        },
      ],
      [new Error('something else'), 400, INVALID],
      ['a string', 400, INVALID],
    ]
    for (const [error, status, body] of cases) {
      const r = await settle(
        channelsRoute.POST({
          request: send('POST', channelPath, {
            body: { kind: 'project', projectId: PROJECT_ID, title: 'Team' },
            fail: { createProjectChannel: error },
            headers: IDEM,
          }),
          params: context(),
        })
      )
      expect(r).toMatchObject({ body, status })
    }
  })

  test('POST: an unauthenticated or denied caller is refused before the body is read', async () => {
    const none = await settle(
      channelsRoute.POST({
        request: send('POST', channelPath, {
          body: { kind: 'project' },
          headers: IDEM,
          principal: 'none',
        }),
        params: context(),
      })
    )
    expect(none).toMatchObject({ body: UNAVAILABLE, status: 401 })
    const denied = await settle(
      channelsRoute.POST({
        request: send('POST', channelPath, {
          authz: 'deny',
          body: { kind: 'project' },
          headers: IDEM,
        }),
        params: context(),
      })
    )
    expect(denied).toMatchObject({ body: UNAVAILABLE, status: 404 })
  })
})

describe('channel detail (channels/$channelId.ts)', () => {
  test('GET returns the channel, uncached', async () => {
    const r = await settle(
      channelRoute.GET({
        request: send('GET', channelOne),
        params: context({ channelId: CHANNEL_ID }),
      })
    )
    expect(r).toEqual({
      body: { channel: CHANNEL },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
  })

  test('GET answers 404 (not 401) when there is no principal, and 404 when denied', async () => {
    const none = await settle(
      channelRoute.GET({
        request: send('GET', channelOne, { principal: 'none' }),
        params: context({ channelId: CHANNEL_ID }),
      })
    )
    expect(none).toMatchObject({ body: UNAVAILABLE, status: 404 })
    const denied = await settle(
      channelRoute.GET({
        request: send('GET', channelOne, { authz: 'deny' }),
        params: context({ channelId: CHANNEL_ID }),
      })
    )
    expect(denied).toMatchObject({ body: UNAVAILABLE, status: 404 })
  })

  test('GET maps a missing channel to 404 and any other store error to 400', async () => {
    const missing = await settle(
      channelRoute.GET({
        request: send('GET', channelOne, {
          fail: { getChannelForUser: new Error('Channel unavailable') },
        }),
        params: context({ channelId: CHANNEL_ID }),
      })
    )
    expect(missing).toMatchObject({ body: UNAVAILABLE, status: 404 })
    const other = await settle(
      channelRoute.GET({
        request: send('GET', channelOne, { fail: { getChannelForUser: new Error('boom') } }),
        params: context({ channelId: CHANNEL_ID }),
      })
    )
    expect(other).toMatchObject({ body: INVALID, status: 400 })
  })

  test('PATCH updates with the expected version (200, no cache header)', async () => {
    const r = await settle(
      channelRoute.PATCH({
        request: send('PATCH', channelOne, { body: { title: 'Renamed' }, headers: VERSION }),
        params: context({ channelId: CHANNEL_ID }),
      })
    )
    expect(r).toEqual({
      body: { channel: CHANNEL },
      cacheControl: null,
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(calls.find((c) => c.name === 'updateChannel')?.args.at(-1)).toBe(3)
  })

  test('PATCH refuses a missing version, an empty body or invalid fields with 400', async () => {
    const cases: Options[] = [
      { body: { title: 'Renamed' } },
      { body: {}, headers: VERSION },
      { body: '{bad', headers: VERSION },
      { body: { title: 'y'.repeat(121) }, headers: VERSION },
      { body: { visibility: 'public' }, headers: VERSION },
      { body: { taskId: 'bad' }, headers: VERSION },
      { body: { title: 7 }, headers: VERSION },
    ]
    for (const options of cases) {
      const r = await settle(
        channelRoute.PATCH({
          request: send('PATCH', channelOne, options),
          params: context({ channelId: CHANNEL_ID }),
        })
      )
      expect(r).toMatchObject({ body: INVALID, status: 400 })
    }
    expect(calls.some((c) => c.name === 'updateChannel')).toBe(false)
  })

  test('PATCH: a denied write is 404; a store version conflict is 409', async () => {
    const denied = await settle(
      channelRoute.PATCH({
        request: send('PATCH', channelOne, {
          authz: 'deny',
          body: { title: 'x' },
          headers: VERSION,
        }),
        params: context({ channelId: CHANNEL_ID }),
      })
    )
    expect(denied).toMatchObject({ body: UNAVAILABLE, status: 404 })
    const conflict = await settle(
      channelRoute.PATCH({
        request: send('PATCH', channelOne, {
          body: { title: 'x' },
          fail: { updateChannel: new Error('channel version conflict') },
          headers: VERSION,
        }),
        params: context({ channelId: CHANNEL_ID }),
      })
    )
    expect(conflict).toMatchObject({
      body: { code: 'conversation_conflict', message: 'channel version conflict' },
      status: 409,
    })
    const none = await settle(
      channelRoute.PATCH({
        request: send('PATCH', channelOne, {
          body: { title: 'x' },
          headers: VERSION,
          principal: 'none',
        }),
        params: context({ channelId: CHANNEL_ID }),
      })
    )
    expect(none).toMatchObject({ body: UNAVAILABLE, status: 404 })
  })

  test('DELETE archives with the expected version (200), and refuses a missing version (400)', async () => {
    const r = await settle(
      channelRoute.DELETE({
        request: send('DELETE', channelOne, { headers: VERSION }),
        params: context({ channelId: CHANNEL_ID }),
      })
    )
    expect(r).toMatchObject({ body: { channel: CHANNEL }, status: 200 })
    expect(calls.find((c) => c.name === 'archiveChannel')?.args.at(-1)).toBe(3)
    const missing = await settle(
      channelRoute.DELETE({
        request: send('DELETE', channelOne),
        params: context({ channelId: CHANNEL_ID }),
      })
    )
    expect(missing).toMatchObject({ body: INVALID, status: 400 })
  })

  test('DELETE: a denied caller is 404, a version conflict is 409, other failures are 400', async () => {
    const denied = await settle(
      channelRoute.DELETE({
        request: send('DELETE', channelOne, { authz: 'deny', headers: VERSION }),
        params: context({ channelId: CHANNEL_ID }),
      })
    )
    expect(denied).toMatchObject({ body: UNAVAILABLE, status: 404 })
    const conflict = await settle(
      channelRoute.DELETE({
        request: send('DELETE', channelOne, {
          fail: { archiveChannel: new Error('x version conflict') },
          headers: VERSION,
        }),
        params: context({ channelId: CHANNEL_ID }),
      })
    )
    expect(conflict).toMatchObject({ status: 409 })
    const other = await settle(
      channelRoute.DELETE({
        request: send('DELETE', channelOne, {
          fail: { archiveChannel: new Error('boom') },
          headers: VERSION,
        }),
        params: context({ channelId: CHANNEL_ID }),
      })
    )
    expect(other).toMatchObject({ body: INVALID, status: 400 })
  })
})

describe('message detail (messages/$messageId.ts)', () => {
  test('GET returns the message, uncached', async () => {
    const r = await settle(
      messageRoute.GET({
        request: send('GET', messageOne),
        params: context({ messageId: MESSAGE_ID }),
      })
    )
    expect(r).toEqual({
      body: { message: MESSAGE },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
  })

  test('GET: no principal is 401; denied is 404; a missing message is 404; another failure is 400', async () => {
    const p = { messageId: MESSAGE_ID }
    expect(
      await settle(
        messageRoute.GET({
          request: send('GET', messageOne, { principal: 'none' }),
          params: context(p),
        })
      )
    ).toMatchObject({ body: UNAVAILABLE, status: 401 })
    expect(
      await settle(
        messageRoute.GET({
          request: send('GET', messageOne, { authz: 'deny' }),
          params: context(p),
        })
      )
    ).toMatchObject({ body: UNAVAILABLE, status: 404 })
    expect(
      await settle(
        messageRoute.GET({
          request: send('GET', messageOne, {
            fail: { getMessageForUser: new Error('Message unavailable') },
          }),
          params: context(p),
        })
      )
    ).toMatchObject({ body: UNAVAILABLE, status: 404 })
    expect(
      await settle(
        messageRoute.GET({
          request: send('GET', messageOne, { fail: { getMessageForUser: new Error('boom') } }),
          params: context(p),
        })
      )
    ).toMatchObject({ body: INVALID, status: 400 })
  })

  test('PATCH edits a body reference with the expected version (200)', async () => {
    const r = await settle(
      messageRoute.PATCH({
        request: send('PATCH', messageOne, {
          body: { bodyContentRefId: CONTENT_ID },
          headers: VERSION,
        }),
        params: context({ messageId: MESSAGE_ID }),
      })
    )
    expect(r).toEqual({
      body: { message: MESSAGE },
      cacheControl: null,
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(calls.find((c) => c.name === 'editMessage')?.args.at(-1)).toBe(3)
  })

  test('PATCH refuses plain text, a missing version, an unsealed or an ambiguous body with 400', async () => {
    const cases: Options[] = [
      { body: { bodyContentRefId: CONTENT_ID } },
      { body: { bodyContentRefId: CONTENT_ID, bodyText: 'hi' }, headers: VERSION },
      { body: { bodyContentRefId: CONTENT_ID, bodySealed: { field: 'body' } }, headers: VERSION },
      { body: {}, headers: VERSION },
      { body: '{bad', headers: VERSION },
      { body: { bodySealed: { field: 'body', messageId: MESSAGE_ID } }, headers: VERSION },
    ]
    for (const options of cases) {
      const r = await settle(
        messageRoute.PATCH({
          request: send('PATCH', messageOne, options),
          params: context({ messageId: MESSAGE_ID }),
        })
      )
      expect(r).toMatchObject({ body: INVALID, status: 400 })
    }
    expect(calls.some((c) => c.name === 'editMessage')).toBe(false)
  })

  test('PATCH: no principal is 401; a denied write is 404; a version conflict is 409', async () => {
    const p = { messageId: MESSAGE_ID }
    const body = { bodyContentRefId: CONTENT_ID }
    expect(
      await settle(
        messageRoute.PATCH({
          request: send('PATCH', messageOne, { body, headers: VERSION, principal: 'none' }),
          params: context(p),
        })
      )
    ).toMatchObject({ body: UNAVAILABLE, status: 401 })
    expect(
      await settle(
        messageRoute.PATCH({
          request: send('PATCH', messageOne, { body, headers: VERSION, writeAllowed: false }),
          params: context(p),
        })
      )
    ).toMatchObject({ body: UNAVAILABLE, status: 404 })
    expect(
      await settle(
        messageRoute.PATCH({
          request: send('PATCH', messageOne, {
            body,
            fail: { editMessage: new Error('message version conflict') },
            headers: VERSION,
          }),
          params: context(p),
        })
      )
    ).toMatchObject({
      body: { code: 'conversation_conflict', message: 'message version conflict' },
      status: 409,
    })
  })

  test('DELETE deletes with the expected version (200); missing version is 400; denied write is 404', async () => {
    const p = { messageId: MESSAGE_ID }
    expect(
      await settle(
        messageRoute.DELETE({
          request: send('DELETE', messageOne, { headers: VERSION }),
          params: context(p),
        })
      )
    ).toMatchObject({ body: { message: MESSAGE }, status: 200 })
    expect(
      await settle(messageRoute.DELETE({ request: send('DELETE', messageOne), params: context(p) }))
    ).toMatchObject({ body: INVALID, status: 400 })
    expect(
      await settle(
        messageRoute.DELETE({
          request: send('DELETE', messageOne, { headers: VERSION, writeAllowed: false }),
          params: context(p),
        })
      )
    ).toMatchObject({ body: UNAVAILABLE, status: 404 })
    expect(
      await settle(
        messageRoute.DELETE({
          request: send('DELETE', messageOne, {
            fail: { deleteMessage: new Error('boom') },
            headers: VERSION,
          }),
          params: context(p),
        })
      )
    ).toMatchObject({ body: INVALID, status: 400 })
  })
})

describe('channel message history (channels/$channelId/messages.ts GET)', () => {
  const p = { channelId: CHANNEL_ID }

  test('GET pages the history uncached, forwarding the parsed query', async () => {
    const r = await settle(
      channelMessagesRoute.GET({
        request: send('GET', page('?limit=5&tail=true&threadRootMessageId=' + MESSAGE_ID)),
        params: context(p),
      })
    )
    expect(r).toEqual({
      body: MESSAGE_PAGE,
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    const call = calls.find((c) => c.name === 'listMessagesForUser')
    expect(call?.args[2]).toBe(CHANNEL_ID)
    expect(call?.args[3]).toEqual(PRINCIPAL)
    expect(call?.args[4]).toEqual({
      afterSequence: undefined,
      beforeSequence: undefined,
      limit: 5,
      tail: true,
      threadRootMessageId: MESSAGE_ID,
    })
  })

  test('GET refuses malformed paging with 400 and reads nothing', async () => {
    const queries = [
      '?afterSequence=-1',
      '?beforeSequence=0',
      '?afterSequence=1&beforeSequence=2',
      '?tail=false',
      '?limit=0',
      '?limit=101',
      '?threadRootMessageId=nope',
      '?limit=1.5',
    ]
    for (const query of queries) {
      const r = await settle(
        channelMessagesRoute.GET({ request: send('GET', page(query)), params: context(p) })
      )
      expect(r).toMatchObject({ body: INVALID, status: 400 })
    }
    expect(calls.some((c) => c.name === 'listMessagesForUser')).toBe(false)
  })

  test('GET: no principal is 401, denied is 404, a missing channel is 404, other failures 400', async () => {
    expect(
      await settle(
        channelMessagesRoute.GET({
          request: send('GET', page(), { principal: 'none' }),
          params: context(p),
        })
      )
    ).toMatchObject({ body: UNAVAILABLE, status: 401 })
    expect(
      await settle(
        channelMessagesRoute.GET({
          request: send('GET', page(), { authz: 'deny' }),
          params: context(p),
        })
      )
    ).toMatchObject({ body: UNAVAILABLE, status: 404 })
    expect(
      await settle(
        channelMessagesRoute.GET({
          request: send('GET', page(), {
            fail: { listMessagesForUser: new Error('Channel unavailable') },
          }),
          params: context(p),
        })
      )
    ).toMatchObject({ body: UNAVAILABLE, status: 404 })
    expect(
      await settle(
        channelMessagesRoute.GET({
          request: send('GET', page(), { fail: { listMessagesForUser: new Error('boom') } }),
          params: context(p),
        })
      )
    ).toMatchObject({ body: INVALID, status: 400 })
  })
})

describe('group standing (channels/$channelId/standing.ts)', () => {
  const p = { channelId: CHANNEL_ID }
  const url = `${channelOne}/standing`

  test('GET reads the requester standing, uncached as the route always answered', async () => {
    const r = await settle(standingRoute.GET({ request: send('GET', url), params: context(p) }))
    expect(r).toMatchObject({
      body: { standing: { channelId: CHANNEL_ID, members: [] } },
      status: 200,
    })
    expect(calls.find((c) => c.name === 'readGroupStandingModel')?.args[1]).toMatchObject({
      channelId: CHANNEL_ID,
      requester: PRINCIPAL,
      workspaceId: WORKSPACE_ID,
    })
  })

  test('GET: no principal is 401, denied is 404, a refused group is 404, another failure is 400', async () => {
    expect(
      await settle(
        standingRoute.GET({ request: send('GET', url, { principal: 'none' }), params: context(p) })
      )
    ).toMatchObject({ body: UNAVAILABLE, status: 401 })
    expect(
      await settle(
        standingRoute.GET({ request: send('GET', url, { authz: 'deny' }), params: context(p) })
      )
    ).toMatchObject({ body: UNAVAILABLE, status: 404 })
    expect(
      await settle(
        standingRoute.GET({
          request: send('GET', url, {
            fail: { readGroupStandingModel: new Error('Channel unavailable') },
          }),
          params: context(p),
        })
      )
    ).toMatchObject({ body: UNAVAILABLE, status: 404 })
    expect(
      await settle(
        standingRoute.GET({
          request: send('GET', url, { fail: { readGroupStandingModel: new Error('boom') } }),
          params: context(p),
        })
      )
    ).toMatchObject({ body: INVALID, status: 400 })
  })
})

describe('participants (channels/$channelId/participants.ts)', () => {
  const p = { channelId: CHANNEL_ID }
  const url = `${channelOne}/participants`
  const user = { kind: 'user', userId: USER_ID }
  const selection = { humans: [USER_ID] }

  test('a group roster replacement from a selection (200)', async () => {
    const r = await settle(
      participantsRoute.POST({
        request: send('POST', url, { body: { selection }, headers: VERSION }),
        params: context(p),
      })
    )
    expect(r).toMatchObject({ body: { channel: CHANNEL }, status: 200 })
    expect(
      calls.find((c) => c.name === 'setGroupChannelParticipantsFromSelection')?.args[3]
    ).toEqual(PRINCIPAL)
  })

  test('a direct conversation with a selection is converted in place (200)', async () => {
    const r = await settle(
      participantsRoute.POST({
        request: send('POST', url, {
          body: { selection },
          headers: VERSION,
          returns: { getChannelForUser: DIRECT_CHANNEL },
        }),
        params: context(p),
      })
    )
    expect(r).toMatchObject({ body: { channel: CHANNEL }, status: 200 })
    expect(calls.some((c) => c.name === 'convertDirectConversationToGroup')).toBe(true)
  })

  test('a plain roster replaces participants (200)', async () => {
    const r = await settle(
      participantsRoute.POST({
        request: send('POST', url, {
          body: { participants: [user] },
          headers: VERSION,
          returns: { getChannelForUser: { ...DIRECT_CHANNEL, kind: 'project' } },
        }),
        params: context(p),
      })
    )
    expect(r).toMatchObject({ body: { channel: CHANNEL }, status: 200 })
    expect(calls.find((c) => c.name === 'setChannelParticipants')?.args[4]).toEqual([user])
  })

  test('malformed rosters are 400 and write nothing', async () => {
    const group = { returns: { getChannelForUser: CHANNEL } }
    const plain = { returns: { getChannelForUser: { ...DIRECT_CHANNEL, kind: 'project' } } }
    const cases: Options[] = [
      { ...group, body: { participants: [user] }, headers: VERSION },
      { ...group, body: { selection, extra: 1 }, headers: VERSION },
      { ...group, body: { selection: { humans: ['bad'] } }, headers: VERSION },
      { ...group, body: {}, headers: VERSION },
      { ...group, body: { selection } },
      { ...plain, body: { participants: [user], selection }, headers: VERSION },
      { ...plain, body: { participants: [{ kind: 'user' }] }, headers: VERSION },
      { ...plain, body: { participants: 'nope' }, headers: VERSION },
      { ...plain, body: '{bad', headers: VERSION },
    ]
    for (const options of cases) {
      const r = await settle(
        participantsRoute.POST({ request: send('POST', url, options), params: context(p) })
      )
      expect(r).toMatchObject({ body: INVALID, status: 400 })
    }
    expect(calls.some((c) => c.name.startsWith('set') || c.name.startsWith('convert'))).toBe(false)
  })

  test('no principal is 401; denied is 404; a version conflict is 409; a missing channel is 404', async () => {
    const body = { participants: [user] }
    expect(
      await settle(
        participantsRoute.POST({
          request: send('POST', url, { body, headers: VERSION, principal: 'none' }),
          params: context(p),
        })
      )
    ).toMatchObject({ body: UNAVAILABLE, status: 401 })
    expect(
      await settle(
        participantsRoute.POST({
          request: send('POST', url, { body, headers: VERSION, authz: 'deny' }),
          params: context(p),
        })
      )
    ).toMatchObject({ body: UNAVAILABLE, status: 404 })
    expect(
      await settle(
        participantsRoute.POST({
          request: send('POST', url, {
            body,
            headers: VERSION,
            returns: { getChannelForUser: { ...DIRECT_CHANNEL, kind: 'project' } },
            fail: { setChannelParticipants: new Error('participants version conflict') },
          }),
          params: context(p),
        })
      )
    ).toMatchObject({
      body: { code: 'conversation_conflict', message: 'participants version conflict' },
      status: 409,
    })
    expect(
      await settle(
        participantsRoute.POST({
          request: send('POST', url, {
            body,
            headers: VERSION,
            fail: { getChannelForUser: new Error('Channel unavailable') },
          }),
          params: context(p),
        })
      )
    ).toMatchObject({ body: UNAVAILABLE, status: 404 })
  })
})

describe('revocations (channels/$channelId/revocations.ts)', () => {
  const p = { channelId: CHANNEL_ID }
  const url = `${channelOne}/revocations`
  const participant = { kind: 'user', userId: USER_ID }

  test('revokes a participation grant (200)', async () => {
    const r = await settle(
      revocationsRoute.POST({
        request: send('POST', url, { body: { participant } }),
        params: context(p),
      })
    )
    expect(r).toEqual({
      body: { revoked: true },
      cacheControl: null,
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(calls.find((c) => c.name === 'revokeGroupGrant')?.args[4]).toMatchObject({
      grantId: 'grant-1',
      kind: 'enlistment',
    })
  })

  test('revokes a sharing grant when a scope is named (200)', async () => {
    const r = await settle(
      revocationsRoute.POST({
        request: send('POST', url, { body: { participant, scope: 'earlier_history' } }),
        params: context(p),
      })
    )
    expect(r).toMatchObject({ body: { revoked: true }, status: 200 })
    expect(calls.some((c) => c.name === 'findGroupSharingGrant')).toBe(true)
  })

  test('refusals are 400 (malformed), 404 (no grant, store refusal), 401, 404 denied', async () => {
    const invalid: Options[] = [
      { body: '{bad' },
      { body: { participant, extra: 1 } },
      { body: { participant: { kind: 'user' } } },
      { body: { participant, scope: 'everything' } },
    ]
    for (const options of invalid) {
      expect(
        await settle(
          revocationsRoute.POST({ request: send('POST', url, options), params: context(p) })
        )
      ).toMatchObject({ body: INVALID, status: 400 })
    }
    expect(
      await settle(
        revocationsRoute.POST({
          request: send('POST', url, { body: { participant }, principal: 'none' }),
          params: context(p),
        })
      )
    ).toMatchObject({ body: UNAVAILABLE, status: 401 })
    expect(
      await settle(
        revocationsRoute.POST({
          request: send('POST', url, { body: { participant }, authz: 'deny' }),
          params: context(p),
        })
      )
    ).toMatchObject({ body: UNAVAILABLE, status: 404 })
    expect(
      await settle(
        revocationsRoute.POST({
          request: send('POST', url, {
            body: { participant },
            fail: { findGroupParticipationGrant: new Error('boom') },
          }),
          params: context(p),
        })
      )
    ).toMatchObject({ body: UNAVAILABLE, status: 404 })
    expect(
      await settle(
        revocationsRoute.POST({
          request: send('POST', url, {
            body: { participant },
            returns: { findGroupParticipationGrant: null },
          }),
          params: context(p),
        })
      )
    ).toMatchObject({ body: UNAVAILABLE, status: 404 })
    expect(
      await settle(
        revocationsRoute.POST({
          request: send('POST', url, {
            body: { participant },
            fail: { revokeGroupGrant: new Error('boom') },
          }),
          params: context(p),
        })
      )
    ).toMatchObject({ body: UNAVAILABLE, status: 404 })
  })
})

describe('shares (channels/$channelId/shares.ts)', () => {
  const p = { channelId: CHANNEL_ID }
  const url = `${channelOne}/shares`
  const participant = { kind: 'user', userId: USER_ID }
  const share = { expiresInMs: 86_400_000, participant, scope: 'earlier_history' }

  test('shares earlier history with a current member (200), the next revision', async () => {
    const r = await settle(shareRequest(share))
    expect(r).toEqual({
      body: { shared: true },
      cacheControl: null,
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(calls.find((c) => c.name === 'shareGroupHistory')?.args.at(-1)).toMatchObject({
      revision: 3,
      scope: 'earlier_history',
    })
  })

  test('refusals: malformed body 400, non-member 404, store refusal 404, denied 404, no principal 401', async () => {
    expect(await settle(shareRequest('{bad'))).toMatchObject({ body: INVALID, status: 400 })
    expect(await settle(shareRequest({ ...share, expiresInMs: 0 }))).toMatchObject({
      body: INVALID,
      status: 400,
    })
    expect(
      await settle(shareRequest(share, { returns: { loadGroupAdmission: null } }))
    ).toMatchObject({ body: UNAVAILABLE, status: 404 })
    expect(
      await settle(shareRequest(share, { fail: { shareGroupHistory: new Error('boom') } }))
    ).toMatchObject({ body: UNAVAILABLE, status: 404 })
    expect(await settle(shareRequest(share, { authz: 'deny' }))).toMatchObject({
      body: UNAVAILABLE,
      status: 404,
    })
    expect(await settle(shareRequest(share, { principal: 'none' }))).toMatchObject({
      body: UNAVAILABLE,
      status: 401,
    })
  })

  function shareRequest(body: unknown, options: Options = {}) {
    return sharesRoute.POST({
      request: send('POST', url, { body, ...options }),
      params: context(p),
    })
  }
})
