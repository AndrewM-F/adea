// Route -> PostgreSQL checks of the response bodies the client decodes (adea#286 R1, R2; adea#287 A2, D6).
//
// Coverage class: real route modules and handlers, real @adea-ai/db readers and writers, a real
// database. Two seams are injected, as in route-statements.test.ts:
//   - `@tanstack/solid-router` is replaced with an identity `createFileRoute`.
//   - `resolveWorkspacePrincipal` reads the caller from an `x-test-user-id` header, and the
//     application database is the test database. Session resolution is covered elsewhere.
// Each response body is parsed with the encoded family contract (`test/contracts/route-families-encoded.ts`).
//
// Lane: bun test --conditions=react-server apps/web/test/integration/route-family-live.test.ts
// (DATABASE_URL). Skipped without a database.

import { withNativeAuthorityPorts } from '../helpers/native-authority-ports'
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { Effect } from 'effect'

import {
  archiveWorkspace,
  createAgent,
  createAgentModelProfile,
  createDatabase,
  createProject,
  createTask,
  createTemporaryUserSession,
  createWorkspaceWithOwner,
  ensureWorkspaceLead,
  setAgentModelProfile,
  type DatabaseConnection,
  type UserPrincipalRef,
} from '@adea-ai/db'

import { requestDatabaseLayer } from '../../src/server/effect/database'
import { familyProblems } from '../contracts/route-families-encoded'

const connectionUrl = process.env.DATABASE_URL
const CHECKSUM = 'a'.repeat(64)

let connection: DatabaseConnection | undefined

mock.module('@tanstack/solid-router', () => ({
  createFileRoute: () => (options: unknown) => options,
}))
mock.module(
  '../../src/server/workspace-principal',
  withNativeAuthorityPorts(() => ({
    resolveWorkspacePrincipal: async (request: Request) => {
      const userId = request.headers.get('x-test-user-id')
      if (!userId) return null
      return {
        clearTemporaryCredential: false,
        email: request.headers.get('x-test-email') ?? undefined,
        principal: { kind: 'user' as const, userId },
        sessionRotated: false,
        temporary: request.headers.get('x-test-signed-in') !== '1',
      }
    },
  }))
)
mock.module('../../src/server/database', () => ({
  applicationDatabase: () => connection?.db,
  provideRequestDatabase: <A, E, R>(program: Effect.Effect<A, E, R>) =>
    Effect.provide(
      program,
      requestDatabaseLayer(() => connection!.db as never)
    ),
}))

type Handler = (input: { request: Request; params: Record<string, string> }) => Promise<Response>
type RouteModule = { Route: { server: { handlers: Record<string, Handler | undefined> } } }

const load = (path: string) => import(path) as Promise<RouteModule>
const ROUTES = '../../src/start/routes/api/v1/workspaces/$workspaceId'

describe.skipIf(!connectionUrl)('route family bodies on the live database', () => {
  let owner: UserPrincipalRef
  let workspaceId: string
  let agentId: string
  let taskId: string

  const as = (path: string, init: RequestInit = {}) =>
    new Request(`https://adea.test${path}`, {
      ...init,
      headers: { 'x-test-user-id': owner.userId, ...(init.headers as Record<string, string>) },
    })

  beforeAll(async () => {
    connection = createDatabase(connectionUrl!)
    owner = (
      await createTemporaryUserSession(connection.db, {
        credentialDigest: `route-family-live-${randomUUID()}`,
        expiresAt: new Date(Date.now() + 600_000),
      })
    ).principal
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: `route-family-live-${randomUUID()}`,
      name: 'Route family live',
      owner,
    })
    workspaceId = workspace.id
    await ensureWorkspaceLead(connection.db, workspaceId, owner)
    const project = await createProject(connection.db, workspaceId, owner, {
      iconKey: 'box',
      name: 'Live project',
    })
    const agent = await createAgent(connection.db, workspaceId, owner, {
      name: 'Live agent',
      profileId: 'profile_live',
      profileVersion: '1',
      projectId: project.id,
    })
    agentId = agent.id
    const task = await createTask(
      connection.db,
      workspaceId,
      owner,
      { objective: 'Live objective', projectId: project.id, title: 'Live task' },
      { idempotencyKey: `live-${randomUUID()}`, requestId: randomUUID() }
    )
    taskId = task.id
  })

  afterAll(async () => {
    await connection?.close()
    connection = undefined
  })

  test('members, agent and task detail answer their client families', async () => {
    const members = await (
      await load(`${ROUTES}/members`)
    ).Route.server.handlers.GET!({
      request: as(`/api/v1/workspaces/${workspaceId}/members`),
      params: { workspaceId },
    })
    expect(members.status).toBe(200)
    expect(familyProblems('workspaceMembers', await members.json())).toEqual([])

    const getAgent = (await load(`${ROUTES}/agents/$agentId`)).Route.server.handlers.GET!
    const readAgent = () =>
      getAgent({
        request: as(`/api/v1/workspaces/${workspaceId}/agents/${agentId}`),
        params: { workspaceId, agentId },
      })
    const agent = await readAgent()
    expect(agent.status).toBe(200)
    const defaultAgent = await agent.json()
    expect(familyProblems('agent', defaultAgent)).toEqual([])
    expect(defaultAgent.agent).toHaveProperty('keepsMemory', true)
    expect(defaultAgent.agent).not.toHaveProperty('modelProfileId')

    const [profile] = await createAgentModelProfile(connection!.db, workspaceId, owner, {
      name: 'Live model profile',
      connectionRef: 'live-connection',
      providerModel: 'live-model',
      thinkingLevel: 'low',
    })
    if (!profile) throw new Error('model profile fixture was not created')
    await setAgentModelProfile(connection!.db, workspaceId, agentId, owner, profile.id)
    const configured = await readAgent()
    expect(configured.status).toBe(200)
    const configuredAgent = await configured.json()
    expect(familyProblems('agent', configuredAgent)).toEqual([])
    expect(configuredAgent.agent).toHaveProperty('modelProfileId', profile.id)

    const task = await (
      await load(`${ROUTES}/tasks/$taskId`)
    ).Route.server.handlers.GET!({
      request: as(`/api/v1/workspaces/${workspaceId}/tasks/${taskId}`),
      params: { workspaceId, taskId },
    })
    expect(task.status).toBe(200)
    expect(familyProblems('task', await task.json())).toEqual([])
  })

  test('the artifact collection and create answer their client families', async () => {
    const route = await load(`${ROUTES}/artifacts`)
    const created = await route.Route.server.handlers.POST!({
      request: as(`/api/v1/workspaces/${workspaceId}/artifacts`, {
        method: 'POST',
        body: JSON.stringify({
          availability: 'available',
          checksumSha256: CHECKSUM,
          filename: 'notes.md',
          location: { reference: `outputs/${randomUUID()}`, type: 'object_store' },
          mediaType: 'text/markdown',
          sizeBytes: 12,
          sourceArtifactRef: `runtime-output:${randomUUID()}`,
          sourcePrincipal: { kind: 'system', systemId: 'job-runner' },
        }),
        headers: { 'content-type': 'application/json' },
      }),
      params: { workspaceId },
    })
    expect(created.status).toBe(201)
    expect(familyProblems('artifact', await created.json())).toEqual([])

    const listed = await route.Route.server.handlers.GET!({
      request: as(`/api/v1/workspaces/${workspaceId}/artifacts`),
      params: { workspaceId },
    })
    expect(listed.status).toBe(200)
    const body: unknown = await listed.json()
    expect(familyProblems('artifactList', body)).toEqual([])
    expect((body as unknown[]).length).toBeGreaterThan(0)
  })

  test('invitation create, revoke and accept, and workspace reopen answer their client families', async () => {
    const email = `invitee-${randomUUID()}@example.test`
    const invitations = await load(`${ROUTES}/invitations`)
    const created = await invitations.Route.server.handlers.POST!({
      request: as(`/api/v1/workspaces/${workspaceId}/invitations`, {
        method: 'POST',
        body: JSON.stringify({ email, role: 'member' }),
        headers: { 'content-type': 'application/json' },
      }),
      params: { workspaceId },
    })
    expect(created.status).toBe(201)
    const createdBody: unknown = await created.json()
    expect(familyProblems('workspaceInvitationCreate', createdBody)).toEqual([])
    const { invitation, token } = createdBody as {
      invitation: { id: string }
      token: string
    }

    const second = await invitations.Route.server.handlers.POST!({
      request: as(`/api/v1/workspaces/${workspaceId}/invitations`, {
        method: 'POST',
        body: JSON.stringify({ email: `revoke-${randomUUID()}@example.test`, role: 'member' }),
        headers: { 'content-type': 'application/json' },
      }),
      params: { workspaceId },
    })
    const secondId = ((await second.json()) as { invitation: { id: string } }).invitation.id
    const revokeRoute = await load(`${ROUTES}/invitations/$invitationId/revoke`)
    const revoked = await revokeRoute.Route.server.handlers.POST!({
      request: as(`/api/v1/workspaces/${workspaceId}/invitations/${secondId}/revoke`, {
        method: 'POST',
      }),
      params: { workspaceId, invitationId: secondId },
    })
    expect(revoked.status).toBe(200)
    expect(familyProblems('workspaceInvitation', await revoked.json())).toEqual([])

    const invitee = (
      await createTemporaryUserSession(connection!.db, {
        credentialDigest: `invitee-${randomUUID()}`,
        expiresAt: new Date(Date.now() + 600_000),
      })
    ).principal
    const accept = await load('../../src/start/routes/api/workspace-invitations/accept')
    const accepted = await accept.Route.server.handlers.POST!({
      request: new Request('https://adea.test/api/workspace-invitations/accept', {
        method: 'POST',
        body: JSON.stringify({ token }),
        headers: {
          'content-type': 'application/json',
          'x-test-user-id': invitee.userId,
          'x-test-email': email,
          'x-test-signed-in': '1',
        },
      }),
      params: {},
    })
    expect(accepted.status).toBe(200)
    const acceptedBody: unknown = await accepted.json()
    expect(familyProblems('workspaceInvitationAccept', acceptedBody)).toEqual([])
    expect(acceptedBody).toEqual({ joined: true, workspaceId })
    expect(invitation.id).toBeTruthy()

    const reopenWs = (
      await createWorkspaceWithOwner(connection!.db, {
        idempotencyKey: `reopen-${randomUUID()}`,
        name: 'Reopen target',
        owner,
      })
    ).workspace.id
    await archiveWorkspace(connection!.db, reopenWs, owner)
    const reopen = await load('../../src/start/routes/api/workspaces/$workspaceId/reopen')
    const reopened = await reopen.Route.server.handlers.POST!({
      request: as(`/api/workspaces/${reopenWs}/reopen`, { method: 'POST' }),
      params: { workspaceId: reopenWs },
    })
    expect(reopened.status).toBe(200)
    expect(familyProblems('workspaceReopen', await reopened.json())).toEqual([])
  })
  // The database restarts or drops a connection while a write waits. Nothing was refused, so the
  // answer must not read as "gone" or "invalid": a client gives those up and drops the change.
  test('a write whose connection dies answers 503, changes nothing, and works when repeated', async () => {
    const other = createDatabase(connectionUrl!, { maxConnections: 2 })
    const sql = other.client
    const attempt = async (
      table: 'agents' | 'projects' | 'tasks',
      id: string,
      send: () => Promise<Response>
    ) => {
      const held = Promise.withResolvers<number>()
      const release = Promise.withResolvers<void>()
      const lock = sql.begin(async (tx) => {
        await tx`select 1 from ${tx(`app.${table}`)} where id = ${id} for update`
        const [row] = await tx`select pg_backend_pid() as pid`
        held.resolve(row!.pid as number)
        await release.promise
      })
      const holder = await held.promise
      const answer = send()
      for (;;) {
        const killed = await sql`
          select pg_terminate_backend(pid) from pg_stat_activity
          where ${holder} = any(pg_blocking_pids(pid))`
        if (killed.length > 0) break
      }
      const dead = await answer
      release.resolve()
      await lock
      expect(dead.status).toBe(503)
      expect(dead.headers.get('retry-after')).toBe('1')
      expect(await dead.json()).toMatchObject({ code: 'temporarily_unavailable' })
      return send()
    }
    const project = await createProject(connection!.db, workspaceId, owner, {
      iconKey: 'box',
      name: 'Before',
    })
    const agent = await createAgent(connection!.db, workspaceId, owner, {
      name: 'Killed write',
      profileId: 'profile_live',
      profileVersion: '1',
    })
    const projectRoute = await load(`${ROUTES}/projects/$projectId`)
    const renamed = await attempt('projects', project.id, () =>
      projectRoute.Route.server.handlers.PATCH!({
        request: as(`/api/v1/workspaces/${workspaceId}/projects/${project.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ name: 'After' }),
          headers: { 'content-type': 'application/json' },
        }),
        params: { workspaceId, projectId: project.id },
      })
    )
    expect(renamed.status).toBe(200)
    expect(await renamed.json()).toMatchObject({ project: { name: 'After' } })

    const taskRoute = await load(`${ROUTES}/tasks/$taskId`)
    const [{ version }] = (await sql`select version from app.tasks where id = ${taskId}`) as never
    const editKey = randomUUID()
    const edited = await attempt('tasks', taskId, () =>
      taskRoute.Route.server.handlers.PATCH!({
        request: as(`/api/v1/workspaces/${workspaceId}/tasks/${taskId}`, {
          method: 'PATCH',
          body: JSON.stringify({ title: 'After' }),
          headers: {
            'content-type': 'application/json',
            'idempotency-key': editKey,
            'if-match': String(version),
            'x-request-id': editKey,
          },
        }),
        params: { workspaceId, taskId },
      })
    )
    expect(edited.status).toBe(200)

    const agentRoute = await load(`${ROUTES}/agents/$agentId`)
    const archived = await attempt('agents', agent.id, () =>
      agentRoute.Route.server.handlers.DELETE!({
        request: as(`/api/v1/workspaces/${workspaceId}/agents/${agent.id}`, { method: 'DELETE' }),
        params: { workspaceId, agentId: agent.id },
      })
    )
    expect(archived.status).toBe(200)
    await other.close()
  })
})
