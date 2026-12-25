// Route → PostgreSQL: a create whose answer was lost, sent again as the clients send it, comes to
// the record the first one made. Real route modules, handlers and database; only the router's
// `createFileRoute` and the caller's session are injected, as in group-channel-routes.test.ts.
import { withNativeAuthorityPorts } from '../helpers/native-authority-ports'
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { randomBytes, randomUUID } from 'node:crypto'

import {
  createDatabase,
  createGroupChannel,
  createUserWithAuthIdentity,
  createWorkspaceWithOwner,
  type DatabaseConnection,
  listExternalAgentConnections,
  listGuestShares,
  openGuestShare,
  revokeGuestShare,
} from '@adea-ai/db'
import { DEVICE_LEAD_PROFILE_PIN } from '@adea-ai/types'
import { guestSha256Hex } from '@adea-ai/api-client/guest-shares'

const connectionUrl = process.env.DATABASE_URL
if (!connectionUrl) throw new Error('DATABASE_URL is required for this lane')

mock.module('@tanstack/solid-router', () => ({
  createFileRoute: () => (options: unknown) => options,
}))
mock.module(
  '../../src/server/workspace-principal',
  withNativeAuthorityPorts(() => ({
    resolveWorkspacePrincipal: async (request: Request) => ({
      clearTemporaryCredential: false,
      principal: { kind: 'user' as const, userId: request.headers.get('x-test-user-id')! },
      sessionRotated: false,
      temporary: false,
    }),
  }))
)

type Route = Readonly<{
  server: {
    handlers: Record<
      string,
      (input: { request: Request; params: Record<string, string> }) => Promise<Response>
    >
  }
}>
const secret = () => randomBytes(32).toString('base64url')

describe('a create sent again after its answer was lost', () => {
  let connection: DatabaseConnection
  let shares: Route
  let externalAgents: Route
  let agents: Route
  const guestShares = process.env.ADEA_GUEST_SHARES
  const authSecret = process.env.AUTH_SECRET

  beforeAll(async () => {
    process.env.ADEA_GUEST_SHARES = 'enabled'
    process.env.AUTH_SECRET = randomBytes(32).toString('hex')
    connection = createDatabase(connectionUrl)
    shares = (
      await import('../../src/start/routes/api/v1/workspaces/$workspaceId/channels/$channelId/guest-shares')
    ).Route as unknown as Route
    externalAgents = (await import('../../src/start/routes/api/v1/account/external-agents'))
      .Route as unknown as Route
    agents = (await import('../../src/start/routes/api/v1/workspaces/$workspaceId/agents'))
      .Route as unknown as Route
  })
  afterAll(async () => {
    if (guestShares === undefined) delete process.env.ADEA_GUEST_SHARES
    else process.env.ADEA_GUEST_SHARES = guestShares
    if (authSecret === undefined) delete process.env.AUTH_SECRET
    else process.env.AUTH_SECRET = authSecret
    await connection.close()
  })

  const person = () =>
    createUserWithAuthIdentity(connection.db, {
      identity: { provider: 'better-auth', subject: randomUUID() },
      profile: { displayName: 'Sam' },
    })
  const poster =
    (route: Route, userId: string, params: Record<string, string> = {}) =>
    async (body: unknown, key?: string) => {
      const response = await route.server.handlers.POST!({
        params,
        request: new Request('http://localhost/api/v1/create', {
          body: JSON.stringify(body),
          headers: {
            'content-type': 'application/json',
            origin: 'http://localhost',
            'x-test-user-id': userId,
            ...(key === undefined ? {} : { 'idempotency-key': key }),
          },
          method: 'POST',
        }),
      })
      return { body: (await response.json()) as any, status: response.status }
    }

  test('a guest link is made once, and its answer opens it', async () => {
    const owner = await person()
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: randomUUID(),
      name: 'Shares',
      owner,
    })
    const channel = await createGroupChannel(connection.db, workspace.id, owner, {
      idempotencyKey: randomUUID(),
      title: 'Shared',
    })
    const post = poster(shares, owner.userId, {
      channelId: channel.id,
      workspaceId: workspace.id,
    })
    const list = () => listGuestShares(connection.db, owner, workspace.id, channel.id)
    const body = { allowFeedback: false, lifetime: '1h', sealed: secret() }
    const key = secret()
    const [first, second] = await Promise.all([post(body, key), post(body, key)])
    expect([first.status, second.status]).toEqual([201, 201])
    expect(second.body.share.id).toBe(first.body.share.id)
    expect(second.body.token).toBe(first.body.token)
    expect(await list()).toHaveLength(1)
    expect(
      await openGuestShare(connection.db, {
        bindingDigest: await guestSha256Hex(secret()),
        shareId: first.body.share.id,
        tokenDigest: await guestSha256Hex(second.body.token),
      })
    ).toMatchObject({ sealed: body.sealed, status: 'open' })

    // Another snapshot under the same key is another link, with another token.
    const other = await post({ ...body, sealed: secret() }, key)
    expect(other.body.share.id).not.toBe(first.body.share.id)
    expect(other.body.token).not.toBe(first.body.token)
    // A revoked link stays revoked, however late the repeat arrives.
    await revokeGuestShare(connection.db, owner, workspace.id, first.body.share.id)
    expect((await post(body, key)).body.share.revokedAt).not.toBeNull()
    expect(await list()).toHaveLength(2)
    // A key that could be guessed is refused; a client from before keys still makes its link.
    expect((await post(body, 'short')).status).toBe(400)
    expect((await post(body)).status).toBe(201)
  })

  test('an external agent is connected once, with the token the first answer had', async () => {
    const owner = await person()
    const post = poster(externalAgents, owner.userId)
    const body = { label: 'Grok', provider: 'grok_bot', recipientKey: secret() }
    const key = secret()
    const [first, second] = await Promise.all([post(body, key), post(body, key)])
    expect([first.status, second.status]).toEqual([201, 201])
    expect(second.body).toEqual(first.body)
    expect(first.body.token).toMatch(/^xat_[A-Za-z0-9_-]{43}$/)
    expect(await listExternalAgentConnections(connection.db, owner)).toHaveLength(1)
    // The same request from someone else is theirs, not a way to this one.
    const stranger = await person()
    const theirs = await poster(externalAgents, stranger.userId)(body, key)
    expect(theirs.body.connection.id).not.toBe(first.body.connection.id)
    expect(theirs.body.token).not.toBe(first.body.token)
    expect((await post(body, 'short')).status).toBe(400)
  })

  test('an agent whose caller named no key is made once by the client', async () => {
    const owner = await person()
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: randomUUID(),
      name: 'Agents',
      owner,
    })
    const { createApiClient } = await import('@adea-ai/api-client')
    let lost = 1
    const made: string[] = []
    const client = createApiClient({
      baseUrl: 'http://localhost/api',
      fetchImpl: async (input, init) => {
        const request = new Request(input, init)
        request.headers.set('x-test-user-id', owner.userId)
        request.headers.set('origin', 'http://localhost')
        const response = await agents.server.handlers.POST!({
          params: { workspaceId: workspace.id },
          request,
        })
        made.push(((await response.clone().json()) as any).agent.id)
        if (lost-- > 0) throw new TypeError('connection lost')
        return response
      },
    })
    const input = { name: 'Helper', ...DEVICE_LEAD_PROFILE_PIN }
    await expect(client.createAgent(workspace.id, input)).rejects.toThrow()
    const { agent } = await client.createAgent(workspace.id, input)
    expect(made).toEqual([agent.id, agent.id])
    // Once answered, the same words again are another agent.
    expect((await client.createAgent(workspace.id, input)).agent.id).not.toBe(agent.id)
  })
})
