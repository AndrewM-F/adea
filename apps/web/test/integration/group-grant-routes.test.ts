// Route → PostgreSQL flows for group standing, revocation, sharing and foreign-Agent candidates (#1178).
//
// Coverage class: real product route modules, real handlers, real database, real @adea-ai/db
// decisions. Two seams are injected, as in group-channel-routes.test.ts: an identity
// `createFileRoute`, and `resolveWorkspacePrincipal` reading the caller from `x-test-user-id`.
//
// Runs under `bun run test:integration` (react-server condition required):
//   DATABASE_URL=... DATABASE_URL_UNPOOLED=... DATABASE_MIGRATION_URL=... \
//     bun test --conditions=react-server --timeout 60000 \
//     apps/web/test/integration/group-grant-routes.test.ts

import { withNativeAuthorityPorts } from '../helpers/native-authority-ports'
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'

import {
  addWorkspaceMembership,
  createAgent,
  createDatabase,
  createTemporaryUserSession,
  createWorkspaceWithOwner,
  groupAudienceGrants,
  groupSharingGrants,
  type DatabaseConnection,
  type UserPrincipalRef,
} from '@adea-ai/db'

import { sealedBody, textOf } from '../fixtures/sealed-body'

const connectionUrl = process.env.DATABASE_URL

if (!connectionUrl) {
  // A missing database fails the lane; a silent skip would hide every route flow.
  throw new Error(
    'DATABASE_URL is required for the group grant route lane: run it through `bun run test:integration`'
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
type RouteModule = { server: { handlers: Record<'GET' | 'POST', Handler> } }
type Fixture = Awaited<ReturnType<typeof setupFixture>>
type StandingMember = {
  expiresAt: string | null
  inForce: boolean
  joinedAt: string
  joinedSequence: number
  participant: { kind: 'user'; userId: string } | { kind: 'agent'; agentId: string }
  state: string
}

let connection: DatabaseConnection
const routes = {} as Record<
  'candidates' | 'channels' | 'messages' | 'participants' | 'revocations' | 'shares' | 'standing',
  RouteModule
>

async function setupFixture() {
  const owner = await user('owner')
  const admin = await user('admin')
  const plain = await user('plain')
  const late = await user('late')
  const outsider = await user('outsider')
  const { workspace } = await createWorkspaceWithOwner(connection.db, {
    idempotencyKey: randomUUID(),
    name: 'Group grant routes',
    owner,
  })
  await addWorkspaceMembership(connection.db, workspace.id, admin, 'admin')
  await addWorkspaceMembership(connection.db, workspace.id, plain, 'member')
  await addWorkspaceMembership(connection.db, workspace.id, late, 'member')
  return { admin, late, outsider, owner, plain, workspace }
}

async function user(label: string): Promise<UserPrincipalRef> {
  return (
    await createTemporaryUserSession(connection.db, {
      credentialDigest: `group-grant-routes-${label}-${randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
  ).principal
}

function call(
  route: RouteModule,
  method: 'GET' | 'POST',
  url: string,
  params: Record<string, string>,
  options: { as?: UserPrincipalRef; body?: unknown; idempotencyKey?: string; ifMatch?: number } = {}
): Promise<Response> {
  const headers = new Headers({ 'content-type': 'application/json' })
  if (options.as) headers.set('x-test-user-id', options.as.userId)
  if (options.idempotencyKey) headers.set('idempotency-key', options.idempotencyKey)
  if (options.ifMatch) headers.set('if-match', String(options.ifMatch))
  return route.server.handlers[method]({
    params,
    request: new Request(`http://localhost${url}`, {
      headers,
      method,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    }),
  })
}

function base(f: Fixture, channelId: string) {
  return `/api/v1/workspaces/${f.workspace.id}/channels/${channelId}`
}

async function createGroup(f: Fixture, humans: UserPrincipalRef[]) {
  const channelId = randomUUID()
  const response = await call(
    routes.channels,
    'POST',
    `/api/v1/workspaces/${f.workspace.id}/channels`,
    { workspaceId: f.workspace.id },
    {
      as: f.owner,
      body: {
        channelId,
        kind: 'group',
        selection: { agents: [], humans: humans.map((human) => human.userId) },
        title: 'Grant routes',
      },
      idempotencyKey: randomUUID(),
    }
  )
  expect(response.status).toBe(201)
  const { channel } = (await response.json()) as { channel: { version: number } }
  return { channelId, version: channel.version }
}

async function setRoster(
  f: Fixture,
  channelId: string,
  version: number,
  humans: UserPrincipalRef[]
) {
  const response = await call(
    routes.participants,
    'POST',
    `${base(f, channelId)}/participants`,
    { channelId, workspaceId: f.workspace.id },
    {
      as: f.owner,
      body: { selection: { agents: [], humans: humans.map((human) => human.userId) } },
      ifMatch: version,
    }
  )
  expect(response.status).toBe(200)
  return ((await response.json()) as { channel: { version: number } }).channel.version
}

async function post(f: Fixture, channelId: string, as: UserPrincipalRef, text: string) {
  const response = await call(
    routes.messages,
    'POST',
    `${base(f, channelId)}/messages`,
    { channelId, workspaceId: f.workspace.id },
    { as, body: sealedBody(text), idempotencyKey: randomUUID() }
  )
  expect(response.status).toBeLessThan(300)
}

async function read(f: Fixture, channelId: string, as: UserPrincipalRef) {
  return call(
    routes.messages,
    'GET',
    `${base(f, channelId)}/messages`,
    { channelId, workspaceId: f.workspace.id },
    { as }
  )
}

async function texts(f: Fixture, channelId: string, as: UserPrincipalRef): Promise<string[]> {
  const response = await read(f, channelId, as)
  expect(response.status).toBe(200)
  const page = (await response.json()) as { messages: { bodySealed?: { ciphertext: string } }[] }
  return page.messages.map(textOf)
}

function standing(f: Fixture, channelId: string, as: UserPrincipalRef) {
  return call(
    routes.standing,
    'GET',
    `${base(f, channelId)}/standing`,
    {
      channelId,
      workspaceId: f.workspace.id,
    },
    { as }
  )
}

function revoke(f: Fixture, channelId: string, as: UserPrincipalRef, body: unknown) {
  return call(
    routes.revocations,
    'POST',
    `${base(f, channelId)}/revocations`,
    { channelId, workspaceId: f.workspace.id },
    { as, body }
  )
}

function share(f: Fixture, channelId: string, as: UserPrincipalRef, body: unknown) {
  return call(
    routes.shares,
    'POST',
    `${base(f, channelId)}/shares`,
    { channelId, workspaceId: f.workspace.id },
    { as, body }
  )
}

const userRef = (principal: UserPrincipalRef) => ({ kind: 'user', userId: principal.userId })

describe.skipIf(!connectionUrl)('group grant routes (#1178)', () => {
  beforeAll(async () => {
    connection = createDatabase(connectionUrl!)
    const root = '../../src/start/routes/api/v1/workspaces/$workspaceId'
    routes.channels = (await import(`${root}/channels`)).Route
    routes.messages = (await import(`${root}/channels/$channelId/messages`)).Route
    routes.participants = (await import(`${root}/channels/$channelId/participants`)).Route
    routes.revocations = (await import(`${root}/channels/$channelId/revocations`)).Route
    routes.shares = (await import(`${root}/channels/$channelId/shares`)).Route
    routes.standing = (await import(`${root}/channels/$channelId/standing`)).Route
    routes.candidates = (await import(`${root}/group-agent-candidates`)).Route
  })

  afterAll(async () => connection?.close())

  test('standing lists each member with join point and state, and carries no grant identity', async () => {
    const f = await setupFixture()
    const { channelId } = await createGroup(f, [f.owner, f.plain])
    const response = await standing(f, channelId, f.plain)
    expect(response.status).toBe(200)
    const raw = await response.text()
    expect(raw).not.toContain('audience:')
    expect(raw).not.toContain('revision')
    const body = JSON.parse(raw) as { standing: { channelId: string; members: StandingMember[] } }
    expect(body.standing.channelId).toBe(channelId)
    const ids = body.standing.members.map((member) =>
      member.participant.kind === 'user' ? member.participant.userId : member.participant.agentId
    )
    expect(ids.toSorted()).toEqual([f.owner.userId, f.plain.userId].toSorted())
    for (const member of body.standing.members) {
      expect(member.state).toBe('effective')
      expect(member.inForce).toBe(true)
      expect(member.expiresAt).toBeNull()
      expect(Number.isSafeInteger(member.joinedSequence)).toBe(true)
    }
  })

  test('standing is the same 404 for a workspace member outside the group and for an outsider', async () => {
    const f = await setupFixture()
    const { channelId } = await createGroup(f, [f.owner])
    expect((await standing(f, channelId, f.plain)).status).toBe(404)
    expect((await standing(f, channelId, f.outsider)).status).toBe(404)
    expect((await standing(f, randomUUID(), f.owner)).status).toBe(404)
    const anonymous = await call(routes.standing, 'GET', `${base(f, channelId)}/standing`, {
      channelId,
      workspaceId: f.workspace.id,
    })
    expect(anonymous.status).toBe(401)
  })

  test('revoking a member blocks their next read and post at once; the roster keeps them as revoked', async () => {
    const f = await setupFixture()
    const { channelId } = await createGroup(f, [f.owner, f.plain])
    await post(f, channelId, f.plain, 'before revoke')
    expect(await texts(f, channelId, f.plain)).toEqual(['before revoke'])

    const revoked = await revoke(f, channelId, f.owner, { participant: userRef(f.plain) })
    expect(revoked.status).toBe(200)
    expect(await revoked.json()).toEqual({ revoked: true })

    expect((await read(f, channelId, f.plain)).status).toBe(404)
    const write = await call(
      routes.messages,
      'POST',
      `${base(f, channelId)}/messages`,
      { channelId, workspaceId: f.workspace.id },
      { as: f.plain, body: sealedBody('after revoke'), idempotencyKey: randomUUID() }
    )
    expect(write.status).toBe(404)
    expect((await standing(f, channelId, f.plain)).status).toBe(404)

    const ownerView = (await (await standing(f, channelId, f.owner)).json()) as {
      standing: { members: StandingMember[] }
    }
    const plainRow = ownerView.standing.members.find(
      (member) => member.participant.kind === 'user' && member.participant.userId === f.plain.userId
    )
    expect(plainRow?.state).toBe('revoked')
    expect(plainRow?.inForce).toBe(false)
    expect(await texts(f, channelId, f.owner)).toEqual(['before revoke'])

    // A second revoke is idempotent and says so.
    const again = await revoke(f, channelId, f.owner, { participant: userRef(f.plain) })
    expect(await again.json()).toEqual({ revoked: false })
  })

  test('only group managers can revoke; everything else is the same 404 and changes nothing', async () => {
    const f = await setupFixture()
    const { channelId } = await createGroup(f, [f.owner, f.plain, f.late])
    // A plain member, an outsider, a missing member and a missing group all get the same answer.
    expect((await revoke(f, channelId, f.plain, { participant: userRef(f.late) })).status).toBe(404)
    expect((await revoke(f, channelId, f.outsider, { participant: userRef(f.late) })).status).toBe(
      404
    )
    expect((await revoke(f, channelId, f.owner, { participant: userRef(f.outsider) })).status).toBe(
      404
    )
    expect((await revoke(f, randomUUID(), f.owner, { participant: userRef(f.late) })).status).toBe(
      404
    )
    const [row] = await connection.db
      .select({ revokedAt: groupAudienceGrants.revokedAt })
      .from(groupAudienceGrants)
      .where(
        and(
          eq(groupAudienceGrants.channelId, channelId),
          eq(groupAudienceGrants.userId, f.late.userId)
        )
      )
    expect(row?.revokedAt).toBeNull()
    // An admin may revoke.
    expect((await revoke(f, channelId, f.admin, { participant: userRef(f.late) })).status).toBe(200)
  })

  test('malformed revoke and share bodies are 400: grant ids, revisions and instants are never accepted', async () => {
    const f = await setupFixture()
    const { channelId } = await createGroup(f, [f.owner, f.plain])
    for (const body of [
      {},
      { participant: { kind: 'user', userId: 'not-a-uuid' } },
      { grantId: `audience:${f.plain.userId}`, kind: 'audience' },
      { participant: userRef(f.plain), revision: 2 },
      { participant: { ...userRef(f.plain), name: 'Plain' } },
      { participant: userRef(f.plain), scope: 'everything' },
    ])
      expect((await revoke(f, channelId, f.owner, body)).status).toBe(400)
    for (const body of [
      { participant: userRef(f.plain), scope: 'earlier_history' },
      { expiresInMs: 0, participant: userRef(f.plain), scope: 'earlier_history' },
      { expiresInMs: -1, participant: userRef(f.plain), scope: 'earlier_history' },
      { expiresInMs: 1.5, participant: userRef(f.plain), scope: 'earlier_history' },
      { expiresInMs: 366 * 86_400_000, participant: userRef(f.plain), scope: 'earlier_history' },
      {
        expiresInMs: null,
        participant: userRef(f.plain),
        scope: 'earlier_history',
        issuedAt: '2000-01-01T00:00:00.000Z',
      },
      { expiresInMs: null, participant: userRef(f.plain), scope: 'all' },
    ])
      expect((await share(f, channelId, f.owner, body)).status).toBe(400)
  })

  test('a late joiner sees only their join point until a share; the share and its revoke take effect at once', async () => {
    const f = await setupFixture()
    const { channelId, version } = await createGroup(f, [f.owner])
    await post(f, channelId, f.owner, 'earlier')
    await setRoster(f, channelId, version, [f.owner, f.late])
    await post(f, channelId, f.owner, 'after join')
    expect(await texts(f, channelId, f.late)).toEqual(['after join'])

    // A summary share never unlocks history.
    expect(
      (
        await share(f, channelId, f.owner, {
          expiresInMs: null,
          participant: userRef(f.late),
          scope: 'earlier_summary',
        })
      ).status
    ).toBe(200)
    expect(await texts(f, channelId, f.late)).toEqual(['after join'])

    // A non-manager cannot share.
    expect(
      (
        await share(f, channelId, f.late, {
          expiresInMs: null,
          participant: userRef(f.late),
          scope: 'earlier_history',
        })
      ).status
    ).toBe(404)

    const shared = await share(f, channelId, f.owner, {
      expiresInMs: 60 * 60 * 1000,
      participant: userRef(f.late),
      scope: 'earlier_history',
    })
    expect(shared.status).toBe(200)
    expect(await texts(f, channelId, f.late)).toEqual(['earlier', 'after join'])

    const [row] = await connection.db
      .select()
      .from(groupSharingGrants)
      .where(eq(groupSharingGrants.grantId, `sharing:earlier_history:user:${f.late.userId}`))
    expect(row?.revision).toBe(1)
    // The server stamped the window: issued now, one hour long.
    const issuedAt = Date.parse(row!.issuedAt)
    expect(Math.abs(issuedAt - Date.now())).toBeLessThan(60_000)
    expect(Date.parse(row!.expiresAt!) - issuedAt).toBe(60 * 60 * 1000)

    const unshared = await revoke(f, channelId, f.owner, {
      participant: userRef(f.late),
      scope: 'earlier_history',
    })
    expect(await unshared.json()).toEqual({ revoked: true })
    expect(await texts(f, channelId, f.late)).toEqual(['after join'])

    // Sharing again after a revoke issues the next revision and takes effect.
    await share(f, channelId, f.owner, {
      expiresInMs: null,
      participant: userRef(f.late),
      scope: 'earlier_history',
    })
    expect(await texts(f, channelId, f.late)).toEqual(['earlier', 'after join'])
  })

  test('a repeated identical share is one grant row: a duplicate delivery never double-writes it', async () => {
    const f = await setupFixture()
    const { channelId, version } = await createGroup(f, [f.owner])
    await setRoster(f, channelId, version, [f.owner, f.late])
    const body = {
      expiresInMs: null,
      participant: userRef(f.late),
      scope: 'earlier_history',
    }
    expect((await share(f, channelId, f.owner, body)).status).toBe(200)
    expect((await share(f, channelId, f.owner, body)).status).toBe(200)

    const rows = await connection.db
      .select()
      .from(groupSharingGrants)
      .where(eq(groupSharingGrants.grantId, `sharing:earlier_history:user:${f.late.userId}`))
    expect(rows).toHaveLength(1)
  })

  test('a share cannot be pre-staged for a non-member, and does not survive removal and readmission', async () => {
    const f = await setupFixture()
    const { channelId, version } = await createGroup(f, [f.owner])
    await post(f, channelId, f.owner, 'first')
    expect(
      (
        await share(f, channelId, f.owner, {
          expiresInMs: null,
          participant: userRef(f.late),
          scope: 'earlier_history',
        })
      ).status
    ).toBe(404)

    let current = await setRoster(f, channelId, version, [f.owner, f.late])
    await share(f, channelId, f.owner, {
      expiresInMs: null,
      participant: userRef(f.late),
      scope: 'earlier_history',
    })
    expect(await texts(f, channelId, f.late)).toEqual(['first'])

    current = await setRoster(f, channelId, current, [f.owner])
    await post(f, channelId, f.owner, 'while out')
    // Ensure the readmission's grant is issued strictly after the old share.
    await new Promise((resolve) => setTimeout(resolve, 5))
    await setRoster(f, channelId, current, [f.owner, f.late])
    await post(f, channelId, f.owner, 'after readmission')
    // The old share belonged to the earlier admission: nothing before the new join point shows.
    expect(await texts(f, channelId, f.late)).toEqual(['after readmission'])
  })

  test('foreign-Agent candidates list only sources the caller administers, and never enlist', async () => {
    const f = await setupFixture()
    const { workspace: administered } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: randomUUID(),
      name: 'Administered source',
      owner: f.owner,
    })
    const visible = await createAgent(connection.db, administered.id, f.owner, {
      name: 'Helper',
      profileId: `prf_${'0'.repeat(25)}7`,
      profileVersion: `pfv_${'0'.repeat(25)}7`,
    })
    const stranger = await user('stranger')
    const { workspace: foreign } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: randomUUID(),
      name: 'Foreign source',
      owner: stranger,
    })
    const hidden = await createAgent(connection.db, foreign.id, stranger, {
      name: 'Helper',
      profileId: `prf_${'0'.repeat(25)}8`,
      profileVersion: `pfv_${'0'.repeat(25)}8`,
    })
    const url = (...sources: string[]) =>
      `/api/v1/workspaces/${f.workspace.id}/group-agent-candidates?${sources
        .map((id) => `sourceWorkspaceId=${id}`)
        .join('&')}`
    const response = await call(
      routes.candidates,
      'GET',
      url(administered.id, foreign.id),
      { workspaceId: f.workspace.id },
      { as: f.owner }
    )
    expect(response.status).toBe(200)
    const raw = await response.text()
    expect(raw).not.toContain(hidden.id)
    expect(raw).not.toContain(foreign.id)
    expect(JSON.parse(raw)).toEqual({
      candidates: [{ agentId: visible.id, name: 'Helper', workspaceId: administered.id }],
      grantsEnlistment: false,
      status: 'available',
    })

    // No source and an unknown parameter are refused; an outsider learns nothing.
    expect(
      (
        await call(
          routes.candidates,
          'GET',
          url(),
          { workspaceId: f.workspace.id },
          { as: f.owner }
        )
      ).status
    ).toBe(400)
    expect(
      (
        await call(
          routes.candidates,
          'GET',
          `${url(administered.id)}&name=Helper`,
          { workspaceId: f.workspace.id },
          { as: f.owner }
        )
      ).status
    ).toBe(400)
    expect(
      (
        await call(
          routes.candidates,
          'GET',
          url(administered.id),
          { workspaceId: f.workspace.id },
          { as: f.outsider }
        )
      ).status
    ).toBe(404)
  })
})
