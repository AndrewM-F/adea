import { expect, test } from 'bun:test'
import type { AgentHqDatabase } from '../../src/connection'
import {
  consumeDesktopAuthorizationCode,
  createDesktopSessionRecord,
  inspectDesktopSessionRecord,
  resolveDesktopSessionRecord,
  revokeDesktopSessionRecord,
  revokeDesktopSessionsForAuthIdentity,
  rotateDesktopSessionRecord,
  saveDesktopAuthorizationCode,
} from '../../src/desktop-auth'
import {
  resolveDesktopSessionWithMembershipAndScope,
  resolveDesktopSessionWithRoster,
} from '../../src/desktop-session-reads'
import { desktopAuthorizationCodes } from '../../src/schema'

const time = 1_700_000_000_000
const code = {
  codeChallenge: 'challenge',
  codeDigest: 'fixture-code',
  email: 'person@example.test',
  expiresAt: time + 1000,
  nonce: 'fixture-nonce',
  providerExpiresAt: time + 2000,
  providerSessionId: 'fixture-provider-session',
  redirectUri: 'adea://auth/callback' as const,
  userId: 'fixture-user',
}
const session = {
  credentialDigest: 'fixture-digest',
  email: code.email,
  expiresAt: code.expiresAt,
  providerExpiresAt: code.providerExpiresAt,
  providerSessionId: code.providerSessionId,
  revokedAt: null,
  sessionId: 'fixture-session',
  userId: code.userId,
}
const codeRow = {
  ...code,
  expiresAt: new Date(code.expiresAt),
  providerExpiresAt: new Date(code.providerExpiresAt),
}
const sessionRow = {
  ...session,
  expiresAt: codeRow.expiresAt,
  providerExpiresAt: codeRow.providerExpiresAt,
}

function recordDatabase(...responses: unknown[][]) {
  const inserted: unknown[] = []
  const updated: unknown[] = []
  const limit = async () => responses.shift() ?? []
  const where = () => ({ returning: limit, limit, orderBy: limit })
  const join = { leftJoin: () => join, where }
  const deleted: unknown[] = []
  const db = {
    insert: () => ({ values: async (values: unknown) => inserted.push(values) }),
    update: () => ({
      set: (values: unknown) => {
        updated.push(values)
        return { where }
      },
    }),
    delete: (table: unknown) => {
      deleted.push(table)
      return { where }
    },
    select: () => ({ from: () => ({ innerJoin: () => join, where }) }),
    transaction: async (run: (transaction: unknown) => unknown) => run(db),
  }
  return { db: db as unknown as AgentHqDatabase, deleted, inserted, updated }
}

test('stores the authorization code dates and returns its immutable record only when consumed', async () => {
  const { db, inserted } = recordDatabase([codeRow], [])
  await saveDesktopAuthorizationCode(db, code)
  expect(inserted).toEqual([codeRow])
  const consumed = await consumeDesktopAuthorizationCode(db, code.codeDigest)
  expect(consumed).toEqual(code)
  expect(Object.isFrozen(consumed)).toBeTrue()
  expect(await consumeDesktopAuthorizationCode(db, code.codeDigest)).toBeNull()
})

test('stores session timestamps and turns joined rows into immutable desktop sessions', async () => {
  const { db, inserted } = recordDatabase([{ session: sessionRow }], [])
  await createDesktopSessionRecord(db, session)
  expect(inserted).toEqual([sessionRow])
  const input = {
    credentialDigest: session.credentialDigest,
    now: time,
    sessionId: session.sessionId,
  }
  const resolved = await resolveDesktopSessionRecord(db, input)
  expect(resolved).toEqual(session)
  expect(Object.isFrozen(resolved)).toBeTrue()
  expect(await resolveDesktopSessionRecord(db, input)).toBeNull()
})

test('maps returned session updates and reports whether revoke changed a row', async () => {
  const nextDigest = 'fixture-next-digest'
  const { db, updated } = recordDatabase(
    [{ ...sessionRow, credentialDigest: nextDigest }],
    [],
    [{ sessionId: session.sessionId }],
    []
  )
  const original = { credentialDigest: session.credentialDigest, sessionId: session.sessionId }
  const input = {
    ...original,
    expiresAt: session.expiresAt,
    nextCredentialDigest: nextDigest,
    now: time,
  }
  expect(await rotateDesktopSessionRecord(db, input)).toEqual({
    ...session,
    credentialDigest: nextDigest,
  })
  expect(updated[0]).toEqual({
    credentialDigest: nextDigest,
    expiresAt: sessionRow.expiresAt,
    updatedAt: new Date(time),
  })
  expect(await rotateDesktopSessionRecord(db, input)).toBeNull()
  const next = { credentialDigest: nextDigest, sessionId: session.sessionId }
  expect(await revokeDesktopSessionRecord(db, next)).toBeTrue()
  expect(updated[2]).toEqual({ revokedAt: expect.any(Date), updatedAt: expect.any(Date) })
  expect(await revokeDesktopSessionRecord(db, next)).toBeFalse()
})

test('refuses a stored code whose callback is not one of ours', async () => {
  const { db } = recordDatabase([{ ...codeRow, redirectUri: 'https://elsewhere.example.test' }])
  await expect(consumeDesktopAuthorizationCode(db, code.codeDigest)).rejects.toThrow(
    'Stored desktop authorization redirect is invalid'
  )
})

test('an inspected session tells only when it ends and whether it was revoked', async () => {
  const { db } = recordDatabase(
    [{ expiresAt: sessionRow.expiresAt, revokedAt: null }],
    [{ expiresAt: sessionRow.expiresAt, revokedAt: new Date(time) }],
    []
  )
  const inspect = () => inspectDesktopSessionRecord(db, session.sessionId)
  expect(await inspect()).toEqual({ expiresAt: session.expiresAt, revokedAt: null })
  expect(await inspect()).toEqual({ expiresAt: session.expiresAt, revokedAt: time })
  expect(await inspect()).toBeNull()
})

test('a password reset drops unused codes, ends the live sessions and names them', async () => {
  const { db, deleted, updated } = recordDatabase([{ sessionId: 'one' }, { sessionId: 'two' }])
  const now = new Date(time)
  expect(
    await revokeDesktopSessionsForAuthIdentity(db, { provider: 'fixture', subject: 'person' }, now)
  ).toEqual(['one', 'two'])
  expect(deleted).toEqual([desktopAuthorizationCodes])
  expect(updated).toEqual([{ revokedAt: now, updatedAt: now }])
})

const lookup = {
  credentialDigest: session.credentialDigest,
  now: time,
  sessionId: session.sessionId,
}
const workspace = 'fixture-workspace'
const membership = { role: 'member', userId: session.userId, workspaceId: workspace }
const memberRow = {
  session: sessionRow,
  deletionRequestedAt: null,
  displayName: 'Example Person',
  liveWorkspaceId: workspace,
  memberUserId: session.userId,
  role: membership.role,
  userId: session.userId,
}

test('maps a joined session membership and returns an empty scope when there is no row', async () => {
  const scopeId = `wsp_${'0'.repeat(26)}`
  const { db } = recordDatabase(
    [{ ...memberRow, workspaceId: workspace, controlPlaneWorkspaceId: scopeId }],
    [{ ...memberRow, liveWorkspaceId: null, workspaceId: null }],
    []
  )
  expect(await resolveDesktopSessionWithMembershipAndScope(db, lookup, workspace)).toEqual({
    session,
    data: { membership, scope: { workspaceId: scopeId } },
  })
  expect(await resolveDesktopSessionWithMembershipAndScope(db, lookup, workspace)).toEqual({
    session,
    data: { membership: null, scope: null },
  })
  expect(await resolveDesktopSessionWithMembershipAndScope(db, lookup, workspace)).toEqual({
    session: null,
    data: { membership: null, scope: null },
  })
})

test('maps a joined roster while retaining a session without members', async () => {
  const placeholder = {
    ...memberRow,
    liveWorkspaceId: null,
    memberUserId: null,
    role: null,
    userId: null,
  }
  const { db } = recordDatabase([memberRow, placeholder], [placeholder], [])
  const empty = { membership: null, members: [] }
  expect(await resolveDesktopSessionWithRoster(db, lookup, workspace)).toEqual({
    session,
    data: {
      membership,
      members: [
        { displayName: memberRow.displayName, role: membership.role, userId: session.userId },
      ],
    },
  })
  expect(await resolveDesktopSessionWithRoster(db, lookup, workspace)).toEqual({
    session,
    data: empty,
  })
  expect(await resolveDesktopSessionWithRoster(db, lookup, workspace)).toEqual({
    session: null,
    data: empty,
  })
})
