import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { eq } from 'drizzle-orm'

import { createDatabase, type DatabaseConnection } from '../../src/connection'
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
import { createUserWithAuthIdentity } from '../../src/identity'
import { users } from '../../src/schema'

const connectionUrl = process.env.DATABASE_URL

describe.skipIf(!connectionUrl)('desktop auth persistence', () => {
  let connection: DatabaseConnection

  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })

  afterAll(async () => {
    await connection.close()
  })

  test('consumes one-time codes atomically and rotates application sessions', async () => {
    const principal = await createUserWithAuthIdentity(connection.db, {
      identity: { provider: 'better-auth', subject: `desktop-${crypto.randomUUID()}` },
    })
    const now = Date.now()
    const code = {
      codeChallenge: 'challenge',
      codeDigest: crypto.randomUUID(),
      // Proves the provider email survives the round trip, which is what makes
      // the account allowlist checkable when a desktop session is RESOLVED
      // rather than only when it is issued.
      email: 'person.one@example.test',
      expiresAt: now + 60_000,
      nonce: 'nonce',
      providerExpiresAt: now + 3_600_000,
      providerSessionId: 'provider-session',
      redirectUri: 'adea://auth/callback' as const,
      userId: principal.userId,
    }
    await saveDesktopAuthorizationCode(connection.db, code)
    expect(await consumeDesktopAuthorizationCode(connection.db, code.codeDigest)).toEqual(code)
    expect(await consumeDesktopAuthorizationCode(connection.db, code.codeDigest)).toBeNull()

    const session = {
      credentialDigest: crypto.randomUUID(),
      email: 'person.one@example.test',
      expiresAt: now + 900_000,
      providerExpiresAt: now - 1_000,
      providerSessionId: 'provider-session',
      revokedAt: null,
      sessionId: crypto.randomUUID(),
      userId: principal.userId,
    }
    await createDesktopSessionRecord(connection.db, session)
    const nextDigest = crypto.randomUUID()
    expect(
      await rotateDesktopSessionRecord(connection.db, {
        credentialDigest: session.credentialDigest,
        expiresAt: now + 1_000_000,
        nextCredentialDigest: nextDigest,
        now,
        sessionId: session.sessionId,
      })
    ).toMatchObject({ credentialDigest: nextDigest, sessionId: session.sessionId })
    expect(
      await rotateDesktopSessionRecord(connection.db, {
        credentialDigest: session.credentialDigest,
        expiresAt: now + 1_000_000,
        nextCredentialDigest: crypto.randomUUID(),
        now,
        sessionId: session.sessionId,
      })
    ).toBeNull()
    // Refusal classification needs only expiry and revocation state, never other session fields.
    expect(await inspectDesktopSessionRecord(connection.db, session.sessionId)).toEqual({
      expiresAt: now + 1_000_000,
      revokedAt: null,
    })
    expect(await inspectDesktopSessionRecord(connection.db, crypto.randomUUID())).toBeNull()
    expect(
      await revokeDesktopSessionRecord(connection.db, {
        credentialDigest: nextDigest,
        sessionId: session.sessionId,
      })
    ).toBe(true)
    expect(await inspectDesktopSessionRecord(connection.db, session.sessionId)).toEqual({
      expiresAt: now + 1_000_000,
      revokedAt: expect.any(Number),
    })
    expect(
      await rotateDesktopSessionRecord(connection.db, {
        credentialDigest: nextDigest,
        expiresAt: now + 1_000_000,
        nextCredentialDigest: crypto.randomUUID(),
        now,
        sessionId: session.sessionId,
      })
    ).toBeNull()

    await connection.db.delete(users).where(eq(users.id, principal.userId))
  })

  test('ends every desktop sign-in of one account and leaves other accounts signed in', async () => {
    const now = Date.now()
    const account = async () => {
      const identity = { provider: 'better-auth', subject: `desktop-${crypto.randomUUID()}` }
      const { userId } = await createUserWithAuthIdentity(connection.db, { identity })
      const session = () => ({
        credentialDigest: crypto.randomUUID(),
        email: null,
        expiresAt: now + 900_000,
        providerExpiresAt: now + 900_000,
        providerSessionId: 'provider-session',
        revokedAt: null,
        sessionId: crypto.randomUUID(),
        userId,
      })
      const sessions = [session(), session()]
      for (const record of sessions) await createDesktopSessionRecord(connection.db, record)
      const codeDigest = crypto.randomUUID()
      await saveDesktopAuthorizationCode(connection.db, {
        codeChallenge: 'challenge',
        codeDigest,
        email: null,
        expiresAt: now + 60_000,
        nonce: 'nonce',
        providerExpiresAt: now + 900_000,
        providerSessionId: 'provider-session',
        redirectUri: 'adea://auth/callback',
        userId,
      })
      return { codeDigest, identity, sessions, userId }
    }
    const reset = await account()
    const other = await account()

    const ended = await revokeDesktopSessionsForAuthIdentity(connection.db, reset.identity)
    expect([...ended].toSorted()).toEqual(reset.sessions.map((one) => one.sessionId).toSorted())

    for (const session of reset.sessions) {
      expect(await resolveDesktopSessionRecord(connection.db, { ...session, now })).toBeNull()
      expect(
        await rotateDesktopSessionRecord(connection.db, {
          ...session,
          nextCredentialDigest: crypto.randomUUID(),
          now,
        })
      ).toBeNull()
    }
    expect(await consumeDesktopAuthorizationCode(connection.db, reset.codeDigest)).toBeNull()
    for (const session of other.sessions)
      expect(await resolveDesktopSessionRecord(connection.db, { ...session, now })).not.toBeNull()
    expect(await consumeDesktopAuthorizationCode(connection.db, other.codeDigest)).not.toBeNull()

    for (const { userId } of [reset, other])
      await connection.db.delete(users).where(eq(users.id, userId))
  })

  // adea#292: the lookup binds its parameters with their column types (uuid, text, timestamptz,
  // boolean) so it is sent in one round trip. Each refusal condition still holds against Postgres.
  test('resolves a live session and refuses every other one', async () => {
    const principal = await createUserWithAuthIdentity(connection.db, {
      identity: { provider: 'better-auth', subject: `desktop-${crypto.randomUUID()}` },
    })
    const now = Date.now()
    const session = {
      credentialDigest: crypto.randomUUID(),
      email: 'person.two@example.test',
      expiresAt: now + 900_000,
      providerExpiresAt: now + 900_000,
      providerSessionId: 'provider-session',
      revokedAt: null,
      sessionId: crypto.randomUUID(),
      userId: principal.userId,
    }
    await createDesktopSessionRecord(connection.db, session)
    const resolve = (
      input: Partial<{ credentialDigest: string; now: number; sessionId: string }>
    ) =>
      resolveDesktopSessionRecord(connection.db, {
        credentialDigest: session.credentialDigest,
        now,
        sessionId: session.sessionId,
        ...input,
      })

    expect(await resolve({})).toMatchObject({
      sessionId: session.sessionId,
      userId: principal.userId,
    })
    expect(await resolve({ credentialDigest: crypto.randomUUID() })).toBeNull()
    expect(await resolve({ sessionId: crypto.randomUUID() })).toBeNull()
    expect(await resolve({ now: session.expiresAt })).toBeNull()

    await connection.db
      .update(users)
      .set({ isTemporary: true })
      .where(eq(users.id, principal.userId))
    expect(await resolve({})).toBeNull()
    await connection.db
      .update(users)
      .set({ isTemporary: false, disabledAt: new Date() })
      .where(eq(users.id, principal.userId))
    expect(await resolve({})).toBeNull()
    await connection.db
      .update(users)
      .set({ disabledAt: null })
      .where(eq(users.id, principal.userId))
    expect(await resolve({})).not.toBeNull()

    await revokeDesktopSessionRecord(connection.db, session)
    expect(await resolve({})).toBeNull()

    await connection.db.delete(users).where(eq(users.id, principal.userId))
  })
})
