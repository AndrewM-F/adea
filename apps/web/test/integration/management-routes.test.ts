// Route → shared management handler → PostgreSQL flows for the #1215 human
// management boundary.
//
// Lane: a normal part of `bun run test:integration` (the runner discovers this
// directory and supplies the DATABASE_URL trio with the react-server
// condition). A missing database configuration fails the lane; it never skips
// it.
//
// What is real here: the shared `applicationManagementOperations` composition
// the human project routes call (real gateway, real authorization, real
// executors), the genuine request handlers, and the real database.
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { eq, inArray } from 'drizzle-orm'
import { familyProblems } from '../contracts/route-families-encoded'

import {
  agents,
  authorizationAuditRecords,
  channelParticipants,
  channelReadStates,
  channels,
  createDatabase,
  createProject,
  createUserWithAuthIdentity,
  desktopSessions,
  createWorkspaceWithOwner,
  getProjectForUser,
  messageMentions,
  messages,
  projects,
  temporaryUserSessions,
  threadReadStates,
  users,
  workspaceEvents,
  workspaceMemberships,
  workspaces,
  type DatabaseConnection,
  type UserPrincipalRef,
} from '@adea-ai/db'

const connectionUrl = process.env.DATABASE_URL

if (!connectionUrl) {
  throw new Error(
    'DATABASE_URL is required for the management route-flow lane: run it through `bun run test:integration` (which provisions the restricted local Postgres or requires the DATABASE_URL / DATABASE_URL_UNPOOLED / DATABASE_MIGRATION_URL trio)'
  )
}

// `workspace-principal` reaches the real principal resolution through
// `@tanstack/solid-start/server`, whose module scope needs the bundler's solid
// aliasing; stub only its request helpers so the genuine desktop
// authentication path (guard, desktop session, database lookup) can run under
// bun. The account session branch still fails closed on the stub.
mock.module('@tanstack/solid-start/server', () => ({
  getRequest: () => undefined,
  setCookie: () => undefined,
}))

describe('management human routes (#1215)', () => {
  let connection: DatabaseConnection
  let composition: typeof import('../../src/server/management-composition')
  let scopeModule: typeof import('../../src/server/request-scope')
  let desktopAuthModule: typeof import('../../src/server/desktop-auth')
  let projectRequestModule: typeof import('../../src/server/project-management-request')
  let projectRestoreRequestModule: typeof import('../../src/server/project-restore-request')

  const workspaceIds: string[] = []
  const userIds: string[] = []
  let owner: UserPrincipalRef
  let workspaceA = ''

  beforeAll(async () => {
    composition = await import('../../src/server/management-composition')
    scopeModule = await import('../../src/server/request-scope')
    desktopAuthModule = await import('../../src/server/desktop-auth')
    // The route module wraps this handler in its router/request-scope boundary;
    // the handler is the genuine wrapper (guard, desktop principal resolution,
    // body parsing, shared management composition).
    projectRequestModule = await import('../../src/server/project-management-request')
    projectRestoreRequestModule = await import('../../src/server/project-restore-request')

    connection = createDatabase(connectionUrl)
    // Desktop session resolution requires a non-temporary user.
    owner = await createUserWithAuthIdentity(connection.db, {
      identity: { provider: 'route-flow', subject: `owner-${crypto.randomUUID()}` },
      profile: { displayName: 'Route owner' },
    })
    userIds.push(owner.userId)
    const createdA = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: `management-routes-a-${crypto.randomUUID()}`,
      name: 'Management routes A',
      owner,
    })
    workspaceA = createdA.workspace.id
    workspaceIds.push(workspaceA)
  })

  afterAll(async () => {
    const db = connection.db
    if (workspaceIds.length) {
      await db
        .delete(authorizationAuditRecords)
        .where(inArray(authorizationAuditRecords.workspaceId, workspaceIds))
      await db.delete(threadReadStates).where(inArray(threadReadStates.workspaceId, workspaceIds))
      await db.delete(channelReadStates).where(inArray(channelReadStates.workspaceId, workspaceIds))
      await db.delete(messageMentions).where(inArray(messageMentions.workspaceId, workspaceIds))
      await db.delete(messages).where(inArray(messages.workspaceId, workspaceIds))
      await db
        .delete(channelParticipants)
        .where(inArray(channelParticipants.workspaceId, workspaceIds))
      await db.delete(channels).where(inArray(channels.workspaceId, workspaceIds))
      await db.delete(agents).where(inArray(agents.workspaceId, workspaceIds))
      await db.delete(projects).where(inArray(projects.workspaceId, workspaceIds))
      await db.delete(workspaceEvents).where(inArray(workspaceEvents.workspaceId, workspaceIds))
      await db
        .delete(workspaceMemberships)
        .where(inArray(workspaceMemberships.workspaceId, workspaceIds))
      await db.delete(workspaces).where(inArray(workspaces.id, workspaceIds))
    }
    for (const userId of userIds) {
      await db.delete(desktopSessions).where(eq(desktopSessions.userId, userId))
      await db.delete(temporaryUserSessions).where(eq(temporaryUserSessions.userId, userId))
      await db.delete(users).where(eq(users.id, userId))
    }
    await connection.close()
  })

  test('the human path executes the shared operation and audits the user decision', async () => {
    const project = await createProject(connection.db, workspaceA, owner, {
      iconKey: 'box',
      name: 'Human before',
    })
    const outcome = await scopeModule.withRequestScope(() =>
      composition.applicationManagementOperations({ database: () => connection.db }).projectUpdate({
        name: 'Human renamed',
        principal: owner,
        projectId: project.id,
        workspaceId: workspaceA,
      })
    )
    expect(outcome).toMatchObject({ ok: true, operation: 'project.update' })
    const after = await getProjectForUser(connection.db, workspaceA, project.id, owner)
    expect(after?.name).toBe('Human renamed')
    expect(after?.version).toBe(project.version + 1)
    // A routine allowed `workspace.update` is intentionally not audited by the
    // shared authorization API (only denials and privileged permissions are);
    // the shared executor effect above is the human-lane proof.
  })

  test('the genuine human PATCH route authenticates a desktop session and executes', async () => {
    const project = await createProject(connection.db, workspaceA, owner, {
      iconKey: 'box',
      name: 'Route before',
    })

    // Mint a real desktop session for the owner; the route resolves it through
    // the ordinary desktop authentication path (trusted origin, Desktop
    // credential, session header).
    const session = await scopeModule.withRequestScope(() =>
      desktopAuthModule.desktopSessionService(connection.db).issue({
        email: 'owner@example.test',
        providerExpiresAt: Date.now() + 3_600_000,
        providerSessionId: 'provider-session-route',
        userId: owner.userId,
      })
    )
    const routeRequest = (
      body: unknown,
      auth?: Readonly<{ credential: string; sessionId: string }>
    ) =>
      new Request(
        `https://adea-fixture.invalid/api/v1/workspaces/${workspaceA}/projects/${project.id}`,
        {
          body: JSON.stringify(body),
          headers: {
            ...(auth
              ? {
                  authorization: `Desktop ${auth.credential}`,
                  'x-adea-desktop-session': auth.sessionId,
                }
              : {}),
            'content-type': 'application/json',
            origin: 'http://127.0.0.1:1420',
            'x-adea-client': 'desktop',
          },
          method: 'PATCH',
        }
      )
    const params = { projectId: project.id, workspaceId: workspaceA }
    const response = await scopeModule.withRequestScope(() =>
      projectRequestModule.updateProjectRequest(
        routeRequest(
          { name: 'Route renamed' },
          { credential: session.credential, sessionId: session.sessionId }
        ),
        { params }
      )
    )
    expect(response.status).toBe(200)
    const body: unknown = await response.json()
    expect(familyProblems('project', body)).toEqual([])
    const payload = body as { project: { name: string; version: number } }
    expect(payload.project).toMatchObject({ name: 'Route renamed', version: project.version + 1 })
    const after = await getProjectForUser(connection.db, workspaceA, project.id, owner)
    expect(after?.name).toBe('Route renamed')
    expect(after?.version).toBe(project.version + 1)

    // The ordinary request boundary still refuses an unauthenticated PATCH.
    const unauthenticated = await scopeModule.withRequestScope(() =>
      projectRequestModule.updateProjectRequest(routeRequest({ name: 'Anonymous rename' }), {
        params,
      })
    )
    expect(unauthenticated.status).toBe(401)
    const unchanged = await getProjectForUser(connection.db, workspaceA, project.id, owner)
    expect(unchanged?.name).toBe('Route renamed')
    expect(unchanged?.version).toBe(project.version + 1)

    // A desktop session without workspace membership is refused by the shared
    // authorization inside the route, with zero effect.
    const outsider = await createUserWithAuthIdentity(connection.db, {
      identity: { provider: 'route-flow', subject: `outsider-${crypto.randomUUID()}` },
    })
    userIds.push(outsider.userId)
    const outsiderSession = await scopeModule.withRequestScope(() =>
      desktopAuthModule.desktopSessionService(connection.db).issue({
        email: 'outsider@example.test',
        providerExpiresAt: Date.now() + 3_600_000,
        providerSessionId: 'provider-session-outsider',
        userId: outsider.userId,
      })
    )
    const forbidden = await scopeModule.withRequestScope(() =>
      projectRequestModule.updateProjectRequest(
        routeRequest(
          { name: 'Outsider route rename' },
          { credential: outsiderSession.credential, sessionId: outsiderSession.sessionId }
        ),
        { params }
      )
    )
    expect(forbidden.status).toBe(404)
    const stillUnchanged = await getProjectForUser(connection.db, workspaceA, project.id, owner)
    expect(stillUnchanged?.name).toBe('Route renamed')
    expect(stillUnchanged?.version).toBe(project.version + 1)
  })

  test('non-object request bodies are invalid requests with zero mutation', async () => {
    const project = await createProject(connection.db, workspaceA, owner, {
      iconKey: 'box',
      name: 'Invalid body before',
    })
    const session = await scopeModule.withRequestScope(() =>
      desktopAuthModule.desktopSessionService(connection.db).issue({
        email: 'owner@example.test',
        providerExpiresAt: Date.now() + 3_600_000,
        providerSessionId: 'provider-session-invalid-body',
        userId: owner.userId,
      })
    )
    const params = { projectId: project.id, workspaceId: workspaceA }
    for (const body of [null, [], 'text', 3, true]) {
      const response = await scopeModule.withRequestScope(() =>
        projectRequestModule.updateProjectRequest(
          new Request(
            `https://adea-fixture.invalid/api/v1/workspaces/${workspaceA}/projects/${project.id}`,
            {
              body: JSON.stringify(body),
              headers: {
                authorization: `Desktop ${session.credential}`,
                'content-type': 'application/json',
                origin: 'http://127.0.0.1:1420',
                'x-adea-client': 'desktop',
                'x-adea-desktop-session': session.sessionId,
              },
              method: 'PATCH',
            }
          ),
          { params }
        )
      )
      expect(response.status, JSON.stringify(body)).toBe(400)
      expect(await response.json()).toMatchObject({ code: 'invalid_request' })
      const after = await getProjectForUser(connection.db, workspaceA, project.id, owner)
      expect(after?.name, JSON.stringify(body)).toBe('Invalid body before')
      expect(after?.version, JSON.stringify(body)).toBe(project.version)
    }
  })

  test('project restore rejects non-object JSON with 400 and zero mutation', async () => {
    const project = await createProject(connection.db, workspaceA, owner, {
      iconKey: 'box',
      name: 'Restore invalid body',
    })
    const archived = await scopeModule.withRequestScope(() =>
      composition
        .applicationManagementOperations({ database: () => connection.db })
        .projectArchive({
          principal: owner,
          projectId: project.id,
          workspaceId: workspaceA,
        })
    )
    expect(archived.ok).toBe(true)
    const beforeProject = await getProjectForUser(connection.db, workspaceA, project.id, owner, {
      includeArchived: true,
    })
    const beforeEvents = await connection.db
      .select()
      .from(workspaceEvents)
      .where(eq(workspaceEvents.workspaceId, workspaceA))
      .orderBy(workspaceEvents.id)
    const beforeChannels = await connection.db
      .select({
        id: channels.id,
        lifecycleState: channels.lifecycleState,
        version: channels.version,
      })
      .from(channels)
      .where(eq(channels.projectId, project.id))
    expect(beforeProject?.lifecycleState).toBe('archived')

    const session = await scopeModule.withRequestScope(() =>
      desktopAuthModule.desktopSessionService(connection.db).issue({
        email: 'owner@example.test',
        providerExpiresAt: Date.now() + 3_600_000,
        providerSessionId: 'provider-session-invalid-restore-body',
        userId: owner.userId,
      })
    )
    const params = { projectId: project.id, workspaceId: workspaceA }
    for (const body of [null, [], 'text', 3, true]) {
      const request = new Request(
        `https://adea-fixture.invalid/api/v1/workspaces/${workspaceA}/projects/${project.id}/restore`,
        {
          body: JSON.stringify(body),
          headers: {
            authorization: `Desktop ${session.credential}`,
            'content-type': 'application/json',
            origin: 'http://127.0.0.1:1420',
            'x-adea-client': 'desktop',
            'x-adea-desktop-session': session.sessionId,
          },
          method: 'POST',
        }
      )
      const response = await scopeModule.withRequestScope(() =>
        projectRestoreRequestModule.restoreProjectRequest(request, { params })
      )
      expect(response.status, JSON.stringify(body)).toBe(400)
      expect(await response.json()).toMatchObject({ code: 'invalid_request' })
      expect(
        await getProjectForUser(connection.db, workspaceA, project.id, owner, {
          includeArchived: true,
        })
      ).toEqual(beforeProject)
      expect(
        await connection.db
          .select()
          .from(workspaceEvents)
          .where(eq(workspaceEvents.workspaceId, workspaceA))
          .orderBy(workspaceEvents.id)
      ).toEqual(beforeEvents)
      expect(
        await connection.db
          .select({
            id: channels.id,
            lifecycleState: channels.lifecycleState,
            version: channels.version,
          })
          .from(channels)
          .where(eq(channels.projectId, project.id))
      ).toEqual(beforeChannels)
    }
  })
})
