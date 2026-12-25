// Pins every task route's status, headers and JSON body (success and each error path) before the
// W-tasks family moves onto the Effect request boundary (adea#286). The DB commands and the
// principal/authorization seams are replaced; the route modules, the request scope, the desktop
// guard and the response helpers are the real ones.
import { withNativeAuthorityPorts } from './helpers/native-authority-ports'
import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { Effect } from 'effect'

import { requestDatabaseLayer } from '../src/server/effect/database'

const WORKSPACE_ID = '00000000-0000-4000-8000-0000000000aa'
const TASK_ID = '00000000-0000-4000-8000-0000000000bb'
const CHANNEL_ID = '00000000-0000-4000-8000-0000000000cc'
const AGENT_ID = '00000000-0000-4000-8000-0000000000dd'
const REQUEST_ID = '00000000-0000-4000-8000-000000000001'
const TASK = { id: TASK_ID, title: 'Pinned', version: 3, workspaceId: WORKSPACE_ID }
const PRINCIPAL = { kind: 'user' as const, userId: 'user-1' }

mock.module('server-only', () => ({}))
mock.module('@tanstack/solid-router', () => ({
  createFileRoute: (path: string) => (options: unknown) => ({ path, options }),
}))

// What each seam was asked, and what it should do next.
type Call = { args: unknown[]; name: string }
const calls: Call[] = []
const failures = new Map<string, unknown>()
let taskMissing = false
const command =
  (name: string) =>
  async (...args: unknown[]) => {
    calls.push({ args, name })
    if (failures.has(name)) throw failures.get(name)
    return TASK
  }

const actualDb = await import('@adea-ai/db')
mock.module('@adea-ai/db', () => {
  return {
    ...actualDb,
    archiveTask: command('archiveTask'),
    assignTask: command('assignTask'),
    cancelTask: command('cancelTask'),
    completeTask: command('completeTask'),
    createTask: command('createTask'),
    getTaskForUser: async (...args: unknown[]) => {
      calls.push({ args, name: 'getTaskForUser' })
      if (failures.has('getTaskForUser')) throw failures.get('getTaskForUser')
      return taskMissing ? null : TASK
    },
    listTasksForUser: async (...args: unknown[]) => {
      calls.push({ args, name: 'listTasksForUser' })
      if (failures.has('listTasksForUser')) throw failures.get('listTasksForUser')
      return [TASK]
    },
    moveTaskToProject: command('moveTaskToProject'),
    queueTask: command('queueTask'),
    reviewTask: command('reviewTask'),
    setTaskArtifactReferences: command('setTaskArtifactReferences'),
    setTaskConversationReferences: command('setTaskConversationReferences'),
    setTaskDependencies: command('setTaskDependencies'),
    startTask: command('startTask'),
    updateTask: command('updateTask'),
  }
})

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
    resolveWorkspacePrincipal: async (request: Request) => {
      const mode = request.headers.get('x-test-principal') ?? 'user'
      if (mode === 'none') return null
      if (mode === 'outage') throw new Error('session store down')
      const temporary = mode === 'temporary'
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
      return { allowed: !failures.has('authorizeWorkspace') }
    },
  }))
)

type Handler = (context: { request: Request; params: Record<string, string> }) => Promise<Response>
type Handlers = Record<string, Handler>
const load = async (path: string) => (await import(path)).Route.options.server.handlers as Handlers

const base = '../src/start/routes/api/v1/workspaces/$workspaceId'
const tasksRoute = await load(`${base}/tasks`)
const taskRoute = await load(`${base}/tasks/$taskId`)
const actionRoutes = {
  archive: await load(`${base}/tasks/$taskId/archive`),
  artifacts: await load(`${base}/tasks/$taskId/artifacts`),
  assign: await load(`${base}/tasks/$taskId/assign`),
  cancel: await load(`${base}/tasks/$taskId/cancel`),
  complete: await load(`${base}/tasks/$taskId/complete`),
  conversation: await load(`${base}/tasks/$taskId/conversation`),
  dependencies: await load(`${base}/tasks/$taskId/dependencies`),
  project: await load(`${base}/tasks/$taskId/project`),
  queue: await load(`${base}/tasks/$taskId/queue`),
  review: await load(`${base}/tasks/$taskId/review`),
  start: await load(`${base}/tasks/$taskId/start`),
} as const

type Options = {
  body?: string | unknown
  headers?: Record<string, string>
  principal?: 'user' | 'temporary' | 'none' | 'outage'
  authz?: 'allow' | 'deny'
  noCommand?: boolean
  origin?: string
}

function send(method: string, path: string, options: Options = {}): Request {
  const headers = new Headers({ 'x-test-principal': options.principal ?? 'user' })
  if (!options.noCommand) {
    headers.set('idempotency-key', 'idem-1')
    headers.set('x-request-id', REQUEST_ID)
  }
  for (const [key, value] of Object.entries(options.headers ?? {})) headers.set(key, value)
  if (options.origin) headers.set('origin', options.origin)
  if (options.authz === 'deny') failures.set('authorizeWorkspace', 'deny')
  let body: string | undefined
  if (options.body !== undefined) {
    headers.set('content-type', 'application/json')
    body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body)
  }
  return new Request(`https://adea.test${path}`, { body, headers, method })
}

const ids = { taskId: TASK_ID, workspaceId: WORKSPACE_ID }
const taskPath = `/api/v1/workspaces/${WORKSPACE_ID}/tasks/${TASK_ID}`
const withVersion = { 'if-match': '3' }

const create = (body: unknown, options: Options = {}) =>
  tasksRoute.POST!({
    request: send('POST', '/x', { body, ...options }),
    params: { workspaceId: WORKSPACE_ID },
  })

function callsNamed(name: string) {
  return calls.filter((call) => call.name === name)
}

beforeEach(() => {
  calls.length = 0
  failures.clear()
  taskMissing = false
  delete process.env.DESKTOP_AUTH_TRUSTED_ORIGINS
})

describe('GET /tasks (list)', () => {
  test('answers the caller tasks with a private no-store cache header', async () => {
    const response = await tasksRoute.GET!({
      request: send('GET', '/x'),
      params: { workspaceId: WORKSPACE_ID },
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(await response.json()).toEqual([TASK])
    expect(callsNamed('authorizeWorkspace')[0]!.args).toEqual(['workspace.read', WORKSPACE_ID])
  })

  test('no principal is 401 and an unauthorized caller is 404, both workspace_unavailable', async () => {
    const unauthenticated = await tasksRoute.GET!({
      request: send('GET', '/x', { principal: 'none' }),
      params: { workspaceId: WORKSPACE_ID },
    })
    expect(unauthenticated.status).toBe(401)
    expect(await unauthenticated.json()).toEqual({
      code: 'workspace_unavailable',
      message: 'Workspace unavailable',
    })
    const unauthorized = await tasksRoute.GET!({
      request: send('GET', '/x', { authz: 'deny' }),
      params: { workspaceId: WORKSPACE_ID },
    })
    expect(unauthorized.status).toBe(404)
    expect(await unauthorized.json()).toEqual({
      code: 'workspace_unavailable',
      message: 'Workspace unavailable',
    })
    expect(callsNamed('listTasksForUser')).toEqual([])
  })

  test('an untrusted desktop origin is refused 403 before any principal is resolved', async () => {
    const response = await tasksRoute.GET!({
      request: send('GET', '/x', {
        headers: { 'x-adea-client': 'desktop' },
        origin: 'https://evil.example',
      }),
      params: { workspaceId: WORKSPACE_ID },
    })
    expect(response.status).toBe(403)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({
      code: 'workspace_unavailable',
      message: 'Workspace unavailable',
    })
    expect(calls).toEqual([])
  })

  test('a store failure is a defect: the original error rethrows for the entry catch', async () => {
    failures.set('listTasksForUser', new Error('db down'))
    await expect(
      tasksRoute.GET!({ request: send('GET', '/x'), params: { workspaceId: WORKSPACE_ID } })
    ).rejects.toThrow('db down')
  })

  test('a principal outage is a defect too (the boundary answers 503 through the entry)', async () => {
    await expect(
      tasksRoute.GET!({
        request: send('GET', '/x', { principal: 'outage' }),
        params: { workspaceId: WORKSPACE_ID },
      })
    ).rejects.toThrow('session store down')
  })
})

describe('POST /tasks (create)', () => {
  test('creates the task with 201 and the task payload', async () => {
    const response = await create({ title: 'Pinned', objective: 'Do it' })
    expect(response.status).toBe(201)
    expect(await response.json()).toEqual({ task: TASK })
    expect(callsNamed('createTask')[0]!.args[2]).toEqual(PRINCIPAL)
    expect(callsNamed('createTask')[0]!.args[4]).toEqual({
      idempotencyKey: 'idem-1',
      requestId: REQUEST_ID,
    })
  })

  test('a temporary principal gets its session cookie on the 201', async () => {
    const response = await create(
      { title: 'Pinned', objective: 'Do it' },
      { principal: 'temporary' }
    )
    expect(response.status).toBe(201)
    expect(response.headers.get('set-cookie')).toContain('created-credential')
  })

  test('each validation failure is 400 invalid_request and writes nothing', async () => {
    const invalid: unknown[] = [
      { objective: 'no title' },
      { title: '   ', objective: 'x' },
      { title: 'x'.repeat(201), objective: 'x' },
      { title: 'a', objective: 'x', priority: 'later' },
      { title: 'a', objective: 'x', kind: 'epic' },
      { title: 'a', objective: 'x', agentId: 'nope' },
      { title: 'a', objective: 'x', dependencyIds: 'nope' },
      { title: 'a', objective: 'x', artifactRefs: [''] },
      { title: 'a', objective: 'x', conversation: [] },
      { title: 'a', objective: 'x', conversation: { channelId: 'nope' } },
      null,
    ]
    for (const body of invalid) {
      const response = await create(body)
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ code: 'invalid_request', message: 'Invalid request' })
    }
    expect(callsNamed('createTask')).toEqual([])
  })

  test('a malformed JSON body, a missing command header and an oversized body are 400', async () => {
    const malformed = await tasksRoute.POST!({
      request: send('POST', '/x', { body: '{not json' }),
      params: { workspaceId: WORKSPACE_ID },
    })
    expect(malformed.status).toBe(400)
    const noKey = await create({ title: 'a', objective: 'x' }, { noCommand: true })
    expect(noKey.status).toBe(400)
    const oversized = await tasksRoute.POST!({
      request: new Request('https://adea.test/x', {
        body: JSON.stringify({ title: 'a', objective: 'y'.repeat(1_100_000) }),
        headers: {
          'content-length': '1100000',
          'content-type': 'application/json',
          'idempotency-key': 'idem-1',
          'x-request-id': REQUEST_ID,
          'x-test-principal': 'user',
        },
        method: 'POST',
      }),
      params: { workspaceId: WORKSPACE_ID },
    })
    expect(oversized.status).toBe(400)
    expect(callsNamed('createTask')).toEqual([])
  })

  test('a store error maps through the task error table: conflicts keep their codes, others are 400', async () => {
    const cases: Array<[unknown, number, unknown]> = [
      [
        new Error('Task version conflict'),
        409,
        { code: 'task_version_conflict', message: 'Task version conflict' },
      ],
      [
        new Error('Task idempotency conflict'),
        409,
        { code: 'task_idempotency_conflict', message: 'Task idempotency conflict' },
      ],
      [
        new Error('Invalid Task lifecycle: done'),
        409,
        { code: 'task_conflict', message: 'Invalid Task lifecycle: done' },
      ],
      [
        new Error('Task dependency cycle'),
        409,
        { code: 'task_conflict', message: 'Task dependency cycle' },
      ],
      [
        new Error('Project read-only'),
        403,
        { code: 'project_read_only', message: 'Project read-only' },
      ],
      [
        new Error('Project unavailable'),
        404,
        { code: 'workspace_unavailable', message: 'Workspace unavailable' },
      ],
      [new Error('connection reset'), 400, { code: 'invalid_request', message: 'Invalid request' }],
      ['not an error object', 400, { code: 'invalid_request', message: 'Invalid request' }],
    ]
    for (const [error, status, body] of cases) {
      calls.length = 0
      failures.set('createTask', error)
      const response = await create({ title: 'a', objective: 'x' })
      expect(response.status).toBe(status)
      expect(await response.json()).toEqual(body)
      failures.clear()
    }
  })

  test('unauthenticated is 401 and unauthorized is 404 before the body is read', async () => {
    expect((await create({ title: 'a', objective: 'x' }, { principal: 'none' })).status).toBe(401)
    expect((await create({ title: 'a', objective: 'x' }, { authz: 'deny' })).status).toBe(404)
    expect(callsNamed('createTask')).toEqual([])
  })
})

describe('GET and PATCH /tasks/:taskId', () => {
  test('GET answers the task with a private no-store header', async () => {
    const response = await taskRoute.GET!({ request: send('GET', taskPath), params: ids })
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(await response.json()).toEqual({ task: TASK })
  })

  test('GET of a missing or unreadable task is 404 workspace_unavailable', async () => {
    taskMissing = true
    const response = await taskRoute.GET!({ request: send('GET', taskPath), params: ids })
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({
      code: 'workspace_unavailable',
      message: 'Workspace unavailable',
    })
  })

  test('GET of a task id that is not one is 404 and reads nothing', async () => {
    const response = await taskRoute.GET!({
      request: send('GET', '/x'),
      params: { ...ids, taskId: 'nope' },
    })
    expect(response.status).toBe(404)
    expect(callsNamed('getTaskForUser')).toEqual([])
  })

  test('GET unauthenticated is 401, unauthorized is 404, and a store failure rethrows', async () => {
    expect(
      (await taskRoute.GET!({ request: send('GET', taskPath, { principal: 'none' }), params: ids }))
        .status
    ).toBe(401)
    expect(
      (await taskRoute.GET!({ request: send('GET', taskPath, { authz: 'deny' }), params: ids }))
        .status
    ).toBe(404)
    failures.delete('authorizeWorkspace')
    failures.set('getTaskForUser', new Error('db down'))
    await expect(taskRoute.GET!({ request: send('GET', taskPath), params: ids })).rejects.toThrow(
      'db down'
    )
  })

  test('PATCH updates the task with 200 and no cache header', async () => {
    const response = await taskRoute.PATCH!({
      request: send('PATCH', taskPath, { body: { title: 'New' }, headers: withVersion }),
      params: ids,
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBeNull()
    expect(await response.json()).toEqual({ task: TASK })
    expect(callsNamed('updateTask')[0]!.args[4]).toEqual({ title: 'New' })
    expect(callsNamed('updateTask')[0]!.args[5]).toEqual({
      expectedVersion: 3,
      idempotencyKey: 'idem-1',
      requestId: REQUEST_ID,
    })
  })

  test('PATCH refuses a missing command, a missing or bad version, and invalid bodies with 400', async () => {
    const bodies: unknown[] = [
      {},
      null,
      { title: '' },
      { title: 'x'.repeat(201) },
      { objective: 'x', objectiveContentRefId: AGENT_ID },
      { objectiveContentRefId: 'nope' },
      { priority: 'later' },
      { kind: 'epic' },
      { controlPlaneExecutionRef: '  ' },
      { controlPlaneWorkflowRef: 7 },
    ]
    for (const body of bodies) {
      const response = await taskRoute.PATCH!({
        request: send('PATCH', taskPath, { body, headers: withVersion }),
        params: ids,
      })
      expect(response.status).toBe(400)
    }
    const noVersion = await taskRoute.PATCH!({
      request: send('PATCH', taskPath, { body: { title: 'x' } }),
      params: ids,
    })
    expect(noVersion.status).toBe(400)
    const badVersion = await taskRoute.PATCH!({
      request: send('PATCH', taskPath, { body: { title: 'x' }, headers: { 'if-match': '0' } }),
      params: ids,
    })
    expect(badVersion.status).toBe(400)
    expect(callsNamed('updateTask')).toEqual([])
  })

  test('PATCH maps store errors through the task error table', async () => {
    const cases: Array<[unknown, number]> = [
      [new Error('Task version conflict'), 409],
      [new Error('Task idempotency conflict'), 409],
      [new Error('Task dependency x'), 409],
      [new Error('Project read-only'), 403],
      [new Error('Workspace unavailable'), 404],
      [new Error('boom'), 400],
    ]
    for (const [error, status] of cases) {
      failures.set('updateTask', error)
      const response = await taskRoute.PATCH!({
        request: send('PATCH', taskPath, { body: { title: 'x' }, headers: withVersion }),
        params: ids,
      })
      expect(response.status).toBe(status)
      failures.clear()
    }
  })
})

describe('the eleven task action routes', () => {
  type ActionCase = {
    action: keyof typeof actionRoutes
    db: string
    valid: unknown
    invalid?: unknown
  }
  const cases: ActionCase[] = [
    { action: 'archive', db: 'archiveTask', valid: {} },
    {
      action: 'artifacts',
      db: 'setTaskArtifactReferences',
      valid: { artifactRefs: ['a.md'] },
      invalid: { artifactRefs: 'a' },
    },
    {
      action: 'assign',
      db: 'assignTask',
      valid: { agentId: AGENT_ID },
      invalid: { agentId: 'nope' },
    },
    { action: 'cancel', db: 'cancelTask', valid: {} },
    { action: 'complete', db: 'completeTask', valid: {} },
    {
      action: 'conversation',
      db: 'setTaskConversationReferences',
      valid: { channelId: CHANNEL_ID },
      invalid: { channelId: 'nope' },
    },
    {
      action: 'dependencies',
      db: 'setTaskDependencies',
      valid: { dependencyIds: [AGENT_ID] },
      invalid: { dependencyIds: 'x' },
    },
    {
      action: 'project',
      db: 'moveTaskToProject',
      valid: { projectId: null },
      invalid: { projectId: 'nope' },
    },
    { action: 'queue', db: 'queueTask', valid: {} },
    { action: 'review', db: 'reviewTask', valid: {} },
    { action: 'start', db: 'startTask', valid: {} },
  ]

  for (const item of cases) {
    const route = actionRoutes[item.action]
    const post = (options: Options) =>
      route.POST!({ request: send('POST', taskPath, options), params: ids })

    test(`${item.action}: calls ${item.db} once and answers { task }`, async () => {
      const response = await post({ body: item.valid, headers: withVersion })
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ task: TASK })
      const invoked = callsNamed(item.db)
      expect(invoked.length).toBe(1)
      expect(invoked[0]!.args[0]).toBe(DATABASE)
      expect(invoked[0]!.args[1]).toBe(WORKSPACE_ID)
      expect(invoked[0]!.args[2]).toBe(TASK_ID)
      expect(invoked[0]!.args[3]).toEqual(PRINCIPAL)
      expect(invoked[0]!.args.at(-1)).toEqual({
        expectedVersion: 3,
        idempotencyKey: 'idem-1',
        requestId: REQUEST_ID,
      })
    })

    test(`${item.action}: a missing command or version is 400 and writes nothing`, async () => {
      expect((await post({ body: item.valid, noCommand: true, headers: withVersion })).status).toBe(
        400
      )
      expect((await post({ body: item.valid })).status).toBe(400)
      expect(callsNamed(item.db)).toEqual([])
    })

    test(`${item.action}: a malformed body is 400 and writes nothing`, async () => {
      expect((await post({ body: '{bad', headers: withVersion })).status).toBe(400)
      expect((await post({ body: null, headers: withVersion })).status).toBe(400)
      expect(callsNamed(item.db)).toEqual([])
    })

    if (item.invalid !== undefined) {
      test(`${item.action}: an invalid id or shape is 400 before ${item.db} is called`, async () => {
        const response = await post({ body: item.invalid, headers: withVersion })
        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({
          code: 'invalid_request',
          message: 'Invalid request',
        })
        expect(callsNamed(item.db)).toEqual([])
      })
    }

    test(`${item.action}: store errors map through the task error table`, async () => {
      const failureCases: Array<[unknown, number, string]> = [
        [new Error('Task version conflict'), 409, 'task_version_conflict'],
        [new Error('Task idempotency conflict'), 409, 'task_idempotency_conflict'],
        [new Error('Invalid Task lifecycle: cancelled'), 409, 'task_conflict'],
        [new Error('Project read-only'), 403, 'project_read_only'],
        [new Error('Task archived unavailable'), 404, 'workspace_unavailable'],
        [new Error('database exploded'), 400, 'invalid_request'],
        [42, 400, 'invalid_request'],
      ]
      for (const [error, status, code] of failureCases) {
        failures.set(item.db, error)
        const response = await post({ body: item.valid, headers: withVersion })
        expect(response.status).toBe(status)
        expect(((await response.json()) as { code: string }).code).toBe(code)
        failures.clear()
      }
    })

    test(`${item.action}: unauthenticated is 401, unauthorized is 404, neither writes`, async () => {
      const unauthenticated = await post({
        body: item.valid,
        headers: withVersion,
        principal: 'none',
      })
      expect(unauthenticated.status).toBe(401)
      expect(await unauthenticated.json()).toEqual({
        code: 'workspace_unavailable',
        message: 'Workspace unavailable',
      })
      const unauthorized = await post({ body: item.valid, headers: withVersion, authz: 'deny' })
      expect(unauthorized.status).toBe(404)
      expect(callsNamed(item.db)).toEqual([])
    })
  }

  test('a preflight OPTIONS answers without touching the principal', async () => {
    const response = await actionRoutes.archive.OPTIONS!({
      request: new Request('https://adea.test/x', {
        headers: { origin: 'http://127.0.0.1:4789' },
        method: 'OPTIONS',
      }),
      params: ids,
    })
    expect(response.status).toBe(204)
    expect(calls).toEqual([])
  })
})
