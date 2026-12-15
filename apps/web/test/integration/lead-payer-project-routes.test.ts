// Route → PostgreSQL flows for a new conversation's project and a lead turn's requested payer.
//
// Coverage class: real product route modules, real handlers, real database. As in
// group-channel-routes.test.ts, `@tanstack/solid-router` is an identity `createFileRoute` and
// `resolveWorkspacePrincipal` reads the caller from an `x-test-user-id` header.
//
//   DATABASE_URL=... DATABASE_URL_UNPOOLED=... DATABASE_MIGRATION_URL=... \
//     bun test --conditions=react-server --timeout 60000 \
//     apps/web/test/integration/lead-payer-project-routes.test.ts

import { withNativeAuthorityPorts } from '../helpers/native-authority-ports'
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { randomUUID } from 'node:crypto'

import {
  addWorkspaceMembership,
  archiveProject,
  createDatabase,
  createProject,
  createTemporaryUserSession,
  createWorkspaceWithOwner,
  ensureWorkspaceLead,
  resolveLeadTurnAuthority,
  type DatabaseConnection,
  type UserPrincipalRef,
} from '@adea-ai/db'

import { sealedBody } from '../fixtures/sealed-body'

const connectionUrl = process.env.DATABASE_URL

if (!connectionUrl) {
  throw new Error(
    'DATABASE_URL is required for the payer and project route lane: run it through `bun run test:integration`'
  )
}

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
type RouteModule = { server: { handlers: Record<'POST', Handler> } }

describe.skipIf(!connectionUrl)('new conversation project and lead payer routes', () => {
  let connection: DatabaseConnection
  let channelsRoute: RouteModule
  let messagesRoute: RouteModule
  let participantsRoute: RouteModule
  let turnsRoute: RouteModule

  beforeAll(async () => {
    connection = createDatabase(connectionUrl!)
    channelsRoute = (await import('../../src/start/routes/api/v1/workspaces/$workspaceId/channels'))
      .Route as unknown as RouteModule
    messagesRoute = (
      await import('../../src/start/routes/api/v1/workspaces/$workspaceId/channels/$channelId/messages')
    ).Route as unknown as RouteModule
    participantsRoute = (
      await import('../../src/start/routes/api/v1/workspaces/$workspaceId/channels/$channelId/participants')
    ).Route as unknown as RouteModule
    turnsRoute = (
      await import('../../src/start/routes/api/v1/workspaces/$workspaceId/channels/$channelId/turns')
    ).Route as unknown as RouteModule
  })
  afterAll(async () => connection?.close())

  async function fixture() {
    const owner = (
      await createTemporaryUserSession(connection.db, {
        credentialDigest: `payer-project-${randomUUID()}`,
        expiresAt: new Date(Date.now() + 60_000),
      })
    ).principal
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: randomUUID(),
      name: 'Payer and project routes',
      owner,
    })
    const lead = await ensureWorkspaceLead(connection.db, workspace.id, owner)
    const project = await createProject(connection.db, workspace.id, owner, {
      iconKey: 'engineering',
      name: 'Launch',
    })
    return { owner, workspace, lead, project }
  }

  function post(
    route: RouteModule,
    url: string,
    params: Record<string, string>,
    as: UserPrincipalRef,
    body: unknown,
    headers: Record<string, string> = {}
  ) {
    return route.server.handlers.POST({
      request: new Request(`http://localhost${url}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
          'x-test-user-id': as.userId,
          ...headers,
        },
        body: JSON.stringify(body),
      }),
      params,
    })
  }
  const topic = (
    f: Awaited<ReturnType<typeof fixture>>,
    body: Record<string, unknown> = {}
  ): Promise<Response> =>
    post(
      channelsRoute,
      `/api/v1/workspaces/${f.workspace.id}/channels`,
      { workspaceId: f.workspace.id },
      f.owner,
      { kind: 'direct_agent', mode: 'new_topic', agentId: f.lead.id, title: 'Plan', ...body }
    )

  test('a new topic takes an active project of the workspace, and only on a new topic', async () => {
    const f = await fixture()
    const inProject = await topic(f, { projectId: f.project.id })
    expect(inProject.status).toBe(201)
    expect(((await inProject.json()) as { channel: { projectId?: string } }).channel).toMatchObject(
      { kind: 'direct_agent', projectId: f.project.id }
    )
    const outside = await topic(f)
    expect(outside.status).toBe(201)
    expect(
      ((await outside.json()) as { channel: { projectId?: string | null } }).channel.projectId ??
        null
    ).toBeNull()
    // The default lane and a malformed id are refused before the database.
    const { mode: _mode, ...lane } = {
      kind: 'direct_agent',
      mode: 'new_topic',
      agentId: f.lead.id,
      title: 'Plan',
    }
    expect(
      (
        await post(
          channelsRoute,
          `/api/v1/workspaces/${f.workspace.id}/channels`,
          { workspaceId: f.workspace.id },
          f.owner,
          { ...lane, projectId: f.project.id }
        )
      ).status
    ).toBe(400)
    expect((await topic(f, { projectId: 'not-a-project' })).status).toBe(400)
    await archiveProject(connection.db, f.workspace.id, f.project.id, f.owner)
    expect((await topic(f, { projectId: f.project.id })).status).toBe(404)
    expect((await topic(f, { projectId: randomUUID() })).status).toBe(404)
  })

  test('a lead turn keeps the payer picked for it; a payer without a lead turn is refused', async () => {
    const f = await fixture()
    const created = await topic(f)
    const channelId = ((await created.json()) as { channel: { id: string } }).channel.id
    const url = `/api/v1/workspaces/${f.workspace.id}/channels/${channelId}/messages`
    const params = { workspaceId: f.workspace.id, channelId }
    const admitted = await post(messagesRoute, url, params, f.owner, {
      leadTurn: true,
      ...sealedBody('Pay with my key', 'prompt'),
      requestedPayer: { fundingSource: 'byo_api' },
    })
    expect(admitted.status).toBe(201)
    const { leadTurn } = (await admitted.json()) as { leadTurn: { intentId: string } }
    expect(
      (await resolveLeadTurnAuthority(connection.db, f.workspace.id, leadTurn.intentId, f.owner))
        .requestedFundingSource
    ).toBe('byo_api')
    for (const body of [
      { ...sealedBody('No lead turn'), requestedPayer: { fundingSource: 'byo_api' } },
      {
        leadTurn: true,
        ...sealedBody('Unknown payer', 'prompt'),
        requestedPayer: { fundingSource: 'card' },
      },
      {
        leadTurn: true,
        ...sealedBody('Owner claim', 'prompt'),
        requestedPayer: { fundingSource: 'byo_api', ownerRef: 'someone' },
      },
    ])
      expect((await post(messagesRoute, url, params, f.owner, body)).status).toBe(400)
  })

  test('a topic in a project becomes a group in it, whose addressed lead turn takes a payer', async () => {
    const f = await fixture()
    const member = (
      await createTemporaryUserSession(connection.db, {
        credentialDigest: `payer-project-member-${randomUUID()}`,
        expiresAt: new Date(Date.now() + 60_000),
      })
    ).principal
    await addWorkspaceMembership(connection.db, f.workspace.id, member, 'member')
    const created = await topic(f, { projectId: f.project.id })
    const { channel } = (await created.json()) as { channel: { id: string; version: number } }
    const params = { workspaceId: f.workspace.id, channelId: channel.id }
    const base = `/api/v1/workspaces/${f.workspace.id}/channels/${channel.id}`

    // Adding someone converts it in place, and the group stays in the project.
    const converted = await post(
      participantsRoute,
      `${base}/participants`,
      params,
      f.owner,
      { selection: { agents: [], humans: [member.userId] } },
      { 'if-match': String(channel.version) }
    )
    expect(converted.status).toBe(200)
    expect(((await converted.json()) as { channel: unknown }).channel).toMatchObject({
      id: channel.id,
      kind: 'group',
      projectId: f.project.id,
    })

    // A group message addresses the lead; the address request names the payer.
    const sent = await post(messagesRoute, `${base}/messages`, params, f.owner, {
      ...sealedBody('Please plan it'),
      groupAddressRequest: { schemaVersion: 'group-address/v1', agentIds: [f.lead.id] },
    })
    expect(sent.status).toBe(201)
    const triggerMessageId = ((await sent.json()) as { message: { id: string } }).message.id
    const address = (requestedPayer?: unknown) =>
      post(turnsRoute, `${base}/turns`, params, f.owner, {
        agentId: f.lead.id,
        dispatchRevision: 1,
        triggerMessageId,
        ...(requestedPayer === undefined ? {} : { requestedPayer }),
      })
    // The message already holds the claim, so admitting it answers 200 with the dispatch.
    const admitted = await address({ fundingSource: 'byo_api' })
    expect(admitted.status).toBe(200)
    const { dispatch, turn } = (await admitted.json()) as {
      dispatch: string
      turn: { leadTurnIntentId: string }
    }
    expect(dispatch).toBe('admitted')
    expect(
      (
        await resolveLeadTurnAuthority(
          connection.db,
          f.workspace.id,
          turn.leadTurnIntentId,
          f.owner
        )
      ).requestedFundingSource
    ).toBe('byo_api')
    // The payer is part of the turn's identity: the same request converges, another payer conflicts.
    expect((await address({ fundingSource: 'byo_api' })).status).toBe(200)
    expect((await address({ fundingSource: 'hq_managed' })).status).toBe(409)
    expect((await address()).status).toBe(409)
    expect((await address({ fundingSource: 'card' })).status).toBe(400)

    // The payer can ride on the address request itself: the receipt names it, and an admission
    // retried after a reload (no payer in hand) is held to it.
    const kept = await post(messagesRoute, `${base}/messages`, params, f.owner, {
      ...sealedBody('Keep my payer'),
      groupAddressRequest: {
        schemaVersion: 'group-address/v1',
        agentIds: [f.lead.id],
        requestedPayer: { fundingSource: 'byo_api' },
      },
    })
    expect(kept.status).toBe(201)
    const keptBody = (await kept.json()) as {
      groupAddressRequest: { requestedPayer?: unknown }
      message: { id: string }
    }
    expect(keptBody.groupAddressRequest.requestedPayer).toEqual({ fundingSource: 'byo_api' })
    const retried = await post(turnsRoute, `${base}/turns`, params, f.owner, {
      agentId: f.lead.id,
      dispatchRevision: 1,
      triggerMessageId: keptBody.message.id,
    })
    expect(retried.status).toBe(200)
    const retriedTurn = ((await retried.json()) as { turn: { leadTurnIntentId: string } }).turn
    expect(
      (
        await resolveLeadTurnAuthority(
          connection.db,
          f.workspace.id,
          retriedTurn.leadTurnIntentId,
          f.owner
        )
      ).requestedFundingSource
    ).toBe('byo_api')
    for (const requestedPayer of [{ fundingSource: 'card' }, { fundingSource: 'byo_api', x: 1 }])
      expect(
        (
          await post(messagesRoute, `${base}/messages`, params, f.owner, {
            ...sealedBody('Bad payer'),
            groupAddressRequest: {
              schemaVersion: 'group-address/v1',
              agentIds: [f.lead.id],
              requestedPayer,
            },
          })
        ).status
      ).toBe(400)

    // A group lead-mode turn takes a payer too; a lead turn that also addresses is still refused.
    const lead = await post(messagesRoute, `${base}/messages`, params, f.owner, {
      leadTurn: true,
      ...sealedBody('Lead turn in the group', 'prompt'),
      requestedPayer: { fundingSource: 'external_subscription' },
    })
    expect(lead.status).toBe(201)
    const { leadTurn } = (await lead.json()) as { leadTurn: { intentId: string } }
    expect(
      (await resolveLeadTurnAuthority(connection.db, f.workspace.id, leadTurn.intentId, f.owner))
        .requestedFundingSource
    ).toBe('external_subscription')
  })
})
