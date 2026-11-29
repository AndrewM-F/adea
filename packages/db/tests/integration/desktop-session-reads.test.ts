import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import type { UserPrincipalRef } from '@adea-ai/types'
import { eq } from 'drizzle-orm'

import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { findWorkspaceMembershipAndScope } from '../../src/control-plane-identifiers'
import {
  createDesktopSessionRecord,
  resolveDesktopSessionRecord,
  revokeDesktopSessionRecord,
  type DesktopSessionLookup,
} from '../../src/desktop-auth'
import {
  resolveDesktopSessionWithMembershipAndScope,
  resolveDesktopSessionWithRoster,
} from '../../src/desktop-session-reads'
import { createUserWithAuthIdentity } from '../../src/identity'
import { users, workspaces } from '../../src/schema'
import { readWorkspaceRosterForMember } from '../../src/workspace-invitations'
import { addWorkspaceMembership, createWorkspaceWithOwner } from '../../src/workspaces'

const connectionUrl = process.env.DATABASE_URL

/**
 * adea#292: the hot desktop routes resolve the session in the same statement as their own read. The
 * combined reads must refuse exactly the sessions `resolveDesktopSessionRecord` refuses, and for a
 * live session answer exactly what the route's separate read answers for the session's user.
 */
describe.skipIf(!connectionUrl)('desktop session reads with route data', () => {
  let connection: DatabaseConnection

  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })

  afterAll(async () => {
    await connection.close()
  })

  const user = (label: string) =>
    createUserWithAuthIdentity(connection.db, {
      identity: { provider: 'better-auth', subject: `${label}-${crypto.randomUUID()}` },
      profile: { displayName: label },
    })

  const sessionFor = async (principal: UserPrincipalRef) => {
    const now = Date.now()
    const session = {
      credentialDigest: crypto.randomUUID(),
      email: 'person@example.test',
      expiresAt: now + 900_000,
      providerExpiresAt: now + 900_000,
      providerSessionId: 'provider-session',
      revokedAt: null,
      sessionId: crypto.randomUUID(),
      userId: principal.userId,
    }
    await createDesktopSessionRecord(connection.db, session)
    return session
  }

  /** Both combined reads against the session lookup and the route's own read. */
  const expectSameAsSeparate = async (lookup: DesktopSessionLookup, workspaceId: string) => {
    const expectedSession = await resolveDesktopSessionRecord(connection.db, lookup)
    const scoped = await resolveDesktopSessionWithMembershipAndScope(
      connection.db,
      lookup,
      workspaceId
    )
    const roster = await resolveDesktopSessionWithRoster(connection.db, lookup, workspaceId)
    expect(scoped.session).toEqual(expectedSession)
    expect(roster.session).toEqual(expectedSession)
    if (!expectedSession) {
      expect(scoped.data).toEqual({ membership: null, scope: null })
      expect(roster.data).toEqual({ membership: null, members: [] })
      return { roster, scoped, session: null }
    }
    const principal = { kind: 'user' as const, userId: expectedSession.userId }
    expect(scoped.data).toEqual(
      await findWorkspaceMembershipAndScope(connection.db, workspaceId, principal)
    )
    expect(roster.data).toEqual(
      await readWorkspaceRosterForMember(connection.db, workspaceId, principal)
    )
    return { roster, scoped, session: expectedSession }
  }

  test('refuses every session the session lookup refuses', async () => {
    const owner = await user('reads-owner')
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: `reads-${crypto.randomUUID()}`,
      name: 'Reads HQ',
      owner,
    })
    const session = await sessionFor(owner)
    const now = Date.now()
    const lookup = (input: Partial<DesktopSessionLookup> = {}): DesktopSessionLookup => ({
      credentialDigest: session.credentialDigest,
      now,
      sessionId: session.sessionId,
      ...input,
    })

    const live = await expectSameAsSeparate(lookup(), workspace.id)
    expect(live.session?.userId).toBe(owner.userId)
    expect(live.scoped.data.membership?.role).toBe('owner')

    // Wrong digest, wrong id, expired: no session and no data.
    for (const refused of [
      lookup({ credentialDigest: crypto.randomUUID() }),
      lookup({ sessionId: crypto.randomUUID() }),
      lookup({ now: session.expiresAt }),
    ]) {
      expect((await expectSameAsSeparate(refused, workspace.id)).session).toBeNull()
    }

    // Temporary, then disabled, then re-enabled.
    await connection.db.update(users).set({ isTemporary: true }).where(eq(users.id, owner.userId))
    expect((await expectSameAsSeparate(lookup(), workspace.id)).session).toBeNull()
    await connection.db
      .update(users)
      .set({ isTemporary: false, disabledAt: new Date() })
      .where(eq(users.id, owner.userId))
    expect((await expectSameAsSeparate(lookup(), workspace.id)).session).toBeNull()
    await connection.db.update(users).set({ disabledAt: null }).where(eq(users.id, owner.userId))
    expect((await expectSameAsSeparate(lookup(), workspace.id)).session).not.toBeNull()

    // Revoked.
    await revokeDesktopSessionRecord(connection.db, session)
    expect((await expectSameAsSeparate(lookup(), workspace.id)).session).toBeNull()
  })

  test('answers the route read for the session user only', async () => {
    const owner = await user('reads-owner')
    const member = await user('reads-member')
    const stranger = await user('reads-stranger')
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: `reads-${crypto.randomUUID()}`,
      name: 'Reads HQ',
      owner,
    })
    await addWorkspaceMembership(connection.db, workspace.id, member, 'member')
    const lookups = await Promise.all(
      [owner, member, stranger].map(async (principal) => {
        const session = await sessionFor(principal)
        return {
          credentialDigest: session.credentialDigest,
          now: Date.now(),
          sessionId: session.sessionId,
        }
      })
    )
    const [ownerLookup, memberLookup, strangerLookup] = lookups as [
      DesktopSessionLookup,
      DesktopSessionLookup,
      DesktopSessionLookup,
    ]

    for (const lookup of [ownerLookup, memberLookup]) {
      const read = await expectSameAsSeparate(lookup, workspace.id)
      expect(read.roster.data.members.map((row) => row.userId)).toEqual([
        owner.userId,
        member.userId,
      ])
      expect(read.scoped.data.scope).not.toBeNull()
    }
    const memberRead = await expectSameAsSeparate(memberLookup, workspace.id)
    expect(memberRead.scoped.data.membership).toMatchObject({
      role: 'member',
      userId: member.userId,
    })

    // A live session with no membership still resolves, with no membership and no roster.
    const strangerRead = await expectSameAsSeparate(strangerLookup, workspace.id)
    expect(strangerRead.session?.userId).toBe(stranger.userId)
    expect(strangerRead.scoped.data).toEqual({ membership: null, scope: null })
    expect(strangerRead.roster.data).toEqual({ membership: null, members: [] })

    // An unknown workspace: the session resolves, nothing else.
    const unknown = await expectSameAsSeparate(ownerLookup, crypto.randomUUID())
    expect(unknown.session?.userId).toBe(owner.userId)
    expect(unknown.scoped.data.membership).toBeNull()

    // Deletion requested: the membership is pending and there is no scope.
    await connection.db
      .update(workspaces)
      .set({ deletionRequestedAt: new Date() })
      .where(eq(workspaces.id, workspace.id))
    const pending = await expectSameAsSeparate(memberLookup, workspace.id)
    expect(pending.scoped.data.membership?.deletionPending).toBe(true)
    expect(pending.scoped.data.scope).toBeNull()
    expect(pending.roster.data.members).toHaveLength(2)

    // Archived: the session resolves, with no membership and no roster.
    await connection.db
      .update(workspaces)
      .set({ deletedAt: new Date() })
      .where(eq(workspaces.id, workspace.id))
    for (const lookup of lookups) {
      const archived = await expectSameAsSeparate(lookup, workspace.id)
      expect(archived.session).not.toBeNull()
      expect(archived.scoped.data).toEqual({ membership: null, scope: null })
      expect(archived.roster.data).toEqual({ membership: null, members: [] })
    }
  })
})
