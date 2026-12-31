// Every workspace write, called by a plain member against somebody else's things on a real database:
// a person who is not in the members-only project, then one who edits it beside its author. Each is
// refused before its body is judged, and no row of the workspace changes.
//
// The routes come from the file system, so a new write route is swept from the day it is added.
// Relay writes keep their state in the relay object, not in this database: `HELD_BY_THE_RELAY`.
//
// Lane: bun test --conditions=react-server (DATABASE_URL). Skipped without a database.
import { withNativeAuthorityPorts } from '../helpers/native-authority-ports'
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import {
  addWorkspaceMembership,
  agentMemory,
  conversationGuestFeedback,
  conversationGuestShares,
  createAgent,
  createDatabase,
  createGroupChannelFromSelection,
  createMessage,
  createProject,
  createTask,
  createUserWithAuthIdentity,
  createWorkspaceInvitation,
  createWorkspaceWithOwner,
  type DatabaseConnection,
  externalAgentConnections,
  externalAgentDeliveries,
  externalAgentReplies,
  provisionPrimaryProjectChannel,
  pushDevices,
  runtimeNodes,
  setProjectMember,
  setProjectVisibility,
  type UserPrincipalRef,
} from '@adea-ai/db'
import { sql } from 'drizzle-orm'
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
    resolveWorkspacePrincipal: async (request: Request) => ({
      clearTemporaryCredential: false,
      email: 'member@example.test',
      principal: { kind: 'user' as const, userId: request.headers.get('x-test-user-id')! },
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
const V1 = 'api/v1/workspaces/$workspaceId/'

/** Asks the relay object first; `pi-device-relay.test.ts` covers who may write each. */
const HELD_BY_THE_RELAY = new Set([
  'PUT relay/background',
  'PUT relay/octy-host',
  // `readable-names.test.ts` in packages/db covers whose names a member may seal.
  'POST relay/readable-names',
  'POST relay/session-approvals/index',
  'PUT relay/session-approvals/$requestId',
  'DELETE relay/session-approvals/$requestId',
])

/** Adds a row of the caller's own, so there is nothing of somebody else's to change. */
const ADDS_THEIR_OWN = new Set(['POST agents/$agentId/memory'])
const EDITOR_ADDS_THEIR_OWN = new Set([
  ...ADDS_THEIR_OWN,
  'POST channels/$channelId/messages',
  'POST channels/$channelId/guest-shares',
])

/** Per person: these look only among the caller's own entries or devices, and find none. */
const FINDS_NONE_OF_THEIR_OWN: Readonly<Record<string, number>> = {
  'DELETE account/push/devices/$deviceId': 200,
  'DELETE agents/$agentId/memory/$entryId': 200,
  'PATCH agents/$agentId/memory/$entryId': 409,
  'POST agents/$agentId/memory/$entryId/review': 409,
  'POST agents/$agentId/memory/reset': 200,
}

const digest = () => randomUUID().replaceAll('-', '').repeat(2)
const seal = (messageId: string, field: 'body' | 'agent-memory') => ({
  ciphertext: 'c2VhbGVk',
  ckv: 1,
  field,
  messageId,
  nonce: 'AAAAAAAAAAAAAAAA',
  workspaceId: 'cp-workspace',
})

type Handler = (input: { request: Request; params: Record<string, string> }) => Promise<Response>

describe.skipIf(!connectionUrl)('what a plain member can write', () => {
  let owner: UserPrincipalRef
  let author: UserPrincipalRef
  let outsider: UserPrincipalRef
  let editor: UserPrincipalRef
  let workspaceId: string
  let params: Record<string, string>
  let bodies: Record<string, unknown>
  let writes: { name: string; handler: Handler }[]
  const guestShares = process.env.ADEA_GUEST_SHARES

  beforeAll(async () => {
    process.env.ADEA_GUEST_SHARES = 'enabled'
    connection = createDatabase(connectionUrl!)
    const { db } = connection
    const person = (displayName: string) =>
      createUserWithAuthIdentity(db, {
        identity: { provider: 'better-auth', subject: `reach-${randomUUID()}` },
        profile: { displayName },
      })
    ;[owner, author, outsider, editor] = [
      await person('Owner'),
      await person('Author'),
      await person('Outsider'),
      await person('Editor'),
    ]
    const { workspace } = await createWorkspaceWithOwner(db, {
      idempotencyKey: randomUUID(),
      name: 'Reach',
      owner,
    })
    workspaceId = workspace.id
    for (const member of [author, outsider, editor])
      await addWorkspaceMembership(db, workspaceId, member, 'member')
    const project = await createProject(db, workspaceId, owner, { iconKey: 'box', name: 'Private' })
    const channel = await provisionPrimaryProjectChannel(db, workspaceId, project.id, owner)
    const agent = await createAgent(db, workspaceId, owner, {
      name: 'Private agent',
      profileId: 'profile_reach',
      profileVersion: '1',
      projectId: project.id,
    })
    const task = await createTask(
      db,
      workspaceId,
      owner,
      { objective: 'Private', projectId: project.id, title: 'Private' },
      { idempotencyKey: randomUUID(), requestId: randomUUID() }
    )
    await setProjectVisibility(db, workspaceId, project.id, owner, 'members')
    for (const member of [author, editor])
      await setProjectMember(db, workspaceId, project.id, owner, {
        role: 'editor',
        userId: member.userId,
      })
    const messageId = randomUUID()
    await createMessage(db, workspaceId, channel.id, author, {
      bodySealed: seal(messageId, 'body') as never,
      id: messageId,
      idempotencyKey: randomUUID(),
      sender: author,
    })
    await createGroupChannelFromSelection(db, workspaceId, owner, {
      channelId: randomUUID(),
      idempotencyKey: randomUUID(),
      now: new Date().toISOString(),
      selection: { agents: [], humans: [author.userId] },
      title: 'Group',
    })
    const entryId = randomUUID()
    await db.insert(agentMemory).values({
      agentId: agent.id,
      id: entryId,
      ownerUserId: author.userId,
      sourceKind: 'conversation',
      status: 'pending',
      textSealed: seal(entryId, 'agent-memory') as never,
      workspaceId,
    })
    const [share] = await db
      .insert(conversationGuestShares)
      .values({
        allowFeedback: true,
        channelId: channel.id,
        expiresAt: new Date(Date.now() + 600_000),
        ownerUserId: author.userId,
        sealed: 'c2VhbGVk',
        tokenDigest: digest(),
        workspaceId,
      })
      .returning()
    const [feedback] = await db
      .insert(conversationGuestFeedback)
      .values({ sealed: 'c2VhbGVk', shareId: share!.id })
      .returning()
    const { invitation } = await createWorkspaceInvitation(db, workspaceId, owner, {
      email: `reach-${randomUUID()}@example.test`,
      role: 'member',
    })
    const [node] = await db
      .insert(runtimeNodes)
      .values({
        displayName: 'Author machine',
        kind: 'local_device',
        ownerUserId: author.userId,
        platform: 'darwin',
        softwareVersion: '1.0.0',
        workspaceId,
      })
      .returning()
    const [link] = await db
      .insert(externalAgentConnections)
      .values({
        label: 'Author agent',
        provider: 'openai_dot',
        recipientKey: 'A'.repeat(43),
        tokenDigest: digest(),
        userId: author.userId,
      })
      .returning()
    const conversationRef = `conv_${digest()}`
    const [delivery] = await db
      .insert(externalAgentDeliveries)
      .values({
        answerDueAt: new Date(Date.now() + 60_000),
        claimDigest: digest(),
        claimExpiresAt: new Date(Date.now() + 600_000),
        connectionId: link!.id,
        conversationRef,
        deliveryKey: 'delivery',
        purpose: 'message',
      })
      .returning()
    const [reply] = await db
      .insert(externalAgentReplies)
      .values({
        connectionId: link!.id,
        deliveryId: delivery!.id,
        replyId: 'reply',
        sealed: { ciphertext: 'c2VhbGVk', enc: 'c2VhbGVk' },
      })
      .returning()
    const [device] = await db
      .insert(pushDevices)
      .values({
        address: `reach-${randomUUID()}`,
        platform: 'android',
        preferences: {} as never,
        userId: author.userId,
      })
      .returning()

    params = {
      connectionId: link!.id,
      deliveryKey: 'delivery',
      deviceId: device!.id,
      agentId: agent.id,
      channelId: channel.id,
      entryId,
      feedbackId: feedback!.id,
      invitationId: invitation.id,
      messageId,
      projectId: project.id,
      // Kinds this workspace has none of.
      commandId: task.id,
      contentId: task.id,
      grantId: 'unknown-grant',
      intentId: task.id,
      profileId: task.id,
      step: 'accept',
      action: 'push',
      turnId: task.id,
      runtimeNodeId: node!.id,
      shareId: share!.id,
      taskId: task.id,
      threadRootMessageId: messageId,
      userId: author.userId,
      workspaceId,
    }
    // Only where the body is read before the refusal; every other write refuses an empty one too.
    bodies = {
      'PATCH agents/$agentId/memory/$entryId': {
        expectedRevision: 1,
        textSealed: seal(entryId, 'agent-memory'),
      },
      'POST agents/$agentId/memory/$entryId/review': { decision: 'reject', expectedRevision: 1 },
      'PATCH messages/$messageId': { bodySealed: seal(messageId, 'body') },
      'PATCH projects/$projectId': { name: 'Taken over' },
      'PATCH projects/$projectId/visibility': { visibility: 'workspace' },
      'POST agents/$agentId/memory/reset': { scope: 'agent' },
      'POST artifact-references': {
        grantId: 'unknown-grant',
        revision: 1,
        target: {
          artifactId: task.id,
          audienceWorkspaceId: workspaceId,
          checksumSha256: 'a'.repeat(64),
          sourceWorkspaceId: workspaceId,
          version: 1,
        },
      },
      'POST channels/$channelId/external-replies': {
        agentId: agent.id,
        bodySealed: seal(task.id, 'body'),
        id: task.id,
        replyId: 'reply',
      },
      'POST channels/$channelId/turns': {
        agentId: agent.id,
        dispatchRevision: 1,
        triggerMessageId: messageId,
      },
      'POST account/external-agents/$connectionId/deliveries': {
        answerWithinSeconds: 60,
        claimDigest: digest(),
        conversationRef,
        deliveryKey: 'another',
        purpose: 'message',
      },
      'POST account/external-agents/$connectionId/deliveries/$deliveryKey': { state: 'cancelled' },
      'POST account/external-agents/$connectionId/files': {
        contentBase64: 'YQ==',
        name: 'a.txt',
      },
      'POST account/external-agents/$connectionId/replies/ack': { replyIds: [reply!.id] },
      'POST guest-feedback/$feedbackId': { decision: 'dismissed' },
      'POST guest-share-policy': { enabled: false },
      'POST projects/$projectId/restore': { confirmed: true, expectedVersion: 1 },
      'POST workspace/archive': { confirmed: true },
      'POST workspace/delete': { confirmationName: 'Reach', expectedVersion: 1 },
      'PATCH tasks/$taskId': { title: 'Taken over' },
      'POST tasks': { objective: 'Mine', projectId: project.id, title: 'Mine' },
      'POST tasks/$taskId/artifacts': { artifactRefs: [] },
      'POST tasks/$taskId/assign': { agentId: agent.id },
      'POST tasks/$taskId/dependencies': { dependencyIds: [] },
      'POST tasks/$taskId/follow-up': {
        dueAt: '2030-01-01T09:00:00Z',
        op: 'schedule',
        title: 'Mine',
      },
      'POST tasks/$taskId/project': { projectId: null },
      'PUT projects/$projectId/members/$userId': { role: 'viewer' },
    }

    writes = []
    // Every route that names a thing by id could be given somebody else's.
    const files = [...new Bun.Glob('api/**/*.ts').scanSync(ROUTES)]
      .filter((file) => /^api\/(v1\/)?(account|workspaces)\/.*\$/.test(file))
      .toSorted()
    for (const file of files) {
      const { Route } = await import(ROUTES + file)
      const name = file
        .replace(/\.ts$/, '')
        .replace(V1, '')
        .replace('api/v1/account', 'account')
        .replace('api/workspaces/$workspaceId', 'workspace')
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'])
        if (Route.server?.handlers?.[method])
          writes.push({ handler: Route.server.handlers[method], name: `${method} ${name}` })
    }
  })

  afterAll(async () => {
    if (guestShares === undefined) delete process.env.ADEA_GUEST_SHARES
    else process.env.ADEA_GUEST_SHARES = guestShares
    await connection?.close()
    connection = undefined
  })

  const call = async (name: string, by: UserPrincipalRef) => {
    const method = name.split(' ')[0]!
    const { handler } = writes.find((write) => write.name === name)!
    const response = await handler({
      params,
      request: new Request('https://adea.test/write', {
        ...(method === 'DELETE' ? {} : { body: JSON.stringify(bodies[name] ?? {}) }),
        headers: {
          'content-type': 'application/json',
          'idempotency-key': 'reach',
          'if-match': '1',
          origin: 'https://adea.test',
          'x-request-id': randomUUID(),
          'x-test-user-id': by.userId,
        },
        method,
      }),
    })
    await response.body?.cancel()
    return response.status
  }
  /** Every row of the workspace, table by table; authorization decisions are recorded on purpose. */
  const everything = async () => {
    const { db } = connection!
    const tables = await db.execute<{ name: string }>(sql`
      select c.table_name as name from information_schema.columns c
      join information_schema.tables t using (table_schema, table_name)
      where c.table_schema = 'app' and c.column_name = 'workspace_id' and t.table_type = 'BASE TABLE'
        and c.table_name not like '%audit%' order by 1`)
    const rows: Record<string, unknown> = {}
    for (const { name } of tables)
      rows[name] = await db.execute(
        sql`select md5(coalesce(string_agg(r::text, '|' order by r::text), '')) as rows
            from ${sql.identifier('app')}.${sql.identifier(name)} r where workspace_id = ${workspaceId}`
      )
    rows.workspaces = await db.execute(sql`select * from app.workspaces where id = ${workspaceId}`)
    rows.feedback = await db.execute(
      sql`select * from app.conversation_guest_feedback where share_id = ${params.shareId!}`
    )
    for (const [table, column, id] of [
      ['external_agent_connections', 'id', params.connectionId!],
      ['external_agent_deliveries', 'connection_id', params.connectionId!],
      ['external_agent_replies', 'connection_id', params.connectionId!],
      ['push_devices', 'id', params.deviceId!],
    ] as const)
      rows[table] = await db.execute(
        sql`select * from app.${sql.identifier(table)} where ${sql.identifier(column)} = ${id}`
      )
    return rows
  }

  const sweep = async (by: UserPrincipalRef, allowed: (name: string) => boolean) => {
    const before = await everything()
    const answered: Record<string, number> = {}
    for (const { name } of writes) {
      if (HELD_BY_THE_RELAY.has(name) || allowed(name)) continue
      const status = await call(name, by)
      if (status !== 404 && status !== 403) answered[name] = status
    }
    expect(answered).toEqual(FINDS_NONE_OF_THEIR_OWN)
    expect(await everything()).toEqual(before)
  }

  test('someone outside a members-only project changes nothing in it, nor in another account', async () => {
    expect(writes.length).toBeGreaterThan(95)
    await sweep(outsider, (name) => ADDS_THEIR_OWN.has(name))
  })

  test('an editor of the project changes nothing that is somebody else’s', async () => {
    await sweep(
      editor,
      // A project's tasks belong to its editors together (ADR 0012), so changing one is their right.
      (name) => EDITOR_ADDS_THEIR_OWN.has(name) || / tasks(\/|$)/.test(name)
    )
  })

  test('the same requests work for the person whose things they are', async () => {
    for (const name of [
      'POST agents/$agentId/memory/$entryId/review',
      'POST guest-feedback/$feedbackId',
      'DELETE guest-shares/$shareId',
      'DELETE messages/$messageId',
      'POST account/external-agents/$connectionId/replies/ack',
      'POST account/external-agents/$connectionId/deliveries/$deliveryKey',
      'DELETE account/external-agents/$connectionId/files',
      'DELETE account/external-agents/$connectionId',
      'DELETE account/push/devices/$deviceId',
    ])
      expect({ name, status: await call(name, author) }).toEqual({ name, status: 200 })
    for (const name of ['PATCH projects/$projectId/visibility', 'POST guest-share-policy'])
      expect({ name, status: await call(name, owner) }).toEqual({ name, status: 200 })
  })
})
