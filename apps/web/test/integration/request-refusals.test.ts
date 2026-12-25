// What a person or a stranger can put in a request that PostgreSQL would refuse: an id that is no
// uuid, a NUL character, JSON without fields, a body past its limit. Each is the caller's mistake
// and answers 4xx; none reaches a query and comes back as an outage.
//
// Lane: bun test --conditions=react-server (DATABASE_URL). Skipped without a database.
import { withNativeAuthorityPorts } from '../helpers/native-authority-ports'
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import {
  createAgent,
  createDatabase,
  createProject,
  createUserWithAuthIdentity,
  createWorkspaceWithOwner,
  type DatabaseConnection,
} from '@adea-ai/db'
import { Effect } from 'effect'

import { requestDatabaseLayer } from '../../src/server/effect/database'

const connectionUrl = process.env.DATABASE_URL
let connection: DatabaseConnection | undefined

mock.module('@tanstack/solid-router', () => ({
  createFileRoute: () => (options: unknown) => options,
}))
mock.module(
  '../../src/server/workspace-principal',
  withNativeAuthorityPorts(() => ({
    resolveWorkspacePrincipal: async () => ({
      clearTemporaryCredential: false,
      email: 'owner@example.test',
      principal: { kind: 'user' as const, userId: ownerId },
      sessionRotated: false,
      temporary: false,
    }),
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

const ROUTES = new URL('../../src/start/routes/', import.meta.url).pathname
const V1 = 'api/v1/workspaces/$workspaceId'
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const
type Method = (typeof METHODS)[number]
type Handler = (input: { request: Request; params: Record<string, string> }) => Promise<Response>

const handlersOf = async (file: string) =>
  ((await import(`${ROUTES}${file}.ts`)).Route.server?.handlers ?? {}) as Partial<
    Record<Method, Handler>
  >

let ownerId: string

describe.skipIf(!connectionUrl)('requests the database would refuse', () => {
  let params: Record<string, string>
  const guestShares = process.env.ADEA_GUEST_SHARES

  beforeAll(async () => {
    process.env.ADEA_GUEST_SHARES = 'enabled'
    connection = createDatabase(connectionUrl!)
    const { db } = connection
    const owner = await createUserWithAuthIdentity(db, {
      identity: { provider: 'better-auth', subject: `refusals-${randomUUID()}` },
      profile: { displayName: 'Owner' },
    })
    ownerId = owner.userId
    const { workspace } = await createWorkspaceWithOwner(db, {
      idempotencyKey: randomUUID(),
      name: 'Refusals',
      owner,
    })
    const project = await createProject(db, workspace.id, owner, { iconKey: 'box', name: 'P' })
    const agent = await createAgent(db, workspace.id, owner, {
      name: 'Agent',
      profileId: 'profile_refusals',
      profileVersion: '1',
    })
    params = {
      agentId: agent.id,
      projectId: project.id,
      userId: ownerId,
      workspaceId: workspace.id,
    }
  })
  afterAll(async () => {
    if (guestShares === undefined) delete process.env.ADEA_GUEST_SHARES
    else process.env.ADEA_GUEST_SHARES = guestShares
    await connection?.close()
    connection = undefined
  })

  /** The status a person sees; a thrown error is what the edge answers as a 500. */
  const status = async (
    handler: Handler,
    method: Method,
    options: Readonly<{ body?: string; params?: Record<string, string> }>
  ) => {
    try {
      const response = await handler({
        params: { ...params, ...options.params },
        request: new Request('https://adea.test/refused', {
          ...(method === 'GET' || method === 'DELETE' ? {} : { body: options.body ?? '{}' }),
          headers: {
            'content-type': 'application/json',
            'idempotency-key': 'refused',
            'if-match': '1',
            origin: 'https://adea.test',
            'x-request-id': randomUUID(),
          },
          method,
        }),
      })
      await response.body?.cancel()
      return response.status
    } catch {
      return 500
    }
  }
  const send = async (
    method: Method,
    file: string,
    options: Readonly<{ body?: string; params?: Record<string, string> }>
  ) => status((await handlersOf(file))[method]!, method, options)

  test('a workspace address that is no id is an unknown workspace on every route', async () => {
    const failed: string[] = []
    let asked = 0
    for (const path of new Bun.Glob(`${V1}/**/*.ts`).scanSync(ROUTES)) {
      // The relay's object is not bound here, so its routes answer 503 to everybody.
      if (path.includes('/relay')) continue
      const file = path.replace(/\.ts$/, '')
      const handlers = await handlersOf(file)
      for (const method of METHODS) {
        const handler = handlers[method]
        if (!handler) continue
        asked += 1
        const answered = await status(handler, method, { params: { workspaceId: 'not-an-id' } })
        if (answered >= 500 || answered < 400) failed.push(`${answered} ${method} ${file}`)
      }
    }
    expect(failed).toEqual([])
    expect(asked).toBeGreaterThan(100)
  })

  test('other ids a query cannot hold name nothing', async () => {
    expect(
      await send('POST', `${V1}/agents/$agentId/profile`, { params: { agentId: 'not-an-id' } })
    ).toBe(404)
    expect(
      await send('POST', `${V1}/artifact-grants/$grantId/revoke`, { params: { grantId: 'a\0' } })
    ).toBe(400)
  })

  test('a NUL character in a field is an invalid request', async () => {
    const digest = 'a'.repeat(64)
    const cases: [string, unknown, number][] = [
      ['api/v1/account/profile', { name: 'Ada\0' }, 400],
      [`${V1}/invitations`, { email: 'ada\0@example.test', role: 'member' }, 400],
      [`${V1}/projects`, { iconKey: 'box', name: 'P\0' }, 400],
      [
        `${V1}/artifact-references`,
        {
          grantId: 'g\0',
          revision: 1,
          target: {
            artifactId: params.projectId,
            audienceWorkspaceId: params.workspaceId,
            checksumSha256: digest,
            sourceWorkspaceId: params.workspaceId,
            version: 1,
          },
        },
        400,
      ],
      [
        'api/oauth/external-agents/register',
        { client_name: 'a\0', redirect_uris: ['https://a.test/x'] },
        400,
      ],
      // Half a surrogate pair is the other thing its jsonb column cannot hold.
      ['api/oauth/external-agents/register', { redirect_uris: ['https://a.test/\ud800'] }, 400],
    ]
    for (const [file, body, expected] of cases)
      expect({ file, status: await send('POST', file, { body: JSON.stringify(body) }) }).toEqual({
        file,
        status: expected,
      })
    // The six characters a person can type are not a NUL.
    expect(
      await send('POST', 'api/v1/account/profile', { body: JSON.stringify({ name: '\\u0000' }) })
    ).toBe(200)
  })

  test('JSON null where fields are expected is an invalid request', async () => {
    for (const [method, file] of [
      ['POST', `${V1}/projects`],
      ['POST', `${V1}/projects/reorder`],
      ['PATCH', `${V1}/projects/$projectId/visibility`],
      ['PUT', `${V1}/projects/$projectId/members/$userId`],
    ] as const)
      expect({ file, status: await send(method, file, { body: 'null' }) }).toEqual({
        file,
        status: 400,
      })
  })

  test('a body past its limit is refused, and only for its size', async () => {
    const token = JSON.stringify({ token: 'A'.repeat(43) })
    // What each route answers the same request without the padding.
    const cases: [string, string, number][] = [
      [
        'api/oauth/external-agents/register',
        JSON.stringify({ redirect_uris: [`https://${randomUUID()}.test/x`] }),
        201,
      ],
      ['api/oauth/external-agents/token', 'grant_type=refresh_token', 401],
      ['api/workspace-invitations/accept', token, 404],
      ['api/workspace-invitations/preview', token, 404],
      ['api/v1/account/profile', JSON.stringify({ name: 'Ada' }), 200],
      [`${V1}/projects`, JSON.stringify({ iconKey: 'box', name: 'Sized' }), 201],
    ]
    const padding = ' '.repeat(1_100_000)
    for (const [file, body, expected] of cases)
      expect({
        file,
        padded: await send('POST', file, { body: body + padding }),
        plain: await send('POST', file, { body }),
      }).toEqual({ file, padded: 400, plain: expected })
  })
})
