// Route → PostgreSQL flows for the bounded workspace reads (#361, #362): the channel list a page at
// a time, read state for the conversations that changed, and the lead turns that wait on the
// reader across the workspace.
//
// Coverage class: real product route modules, real handlers, real database. As in
// group-channel-routes.test.ts, `@tanstack/solid-router` is an identity `createFileRoute` and the
// caller comes from an `x-test-user-id` header.
//
//   DATABASE_URL=... DATABASE_URL_UNPOOLED=... bun test --conditions=react-server \
//     apps/web/test/integration/bounded-workspace-reads-routes.test.ts

import { withNativeAuthorityPorts } from '../helpers/native-authority-ports'
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import {
  createDatabase,
  createDirectAgentTopic,
  createTemporaryUserSession,
  createWorkspaceWithOwner,
  ensureWorkspaceLead,
  type DatabaseConnection,
  type UserPrincipalRef,
} from '@adea-ai/db'

const connectionUrl = process.env.DATABASE_URL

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
        principal: { kind: 'user' as const, userId },
        sessionRotated: false,
        temporary: true,
      }
    },
  }))
)

type Handler = (input: { request: Request; params: Record<string, string> }) => Promise<Response>
type RouteModule = { server: { handlers: Record<'GET', Handler> } }

describe.skipIf(!connectionUrl)('bounded workspace reads: product routes', () => {
  let connection: DatabaseConnection
  let channelsRoute: RouteModule
  let readStateRoute: RouteModule
  let leadTurnsRoute: RouteModule

  beforeAll(async () => {
    connection = createDatabase(connectionUrl!)
    channelsRoute = (await import('../../src/start/routes/api/v1/workspaces/$workspaceId/channels'))
      .Route as unknown as RouteModule
    readStateRoute = (
      await import('../../src/start/routes/api/v1/workspaces/$workspaceId/read-state')
    ).Route as unknown as RouteModule
    leadTurnsRoute = (
      await import('../../src/start/routes/api/v1/workspaces/$workspaceId/lead-turns')
    ).Route as unknown as RouteModule
  })
  afterAll(async () => connection?.close())

  async function fixture() {
    const owner: UserPrincipalRef = (
      await createTemporaryUserSession(connection.db, {
        credentialDigest: `bounded-reads-${randomUUID()}`,
        expiresAt: new Date(Date.now() + 60_000),
      })
    ).principal
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: randomUUID(),
      name: 'Bounded reads',
      owner,
    })
    const lead = await ensureWorkspaceLead(connection.db, workspace.id, owner)
    for (const title of ['One', 'Two', 'Three'])
      await createDirectAgentTopic(connection.db, workspace.id, lead.id, owner, {
        title,
        idempotencyKey: randomUUID(),
      })
    return { owner, workspaceId: workspace.id }
  }

  const get = (route: RouteModule, url: string, workspaceId: string, as: UserPrincipalRef) =>
    route.server.handlers.GET({
      request: new Request(`http://localhost${url}`, {
        headers: { 'x-test-user-id': as.userId },
      }),
      params: { workspaceId },
    })

  test('the channel list pages, and the unpaged list stays a bare array', async () => {
    const f = await fixture()
    const base = `/api/v1/workspaces/${f.workspaceId}/channels`
    const whole = (await (await get(channelsRoute, base, f.workspaceId, f.owner)).json()) as {
      id: string
    }[]
    expect(Array.isArray(whole)).toBe(true)
    const paged: { id: string }[] = []
    let after: string | null = null
    for (let guard = 0; guard < 20; guard++) {
      const response = await get(
        channelsRoute,
        `${base}?limit=2${after ? `&after=${after}` : ''}`,
        f.workspaceId,
        f.owner
      )
      expect(response.status).toBe(200)
      const page = (await response.json()) as {
        channels: { id: string }[]
        nextAfter: string | null
      }
      expect(page.channels.length).toBeLessThanOrEqual(2)
      paged.push(...page.channels)
      if (!page.nextAfter) break
      after = page.nextAfter
    }
    expect(paged.map((channel) => channel.id).toSorted()).toEqual(
      whole.map((channel) => channel.id).toSorted()
    )
    for (const query of ['?limit=0', '?limit=257', '?after=x&limit=2', '?limit=2&sort=x', '?after'])
      expect((await get(channelsRoute, `${base}${query}`, f.workspaceId, f.owner)).status).toBe(400)
  })

  test('read state answers only the named conversations', async () => {
    const f = await fixture()
    const base = `/api/v1/workspaces/${f.workspaceId}/read-state`
    const whole = (await (await get(readStateRoute, base, f.workspaceId, f.owner)).json()) as {
      readState: { channelId: string }[]
    }
    const named = whole.readState[0]!.channelId
    const changed = (await (
      await get(readStateRoute, `${base}?channelIds=${named}`, f.workspaceId, f.owner)
    ).json()) as { readState: { channelId: string }[] }
    expect(changed.readState).toEqual([whole.readState[0]!])
    for (const query of [`?channelIds=${named},${named}`, '?channelIds=nope', '?other=1'])
      expect((await get(readStateRoute, `${base}${query}`, f.workspaceId, f.owner)).status).toBe(
        400
      )
  })

  test('the waiting lead turns are one workspace read', async () => {
    const f = await fixture()
    const base = `/api/v1/workspaces/${f.workspaceId}/lead-turns`
    const response = await get(
      leadTurnsRoute,
      `${base}?state=awaiting_input`,
      f.workspaceId,
      f.owner
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ leadTurns: [] })
    for (const query of ['', '?state=running', '?state=awaiting_input&limit=2'])
      expect((await get(leadTurnsRoute, `${base}${query}`, f.workspaceId, f.owner)).status).toBe(
        400
      )
  })
})
