// Self-service account deletion (adea-ai/adea#1561): what it takes back, and what it refuses.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { authorizeWorkspaceAction } from '@adea-ai/auth/authorization'
import {
  createRecordingAuthDelivery,
  handleAuthRequest,
  type AccountDeletionHook,
} from '@adea-ai/auth/server'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'

import {
  accountDeletionRefusal,
  AccountDeletionRefusedError,
  deleteAccountForAuthIdentity,
} from '../../src/account-deletion'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import {
  consumeDesktopAuthorizationCode,
  createDesktopSessionRecord,
  resolveDesktopSessionRecord,
  saveDesktopAuthorizationCode,
} from '../../src/desktop-auth'
import { listWorkspaceEventsAfter } from '../../src/event-log'
import { createUserWithAuthIdentity, findUserPrincipalsByAuthIdentity } from '../../src/identity'
import {
  createRuntimeNodeChallenge,
  readRuntimeNodeServiceTrust,
  registerRuntimeNode,
} from '../../src/runtime-nodes'
import {
  runtimeNodeChallenges,
  runtimeNodeKeys,
  runtimeNodes,
  users,
  workspaceInvitations,
  workspaceMemberships,
  workspaces,
} from '../../src/schema'
import {
  acceptWorkspaceInvitation,
  createWorkspaceInvitation,
} from '../../src/workspace-invitations'
import {
  addWorkspaceMembership,
  createWorkspaceWithOwner,
  ensureBootstrapWorkspaces,
  findWorkspaceMembership,
  lockWorkspaceMembership,
  removeWorkspaceMembership,
  updateWorkspace,
} from '../../src/workspaces'

const connectionUrl = process.env.DATABASE_URL
const authDatabaseUrl = process.env.AUTH_POSTGRES_TEST_URL

function fakeKey(seed: string): string {
  return Buffer.from(seed.padEnd(32, '.')).subarray(0, 32).toString('base64url')
}

async function pair(
  database: DatabaseConnection['db'],
  workspaceId: string,
  userId: string,
  name: string
) {
  const challenge = await createRuntimeNodeChallenge(database, {
    createdByUserId: userId,
    kind: 'local_device',
    nonce: crypto.randomUUID().replaceAll('-', ''),
    purpose: 'pair',
    runtimeNodeId: null,
    workspaceId,
  })
  const node = await registerRuntimeNode(database, {
    challengeId: challenge.challengeId,
    displayName: name,
    keys: [
      { algorithm: 'ed25519', publicKey: fakeKey(`${name}-sign`), role: 'signing' },
      {
        algorithm: 'x25519',
        publicKey: fakeKey(`${name}-enc`),
        role: 'command_encryption',
      },
    ],
    kind: 'local_device',
    ownerUserId: userId,
    platform: 'macOS 26.0 arm64',
    softwareVersion: '0.115.0',
    workspaceId,
  })
  // The route layer marks a key verified once the node proves it; this test is about state.
  await database
    .update(runtimeNodeKeys)
    .set({ verifiedAt: new Date() })
    .where(eq(runtimeNodeKeys.runtimeNodeId, node.id))
  const [signing] = await database
    .select({ id: runtimeNodeKeys.id })
    .from(runtimeNodeKeys)
    .where(and(eq(runtimeNodeKeys.runtimeNodeId, node.id), eq(runtimeNodeKeys.role, 'signing')))
  return { node, signingKeyId: signing!.id }
}

describe.skipIf(!connectionUrl)('account deletion', () => {
  let connection: DatabaseConnection

  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })

  afterAll(async () => {
    await connection.close()
  })

  async function person(label: string) {
    const identity = { provider: 'better-auth', subject: `${label}-${crypto.randomUUID()}` }
    const principal = await createUserWithAuthIdentity(connection.db, {
      identity,
      profile: { displayName: label },
    })
    const [home] = await ensureBootstrapWorkspaces(connection.db, principal)
    return { identity, principal, home: home! }
  }

  test('takes back every hosted grant, closes the sole-member personal workspace, and leaves shared work alone', async () => {
    const leaving = await person('leaving')
    const staying = await person('staying')
    const team = (
      await createWorkspaceWithOwner(connection.db, {
        owner: staying.principal,
        name: 'Team',
        idempotencyKey: crypto.randomUUID(),
      })
    ).workspace
    await addWorkspaceMembership(connection.db, team.id, leaving.principal, 'admin')
    const invitation = await createWorkspaceInvitation(connection.db, team.id, leaving.principal, {
      email: `guest-${crypto.randomUUID()}@example.test`,
      role: 'member',
    })

    const laptop = await pair(connection.db, leaving.home.id, leaving.principal.userId, 'laptop')
    const teamHost = await pair(connection.db, team.id, leaving.principal.userId, 'team-host')
    const stayingHost = await pair(connection.db, team.id, staying.principal.userId, 'staying-host')
    const openChallenge = await createRuntimeNodeChallenge(connection.db, {
      createdByUserId: leaving.principal.userId,
      kind: 'local_device',
      nonce: crypto.randomUUID().replaceAll('-', ''),
      purpose: 'pair',
      runtimeNodeId: null,
      workspaceId: leaving.home.id,
    })
    expect(await readRuntimeNodeServiceTrust(connection.db, laptop.signingKeyId)).not.toBeNull()

    const now = Date.now()
    const desktopSession = {
      credentialDigest: crypto.randomUUID(),
      email: 'leaving@example.test',
      expiresAt: now + 900_000,
      providerExpiresAt: now + 900_000,
      providerSessionId: 'provider-session',
      revokedAt: null,
      sessionId: crypto.randomUUID(),
      userId: leaving.principal.userId,
    }
    await createDesktopSessionRecord(connection.db, desktopSession)
    const code = {
      codeChallenge: 'challenge',
      codeDigest: crypto.randomUUID(),
      email: 'leaving@example.test',
      expiresAt: now + 60_000,
      nonce: 'nonce',
      providerExpiresAt: now + 3_600_000,
      providerSessionId: 'provider-session',
      redirectUri: 'adea://auth/callback' as const,
      userId: leaving.principal.userId,
    }
    await saveDesktopAuthorizationCode(connection.db, code)
    expect(
      await resolveDesktopSessionRecord(connection.db, {
        credentialDigest: desktopSession.credentialDigest,
        now,
        sessionId: desktopSession.sessionId,
      })
    ).not.toBeNull()

    expect(await accountDeletionRefusal(connection.db, leaving.principal.userId)).toBeNull()
    const result = await deleteAccountForAuthIdentity(connection.db, leaving.identity)
    expect(result).toEqual({
      userFound: true,
      alreadyDeleted: false,
      membershipsRemoved: 2,
      machinesRevoked: 2,
      desktopSessionsEnded: 1,
      invitationsRevoked: 1,
      personalWorkspaceClosed: true,
    })

    // The account no longer resolves, by its identity or by any desktop credential it held.
    expect(await findUserPrincipalsByAuthIdentity(connection.db, leaving.identity)).toEqual([])
    expect(
      await resolveDesktopSessionRecord(connection.db, {
        credentialDigest: desktopSession.credentialDigest,
        now,
        sessionId: desktopSession.sessionId,
      })
    ).toBeNull()
    expect(await consumeDesktopAuthorizationCode(connection.db, code.codeDigest)).toBeNull()
    const [tombstone] = await connection.db
      .select({ disabledAt: users.disabledAt, displayName: users.displayName })
      .from(users)
      .where(eq(users.id, leaving.principal.userId))
    expect(tombstone?.disabledAt).toBeInstanceOf(Date)
    expect(tombstone?.displayName).toBeNull()

    // No membership is left, so no workspace route authorizes it, and its machines lose service trust.
    expect(
      await connection.db
        .select({ id: workspaceMemberships.id })
        .from(workspaceMemberships)
        .where(eq(workspaceMemberships.userId, leaving.principal.userId))
    ).toEqual([])
    expect(await readRuntimeNodeServiceTrust(connection.db, laptop.signingKeyId)).toBeNull()
    expect(await readRuntimeNodeServiceTrust(connection.db, teamHost.signingKeyId)).toBeNull()
    const revoked = await connection.db
      .select({ pairingState: runtimeNodes.pairingState, reason: runtimeNodes.revocationReason })
      .from(runtimeNodes)
      .where(inArray(runtimeNodes.id, [laptop.node.id, teamHost.node.id]))
    expect(revoked).toHaveLength(2)
    for (const machine of revoked)
      expect(machine).toEqual({ pairingState: 'revoked', reason: 'account deleted' })
    expect(
      await connection.db
        .select({ id: runtimeNodeChallenges.id })
        .from(runtimeNodeChallenges)
        .where(eq(runtimeNodeChallenges.id, openChallenge.challengeId))
    ).toEqual([])
    const teamEvents = await listWorkspaceEventsAfter(connection.db, team.id, 0)
    expect(
      teamEvents.some(
        (event) =>
          event.eventType === 'runtime_node.revoked' &&
          (event.payload as { runtimeNodeId?: string }).runtimeNodeId === teamHost.node.id
      )
    ).toBe(true)

    const [sent] = await connection.db
      .select({ revokedAt: workspaceInvitations.revokedAt })
      .from(workspaceInvitations)
      .where(eq(workspaceInvitations.id, invitation.invitation.id))
    expect(sent?.revokedAt).toBeInstanceOf(Date)

    // The closed personal workspace stays in place with nobody able to reach it.
    const [closed] = await connection.db
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.id, leaving.home.id))
    expect(closed?.id).toBe(leaving.home.id)
    expect(
      await connection.db
        .select({ id: workspaceMemberships.id })
        .from(workspaceMemberships)
        .where(eq(workspaceMemberships.workspaceId, leaving.home.id))
    ).toEqual([])

    // Other people keep their workspace, their membership and their machine.
    expect(
      await connection.db
        .select({ userId: workspaceMemberships.userId })
        .from(workspaceMemberships)
        .where(eq(workspaceMemberships.workspaceId, team.id))
    ).toEqual([{ userId: staying.principal.userId }])
    expect(
      await readRuntimeNodeServiceTrust(connection.db, stayingHost.signingKeyId)
    ).not.toBeNull()
    expect(await findUserPrincipalsByAuthIdentity(connection.db, staying.identity)).toHaveLength(1)

    // Running it again changes nothing.
    expect(await deleteAccountForAuthIdentity(connection.db, leaving.identity)).toMatchObject({
      userFound: true,
      alreadyDeleted: true,
      membershipsRemoved: 0,
    })
  })

  /** A team of someone else's that `leaving` administers. */
  async function teamOf(label: string) {
    const leaving = await person(`${label}-leaving`)
    const staying = await person(`${label}-staying`)
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      owner: staying.principal,
      name: 'Team',
      idempotencyKey: crypto.randomUUID(),
    })
    await addWorkspaceMembership(connection.db, workspace.id, leaving.principal, 'admin')
    return { leaving, staying, workspace }
  }

  const invite = (
    database: DatabaseConnection['db'],
    workspaceId: string,
    principal: Awaited<ReturnType<typeof person>>['principal']
  ) =>
    createWorkspaceInvitation(database, workspaceId, principal, {
      email: `guest-${crypto.randomUUID()}@example.test`,
      role: 'member',
    })

  const pendingInvitations = (workspaceId: string) =>
    connection.db
      .select({ invitedByUserId: workspaceInvitations.invitedByUserId })
      .from(workspaceInvitations)
      .where(
        and(
          eq(workspaceInvitations.workspaceId, workspaceId),
          isNull(workspaceInvitations.revokedAt)
        )
      )

  /** Runs `first`, then `finish` once `second` has started and settles or waits, in one transaction. */
  async function overlapping<A, B>(
    first: (transaction: DatabaseConnection['db']) => Promise<A>,
    second: () => Promise<B>,
    finish: (transaction: DatabaseConnection['db']) => Promise<unknown> = async () => undefined
  ) {
    const ready = Promise.withResolvers<number>()
    const release = Promise.withResolvers<void>()
    const held = connection.db.transaction(async (transaction) => {
      const database = transaction as unknown as DatabaseConnection['db']
      const value = await first(database)
      const [row] = await transaction.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)
      ready.resolve(Number(row!.pid))
      await release.promise
      await finish(database)
      return value
    })
    held.catch(ready.reject)
    let settled = false
    try {
      const pid = await ready.promise
      const pending = Promise.allSettled([second()]).then(([result]) => {
        settled = true
        return result
      })
      const waited = await waitsFor(pid, () => settled)
      release.resolve()
      await held
      return { result: await pending, waited }
    } finally {
      release.resolve()
      await held.catch(() => undefined)
    }
  }

  /** Whether a backend waits for `pid`, by PostgreSQL's own wait graph; false once `done`. */
  async function waitsFor(pid: number, done: () => boolean) {
    for (let attempt = 0; attempt < 400 && !done(); attempt += 1) {
      const [row] = await connection.db.execute<{ waiting: boolean }>(sql`
        select exists (
          select 1 from pg_stat_activity
          where datname = current_database() and ${pid} = any(pg_blocking_pids(pid))
        ) as waiting
      `)
      if (row?.waiting) return true
      await Bun.sleep(10)
    }
    return false
  }

  test('leaving a workspace revokes the invitations and machines the person had there, and no others', async () => {
    const { leaving, staying, workspace } = await teamOf('removal')
    const other = await teamOf('removal-other')
    await addWorkspaceMembership(connection.db, other.workspace.id, leaving.principal, 'admin')
    const sent = await invite(connection.db, workspace.id, leaving.principal)
    await invite(connection.db, workspace.id, staying.principal)
    await invite(connection.db, other.workspace.id, leaving.principal)
    const here = await pair(connection.db, workspace.id, leaving.principal.userId, 'removal-here')
    const kept = [
      await pair(connection.db, workspace.id, staying.principal.userId, 'removal-staying'),
      await pair(connection.db, other.workspace.id, leaving.principal.userId, 'removal-elsewhere'),
    ]
    const open = await createRuntimeNodeChallenge(connection.db, {
      createdByUserId: leaving.principal.userId,
      kind: 'local_device',
      nonce: crypto.randomUUID().replaceAll('-', ''),
      purpose: 'pair',
      runtimeNodeId: null,
      workspaceId: workspace.id,
    })

    expect(await removeWorkspaceMembership(connection.db, workspace.id, leaving.principal)).toBe(
      true
    )

    expect(await pendingInvitations(workspace.id)).toEqual([
      { invitedByUserId: staying.principal.userId },
    ])
    expect(await pendingInvitations(other.workspace.id)).toHaveLength(1)
    expect(await readRuntimeNodeServiceTrust(connection.db, here.signingKeyId)).toBeNull()
    for (const machine of kept)
      expect(await readRuntimeNodeServiceTrust(connection.db, machine.signingKeyId)).not.toBeNull()
    expect(
      await connection.db
        .select({ id: runtimeNodeChallenges.id })
        .from(runtimeNodeChallenges)
        .where(eq(runtimeNodeChallenges.id, open.challengeId))
    ).toEqual([])
    const events = await listWorkspaceEventsAfter(connection.db, workspace.id, 0)
    expect(events.find((event) => event.eventType === 'runtime_node.revoked')?.payload).toEqual({
      actorUserId: leaving.principal.userId,
      reason: 'membership removed',
      runtimeNodeId: here.node.id,
    })
    expect(
      events.find((event) => event.eventType === 'workspace.invitation_revoked')?.payload
    ).toEqual({ actorUserId: leaving.principal.userId, invitationId: sent.invitation.id })
  })

  test('an invitation or a pairing in flight is revoked by the removal that waits for it', async () => {
    const { leaving, workspace } = await teamOf('removal-waits')
    const invited = await overlapping(
      (transaction) => invite(transaction, workspace.id, leaving.principal),
      () => removeWorkspaceMembership(connection.db, workspace.id, leaving.principal)
    )
    expect(invited).toEqual({ result: { status: 'fulfilled', value: true }, waited: true })
    expect(await pendingInvitations(workspace.id)).toEqual([])

    await addWorkspaceMembership(connection.db, workspace.id, leaving.principal, 'admin')
    const challenge = await createRuntimeNodeChallenge(connection.db, {
      createdByUserId: leaving.principal.userId,
      kind: 'local_device',
      nonce: crypto.randomUUID().replaceAll('-', ''),
      purpose: 'pair',
      runtimeNodeId: null,
      workspaceId: workspace.id,
    })
    const paired = await overlapping(
      (transaction) =>
        registerRuntimeNode(transaction, {
          challengeId: challenge.challengeId,
          displayName: 'In flight',
          keys: [
            { algorithm: 'ed25519', publicKey: fakeKey('in-flight-sign'), role: 'signing' },
            {
              algorithm: 'x25519',
              publicKey: fakeKey('in-flight-enc'),
              role: 'command_encryption',
            },
          ],
          kind: 'local_device',
          ownerUserId: leaving.principal.userId,
          platform: 'macOS 26.0 arm64',
          softwareVersion: '0.115.0',
          workspaceId: workspace.id,
        }),
      () => removeWorkspaceMembership(connection.db, workspace.id, leaving.principal)
    )
    expect(paired).toEqual({ result: { status: 'fulfilled', value: true }, waited: true })
    expect(
      await connection.db
        .select({ pairingState: runtimeNodes.pairingState })
        .from(runtimeNodes)
        .where(eq(runtimeNodes.workspaceId, workspace.id))
    ).toEqual([{ pairingState: 'revoked' }])
  })

  test('an invitation that starts while its sender leaves is refused', async () => {
    const { leaving, workspace } = await teamOf('removal-first')
    const { result, waited } = await overlapping(
      (transaction) => removeWorkspaceMembership(transaction, workspace.id, leaving.principal),
      () => invite(connection.db, workspace.id, leaving.principal)
    )
    expect(waited).toBe(true)
    expect(result).toMatchObject({ status: 'rejected' })
    expect(await pendingInvitations(workspace.id)).toEqual([])
  })

  test('an invitation that starts while its sender deletes the account is refused', async () => {
    const { leaving, workspace } = await teamOf('deletion-first')
    const { result, waited } = await overlapping(
      (transaction) => deleteAccountForAuthIdentity(transaction, leaving.identity),
      () => invite(connection.db, workspace.id, leaving.principal)
    )
    expect(waited).toBe(true)
    expect(result).toMatchObject({ status: 'rejected' })
    expect(await pendingInvitations(workspace.id)).toEqual([])
  })

  test('an invitation accepted while its reader deletes the account is refused', async () => {
    const { leaving, staying, workspace } = await teamOf('accept-late')
    await removeWorkspaceMembership(connection.db, workspace.id, leaving.principal)
    const email = `leaving-${crypto.randomUUID()}@example.test`
    const { token } = await createWorkspaceInvitation(
      connection.db,
      workspace.id,
      staying.principal,
      { email, role: 'member' }
    )
    const { result, waited } = await overlapping(
      (transaction) => deleteAccountForAuthIdentity(transaction, leaving.identity),
      () => acceptWorkspaceInvitation(connection.db, leaving.principal, { email, token })
    )
    expect(waited).toBe(true)
    expect(result).toMatchObject({ status: 'rejected' })
    expect(
      await connection.db
        .select({ id: workspaceMemberships.id })
        .from(workspaceMemberships)
        .where(
          and(
            eq(workspaceMemberships.workspaceId, workspace.id),
            eq(workspaceMemberships.userId, leaving.principal.userId)
          )
        )
    ).toEqual([])
  })

  test('a removal finishes while a rename by the same person waits for it', async () => {
    const { leaving, workspace } = await teamOf('removal-rename')
    await pair(connection.db, workspace.id, leaving.principal.userId, 'removal-rename')
    // The rename holds the workspace row and waits for the membership; the removal then appends
    // its events to that workspace.
    const { result, waited } = await overlapping(
      (transaction) =>
        transaction.transaction((inner) =>
          lockWorkspaceMembership(inner, workspace.id, leaving.principal.userId, 'revoke')
        ),
      () =>
        updateWorkspace(connection.db, workspace.id, leaving.principal, {
          expectedVersion: workspace.version,
          update: { name: 'Renamed' },
        }),
      (transaction) => removeWorkspaceMembership(transaction, workspace.id, leaving.principal)
    )
    expect(waited).toBe(true)
    expect(result).toMatchObject({ reason: { message: 'Workspace unavailable' } })
    expect(await findWorkspaceMembership(connection.db, workspace.id, leaving.principal)).toBeNull()
  })

  test('refuses, and changes nothing, while the account owns another workspace', async () => {
    const owner = await person('owner')
    await createWorkspaceWithOwner(connection.db, {
      owner: owner.principal,
      name: 'Shared work',
      idempotencyKey: crypto.randomUUID(),
    })
    const refusal = await accountDeletionRefusal(connection.db, owner.principal.userId)
    expect(refusal).toBeInstanceOf(AccountDeletionRefusedError)
    expect(refusal?.reason).toBe('owns_workspaces')

    const attempt = deleteAccountForAuthIdentity(connection.db, owner.identity)
    await expect(attempt).rejects.toBeInstanceOf(AccountDeletionRefusedError)
    await expect(attempt).rejects.toMatchObject({ reason: 'owns_workspaces', workspaceCount: 1 })
    expect(await findUserPrincipalsByAuthIdentity(connection.db, owner.identity)).toHaveLength(1)
    expect(
      await connection.db
        .select({ id: workspaceMemberships.id })
        .from(workspaceMemberships)
        .where(eq(workspaceMemberships.userId, owner.principal.userId))
    ).toHaveLength(2)
  })

  test('refuses while someone else is a member of the personal workspace', async () => {
    const owner = await person('home-owner')
    const guest = await person('home-guest')
    await addWorkspaceMembership(connection.db, owner.home.id, guest.principal, 'member')
    expect((await accountDeletionRefusal(connection.db, owner.principal.userId))?.reason).toBe(
      'personal_workspace_shared'
    )
    await expect(deleteAccountForAuthIdentity(connection.db, owner.identity)).rejects.toMatchObject(
      {
        reason: 'personal_workspace_shared',
      }
    )
    expect(await findUserPrincipalsByAuthIdentity(connection.db, owner.identity)).toHaveLength(1)
  })

  test('reports an identity that never had an Adea user', async () => {
    expect(
      await deleteAccountForAuthIdentity(connection.db, {
        provider: 'better-auth',
        subject: `nobody-${crypto.randomUUID()}`,
      })
    ).toMatchObject({ userFound: false, alreadyDeleted: false })
  })
})

function cookieOf(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0]!)
    .filter((value) => value.includes('session_token'))
    .join('; ')
}

// The whole path the web route runs: Better Auth checks the password, the application side is
// taken back through the same hook the web server injects, and then Better Auth deletes its user.
describe.skipIf(!connectionUrl || !authDatabaseUrl)(
  'account deletion through the auth route',
  () => {
    const origin = 'https://app.example.test'
    const password = 'account deletion password long enough'
    let connection: DatabaseConnection
    let authSchema = ''
    let environment: Record<string, string> = {}

    const hook: AccountDeletionHook = async ({ subject }) => {
      try {
        await deleteAccountForAuthIdentity(connection.db, { provider: 'better-auth', subject })
        return null
      } catch (error) {
        if (!(error instanceof AccountDeletionRefusedError)) throw error
        return { code: error.reason.toUpperCase(), message: error.message }
      }
    }

    function send(method: 'GET' | 'POST', path: string, body?: unknown, cookie?: string) {
      const headers = new Headers({ origin })
      if (body !== undefined) headers.set('content-type', 'application/json')
      if (cookie) headers.set('cookie', cookie)
      const request = new Request(`${origin}/api/auth/${path}`, {
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        headers,
        method,
      })
      return handleAuthRequest(method, request, path, environment, {
        accountDeletion: hook,
        delivery: createRecordingAuthDelivery().delivery,
      })
    }

    async function sessionSubject(cookie: string): Promise<string | null> {
      const body = (await (await send('GET', 'get-session', undefined, cookie)).json()) as {
        user?: { id: string }
      } | null
      return body?.user?.id ?? null
    }

    beforeAll(async () => {
      connection = createDatabase(connectionUrl!)
      const target = new URL(authDatabaseUrl!)
      if (!['localhost', '127.0.0.1', '::1'].includes(target.hostname))
        throw new Error('AUTH_POSTGRES_TEST_URL must use a loopback host and a disposable database')
      authSchema = `auth_account_${crypto.randomUUID().replaceAll('-', '')}`
      const auth = createDatabase(authDatabaseUrl!)
      try {
        await auth.client.unsafe(`create schema "${authSchema}"`)
      } finally {
        await auth.close()
      }
      target.searchParams.set('options', `-c search_path=${authSchema}`)
      environment = {
        AUTH_BASE_URL: origin,
        AUTH_DATABASE_URL: target.toString(),
        AUTH_EMAIL_VERIFICATION_REQUIRED: 'false',
        AUTH_SECRET: 'account-deletion-route-integration-secret-long-enough',
        AUTH_TRUSTED_ORIGINS: origin,
      }
      // The operator's own schema initializer creates the Better Auth tables.
      const init = spawnSync('bun', ['run', 'schema-init', '--apply'], {
        cwd: fileURLToPath(new URL('../../../auth', import.meta.url)),
        env: { ...process.env, ...environment, AUTH_MIGRATION_DATABASE_URL: target.toString() },
        encoding: 'utf8',
      })
      if (init.status !== 0) throw new Error(`auth schema init failed: ${init.stderr}`)
    }, 60_000)

    afterAll(async () => {
      const auth = createDatabase(authDatabaseUrl!)
      try {
        await auth.client.unsafe('set client_min_messages to warning')
        await auth.client.unsafe(`drop schema if exists "${authSchema}" cascade`)
      } finally {
        await auth.close()
      }
      await connection.close()
    }, 30_000)

    test('a deleted account cannot sign in, use an old session or desktop token, or reach its sync keys', async () => {
      const email = `route-${crypto.randomUUID()}@example.test`
      const signUp = await send('POST', 'sign-up/email', { email, name: 'Route', password })
      expect(signUp.status).toBe(200)
      const subject = ((await signUp.json()) as { user: { id: string } }).user.id
      const cookie = cookieOf(signUp)
      const identity = { provider: 'better-auth', subject }
      const principal = await createUserWithAuthIdentity(connection.db, { identity })
      const [home] = await ensureBootstrapWorkspaces(connection.db, principal)
      const laptop = await pair(connection.db, home!.id, principal.userId, 'route-laptop')
      const desktop = {
        credentialDigest: crypto.randomUUID(),
        email,
        expiresAt: Date.now() + 900_000,
        providerExpiresAt: Date.now() + 900_000,
        providerSessionId: 'provider-session',
        revokedAt: null,
        sessionId: crypto.randomUUID(),
        userId: principal.userId,
      }
      await createDesktopSessionRecord(connection.db, desktop)
      // The relay keyring and sealed content-key routes ask exactly this before they answer.
      const keyringRead = () =>
        authorizeWorkspaceAction(
          { permission: 'workspace.read', principal, workspaceId: home!.id },
          {
            findMembership: ({ principal: member, workspaceId }) =>
              findWorkspaceMembership(connection.db, workspaceId, member),
          }
        )
      expect((await keyringRead()).allowed).toBe(true)

      const deleted = await send('POST', 'delete-user', { password }, cookie)
      expect(deleted.status).toBe(200)

      const signIn = await send('POST', 'sign-in/email', { email, password })
      expect(signIn.status).toBe(401)
      expect(cookieOf(signIn)).toBe('')
      expect(await sessionSubject(cookie)).toBeNull()
      expect(
        await resolveDesktopSessionRecord(connection.db, {
          credentialDigest: desktop.credentialDigest,
          now: Date.now(),
          sessionId: desktop.sessionId,
        })
      ).toBeNull()
      expect(await findUserPrincipalsByAuthIdentity(connection.db, identity)).toEqual([])
      expect((await keyringRead()).allowed).toBe(false)
      expect(await readRuntimeNodeServiceTrust(connection.db, laptop.signingKeyId)).toBeNull()
    })

    test('a refused deletion leaves the Better Auth account and the application account in place', async () => {
      const email = `route-owner-${crypto.randomUUID()}@example.test`
      const signUp = await send('POST', 'sign-up/email', { email, name: 'Owner', password })
      const subject = ((await signUp.json()) as { user: { id: string } }).user.id
      const cookie = cookieOf(signUp)
      const identity = { provider: 'better-auth', subject }
      const principal = await createUserWithAuthIdentity(connection.db, { identity })
      await ensureBootstrapWorkspaces(connection.db, principal)
      await createWorkspaceWithOwner(connection.db, {
        owner: principal,
        name: 'Team',
        idempotencyKey: crypto.randomUUID(),
      })

      const refused = await send('POST', 'delete-user', { password }, cookie)
      expect(refused.status).toBe(409)
      expect(((await refused.json()) as { code: string }).code).toBe('OWNS_WORKSPACES')
      expect(await sessionSubject(cookie)).toBe(subject)
      expect(await findUserPrincipalsByAuthIdentity(connection.db, identity)).toHaveLength(1)
    })
  }
)
