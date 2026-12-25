import { createHash } from 'node:crypto'

import { describe, expect, test } from 'bun:test'

import { createDesktopAuthorizationAttempt } from '../../src/desktop'
import {
  createDesktopAuthorizationCodeBroker,
  createDesktopSessionService,
  DesktopSessionRefusedError,
  type DesktopAuthorizationCodeRecord,
  type DesktopAuthorizationCodeStore,
  type DesktopSessionRecord,
  type DesktopSessionStore,
} from '../../src/desktop-server'

function memoryStore(): DesktopAuthorizationCodeStore {
  const records = new Map<string, DesktopAuthorizationCodeRecord>()
  return {
    async consume(codeDigest) {
      const record = records.get(codeDigest) ?? null
      records.delete(codeDigest)
      return record
    },
    async save(record) {
      records.set(record.codeDigest, record)
    },
  }
}

function memorySessionStore(clock: () => number = Date.now): DesktopSessionStore {
  const records = new Map<string, DesktopSessionRecord>()
  const updatedAt = new Map<string, number>()
  return {
    async inspect(sessionId) {
      const record = [...records.values()].find((candidate) => candidate.sessionId === sessionId)
      return record
        ? {
            credentialDigest: record.credentialDigest,
            expiresAt: record.expiresAt,
            revokedAt: record.revokedAt,
            updatedAt: updatedAt.get(sessionId) ?? 0,
          }
        : null
    },
    async create(record) {
      records.set(record.credentialDigest, record)
    },
    async revoke({ credentialDigest, sessionId }) {
      const record = records.get(credentialDigest)
      if (!record || record.sessionId !== sessionId || record.revokedAt) return false
      records.set(credentialDigest, { ...record, revokedAt: Date.now() })
      return true
    },
    async resolve({ credentialDigest, now, sessionId }) {
      const record = records.get(credentialDigest)
      if (
        !record ||
        record.sessionId !== sessionId ||
        record.revokedAt ||
        record.expiresAt <= now
      ) {
        return null
      }
      return record
    },
    async rotate({ credentialDigest, expiresAt, nextCredentialDigest, now, sessionId }) {
      const record = records.get(credentialDigest)
      if (
        !record ||
        record.sessionId !== sessionId ||
        record.revokedAt ||
        record.expiresAt <= now
      ) {
        return null
      }
      records.delete(credentialDigest)
      const rotated = { ...record, credentialDigest: nextCredentialDigest, expiresAt }
      records.set(nextCredentialDigest, rotated)
      updatedAt.set(sessionId, clock())
      return rotated
    },
  }
}

describe('desktop server-side code exchange', () => {
  test('exchanges a short-lived code with its PKCE verifier exactly once', async () => {
    const attempt = await createDesktopAuthorizationAttempt({ now: 1_000 })
    const broker = createDesktopAuthorizationCodeBroker({
      issueSession: async (providerSessionId) => ({
        credential: `desktop:${providerSessionId.providerSessionId}`,
        expiresAt: '2030-01-01T00:00:00.000Z',
        sessionId: 'desktop-session-1',
      }),
      now: () => 1_001,
      store: memoryStore(),
    })
    const callback = await broker.issue({
      codeChallenge: attempt.codeChallenge,
      nonce: attempt.nonce,
      providerExpiresAt: Date.parse('2030-01-01T00:00:00.000Z'),
      providerSessionId: 'provider-session-1',
      redirectUri: attempt.redirectUri,
      state: attempt.state,
      userId: 'user-1',
    })
    const callbackUrl = new URL(callback)
    const input = {
      code: callbackUrl.searchParams.get('code')!,
      codeVerifier: attempt.codeVerifier,
      nonce: attempt.nonce,
      redirectUri: attempt.redirectUri,
    }

    expect(callback).not.toContain('provider-session-1')
    expect(callback).not.toMatch(/access_token|refresh_token|session_token/i)
    await expect(broker.exchange(input)).resolves.toMatchObject({
      credential: 'desktop:provider-session-1',
    })
    await expect(broker.exchange(input)).rejects.toThrow('unavailable')
  })

  test('returns a live development sign-in to the adea-dev callback it started from', async () => {
    const attempt = await createDesktopAuthorizationAttempt({
      now: 1_000,
      redirectUri: 'adea-dev://auth/callback',
    })
    const broker = createDesktopAuthorizationCodeBroker({
      issueSession: async () => ({
        credential: 'desktop:dev',
        expiresAt: '2030-01-01T00:00:00.000Z',
        sessionId: 'desktop-session-dev',
      }),
      now: () => 1_001,
      store: memoryStore(),
    })
    const issue = {
      codeChallenge: attempt.codeChallenge,
      nonce: attempt.nonce,
      providerExpiresAt: Date.parse('2030-01-01T00:00:00.000Z'),
      providerSessionId: 'provider-session-dev',
      redirectUri: attempt.redirectUri,
      state: attempt.state,
      userId: 'user-1',
    }
    const callback = new URL(await broker.issue(issue))
    expect(`${callback.protocol}//${callback.host}${callback.pathname}`).toBe(
      'adea-dev://auth/callback'
    )

    // The code is bound to the callback it was issued for.
    await expect(
      broker.exchange({
        code: callback.searchParams.get('code')!,
        codeVerifier: attempt.codeVerifier,
        nonce: attempt.nonce,
        redirectUri: 'adea://auth/callback',
      })
    ).rejects.toThrow('redirect mismatch')

    await expect(
      broker.issue({ ...issue, redirectUri: 'other://auth/callback' as 'adea://auth/callback' })
    ).rejects.toThrow('not trusted')
  })

  test('rejects an invalid verifier and an expired one-time code', async () => {
    const verifierAttempt = await createDesktopAuthorizationAttempt({ now: 1_000 })
    const verifierBroker = createDesktopAuthorizationCodeBroker({
      issueSession: async () => {
        throw new Error('must not issue')
      },
      now: () => 1_001,
      store: memoryStore(),
    })
    const verifierCallback = new URL(
      await verifierBroker.issue({
        codeChallenge: verifierAttempt.codeChallenge,
        nonce: verifierAttempt.nonce,
        providerExpiresAt: Date.parse('2030-01-01T00:00:00.000Z'),
        providerSessionId: 'provider-session-1',
        redirectUri: verifierAttempt.redirectUri,
        state: verifierAttempt.state,
        userId: 'user-1',
      })
    )
    await expect(
      verifierBroker.exchange({
        code: verifierCallback.searchParams.get('code')!,
        codeVerifier: 'x'.repeat(64),
        nonce: verifierAttempt.nonce,
        redirectUri: verifierAttempt.redirectUri,
      })
    ).rejects.toThrow('PKCE verifier mismatch')

    const expiredAttempt = await createDesktopAuthorizationAttempt({ now: 1_000 })
    let now = 1_000
    const expiredBroker = createDesktopAuthorizationCodeBroker({
      issueSession: async () => {
        throw new Error('must not issue')
      },
      now: () => now,
      store: memoryStore(),
      ttlMs: 5,
    })
    const expiredCallback = new URL(
      await expiredBroker.issue({
        codeChallenge: expiredAttempt.codeChallenge,
        nonce: expiredAttempt.nonce,
        providerExpiresAt: Date.parse('2030-01-01T00:00:00.000Z'),
        providerSessionId: 'provider-session-1',
        redirectUri: expiredAttempt.redirectUri,
        state: expiredAttempt.state,
        userId: 'user-1',
      })
    )
    now = 1_006
    await expect(
      expiredBroker.exchange({
        code: expiredCallback.searchParams.get('code')!,
        codeVerifier: expiredAttempt.codeVerifier,
        nonce: expiredAttempt.nonce,
        redirectUri: expiredAttempt.redirectUri,
      })
    ).rejects.toThrow('expired')
  })
})

const retryableSession = async () => {
  const clock = { now: Date.parse('2026-12-25T12:00:00.000Z') }
  const service = createDesktopSessionService({
    now: () => clock.now,
    store: memorySessionStore(() => clock.now),
    retrySecret: 's'.repeat(32),
  })
  const session = await service.issue({
    email: null,
    providerExpiresAt: clock.now + 3_600_000,
    providerSessionId: 'provider-session-1',
    userId: 'user-1',
  })
  return { clock, service, session }
}

const reasonOf = (promise: Promise<unknown>) =>
  promise.then(
    () => 'accepted',
    (error: DesktopSessionRefusedError) => error.reason
  )

describe('desktop application sessions', () => {
  test('issues an opaque credential and rotates it on refresh', async () => {
    let now = Date.parse('2026-08-24T12:00:00.000Z')
    const service = createDesktopSessionService({
      now: () => now,
      store: memorySessionStore(),
    })
    const session = await service.issue({
      providerExpiresAt: now + 3_600_000,
      providerSessionId: 'provider-session-1',
      userId: 'user-1',
    })

    expect(session.credential).not.toContain('provider-session-1')
    expect(session.credential).not.toContain('user-1')
    await expect(service.resolve(session)).resolves.toEqual({
      providerExpiresAt: now + 3_600_000,
      providerSessionId: 'provider-session-1',
      userId: 'user-1',
    })
    now += 1_000
    const refreshed = await service.refresh(session)
    expect(refreshed.sessionId).toBe(session.sessionId)
    expect(refreshed.credential).not.toBe(session.credential)
    await expect(service.resolve(session)).resolves.toBeNull()
    await expect(service.resolve(refreshed)).resolves.toMatchObject({ userId: 'user-1' })
    await expect(service.refresh(session)).rejects.toThrow('unavailable')
  })

  test('keeps a granted desktop session beyond the browser provider session', async () => {
    let now = Date.parse('2026-08-24T12:00:00.000Z')
    const service = createDesktopSessionService({
      now: () => now,
      store: memorySessionStore(),
    })
    const session = await service.issue({
      providerExpiresAt: now + 3_600_000,
      providerSessionId: 'provider-session-1',
      userId: 'user-1',
    })

    expect(Date.parse(session.expiresAt) - now).toBe(30 * 24 * 60 * 60 * 1_000)
    now += 2 * 3_600_000
    await expect(service.resolve(session)).resolves.toMatchObject({ userId: 'user-1' })

    const refreshed = await service.refresh(session)
    expect(Date.parse(refreshed.expiresAt) - now).toBe(30 * 24 * 60 * 60 * 1_000)
  })

  test('revocation invalidates the user session without accepting replay', async () => {
    const now = Date.parse('2026-08-24T12:00:00.000Z')
    const service = createDesktopSessionService({ now: () => now, store: memorySessionStore() })
    const session = await service.issue({
      providerExpiresAt: now + 3_600_000,
      providerSessionId: 'provider-session-1',
      userId: 'user-1',
    })

    await service.revoke(session)
    await expect(service.resolve(session)).resolves.toBeNull()
    await expect(service.refresh(session)).rejects.toThrow('unavailable')
    await expect(service.revoke(session)).rejects.toThrow('unavailable')
  })

  test('fails closed when the provider session has expired', async () => {
    const now = Date.parse('2026-08-24T12:00:00.000Z')
    const service = createDesktopSessionService({ now: () => now, store: memorySessionStore() })
    await expect(
      service.issue({
        email: null,
        providerExpiresAt: now,
        providerSessionId: 'provider-session-1',
        userId: 'user-1',
      })
    ).rejects.toThrow('expired')
  })

  // The account allowlist is expressed in the provider email and is checked at
  // RESOLVE time, so the email has to survive issuance -> stored code ->
  // exchange -> session -> resolve. Before this, the allowlist was only checked
  // at issuance, so tightening it left already-issued sessions working for their
  // full 30 days.
  test('carries the provider email from issuance through resolve', async () => {
    const now = Date.parse('2026-08-24T12:00:00.000Z')
    const service = createDesktopSessionService({ now: () => now, store: memorySessionStore() })
    const broker = createDesktopAuthorizationCodeBroker({
      issueSession: service.issue,
      now: () => now,
      store: memoryStore(),
    })

    // Real S256 pair: the challenge must be the digest of the verifier, or the
    // exchange refuses it before it ever reaches the session.
    const verifier = 'v'.repeat(43)
    const callback = await broker.issue({
      email: 'person.one@example.test',
      codeChallenge: createHash('sha256').update(verifier).digest('base64url'),
      nonce: 'n'.repeat(16),
      providerExpiresAt: now + 3_600_000,
      providerSessionId: 'provider-session-1',
      redirectUri: 'adea://auth/callback',
      state: 's'.repeat(16),
      userId: 'user-1',
    })

    // `issue` returns the callback URL; the one-time code rides in its query.
    const code = new URL(callback).searchParams.get('code')!
    const session = await broker.exchange({
      code,
      codeVerifier: verifier,
      nonce: 'n'.repeat(16),
      redirectUri: 'adea://auth/callback',
    })
    const resolved = await service.resolve(session)
    expect(resolved?.email).toBe('person.one@example.test')
    expect(resolved?.userId).toBe('user-1')
  })

  test('a session issued without an email resolves as null, not as unverified', async () => {
    // Fail-closed direction: an allowlist treats a null email as DENIED, so an
    // old record must surface as null rather than being mistaken for a match.
    const now = Date.parse('2026-08-24T12:00:00.000Z')
    const service = createDesktopSessionService({ now: () => now, store: memorySessionStore() })
    const session = await service.issue({
      email: null,
      providerExpiresAt: now + 3_600_000,
      providerSessionId: 'provider-session-1',
      userId: 'user-1',
    })
    expect((await service.resolve(session))?.email).toBeNull()
  })

  test('refuses an unbounded provider email rather than persisting it', async () => {
    const now = Date.parse('2026-08-24T12:00:00.000Z')
    const broker = createDesktopAuthorizationCodeBroker({
      issueSession: async () => {
        throw new Error('should not issue')
      },
      now: () => now,
      store: memoryStore(),
    })
    await expect(
      broker.issue({
        email: `${'e'.repeat(400)}@example.test`,
        codeChallenge: 'a'.repeat(43),
        nonce: 'n'.repeat(16),
        providerExpiresAt: now + 3_600_000,
        providerSessionId: 'provider-session-1',
        redirectUri: 'adea://auth/callback',
        state: 's'.repeat(16),
        userId: 'user-1',
      })
    ).rejects.toThrow('email is invalid')
  })

  // A route signs the device out only for a refusal; a store outage must surface as its own error
  // so the route can answer a retryable status instead of 401.
  test('tells a refused session apart from a store failure', async () => {
    const now = Date.parse('2026-08-24T12:00:00.000Z')
    const service = createDesktopSessionService({ now: () => now, store: memorySessionStore() })
    const session = await service.issue({
      email: null,
      providerExpiresAt: now + 3_600_000,
      providerSessionId: 'provider-session-1',
      userId: 'user-1',
    })
    await service.revoke(session)
    for (const action of ['refresh', 'revoke', 'logout'] as const) {
      await expect(service[action](session)).rejects.toBeInstanceOf(DesktopSessionRefusedError)
    }
    await expect(
      service.refresh({ credential: 'short', sessionId: session.sessionId })
    ).rejects.toBeInstanceOf(DesktopSessionRefusedError)

    const outage = new Error('connection refused')
    const failing = createDesktopSessionService({
      now: () => now,
      store: {
        ...memorySessionStore(),
        revoke: () => Promise.reject(outage),
        rotate: () => Promise.reject(outage),
      },
    })
    await expect(failing.refresh(session)).rejects.toBe(outage)
    await expect(failing.revoke(session)).rejects.toBe(outage)
  })

  test('names why a session was refused', async () => {
    let now = Date.parse('2026-08-24T12:00:00.000Z')
    const service = createDesktopSessionService({
      now: () => now,
      store: memorySessionStore(() => now),
    })
    const issue = () =>
      service.issue({
        email: null,
        providerExpiresAt: now + 3_600_000,
        providerSessionId: 'provider-session-1',
        userId: 'user-1',
      })

    const revoked = await issue()
    await service.revoke(revoked)
    expect(await reasonOf(service.refresh(revoked))).toBe('revoked')

    const unknown = { ...(await issue()), sessionId: '00000000-0000-4000-8000-000000000000' }
    expect(await reasonOf(service.refresh(unknown))).toBe('unknown')

    const superseded = await issue()
    await service.refresh(superseded)
    expect(await reasonOf(service.refresh(superseded))).toBe('superseded')

    const expired = await issue()
    now += 31 * 24 * 60 * 60 * 1_000
    expect(await reasonOf(service.refresh(expired))).toBe('expired')
    expect(await reasonOf(service.refresh({ credential: 'short', sessionId: 'x' }))).toBe('invalid')
  })

  test('a successful refresh retires the previous credential immediately', async () => {
    const now = Date.parse('2026-12-21T06:16:41.000Z')
    const service = createDesktopSessionService({ now: () => now, store: memorySessionStore() })
    const session = await service.issue({
      email: null,
      providerExpiresAt: now + 3_600_000,
      providerSessionId: 'provider-session-1',
      userId: 'user-1',
    })
    const current = await service.refresh(session)

    expect(current.credential).not.toBe(session.credential)
    await expect(service.refresh(session)).rejects.toMatchObject({ reason: 'superseded' })
    await expect(service.resolve(session)).resolves.toBeNull()
    await expect(service.resolve(current)).resolves.toMatchObject({ userId: 'user-1' })
  })

  describe('a refresh whose answer was lost', () => {
    const DEVICE = 'k'.repeat(43)
    test('is answered again for the same device, for five minutes', async () => {
      const { clock, service, session } = await retryableSession()
      const lost = await service.refresh(session, DEVICE)
      expect(lost.credential).not.toBe(session.credential)
      clock.now += 5 * 60_000
      expect(await service.refresh(session, DEVICE)).toEqual(lost)
      expect(await service.resolve(lost)).toMatchObject({ userId: 'user-1' })
      clock.now += 1
      expect(await reasonOf(service.refresh(session, DEVICE))).toBe('superseded')
      // The credential it made is still good.
      expect((await service.refresh(lost, DEVICE)).credential).not.toBe(lost.credential)
    })

    test('is refused to anyone who holds only the retired credential', async () => {
      const { service, session } = await retryableSession()
      const current = await service.refresh(session, DEVICE)
      expect(await reasonOf(service.refresh(session))).toBe('superseded')
      expect(await reasonOf(service.refresh(session, 'x'.repeat(43)))).toBe('superseded')
      expect(await service.resolve(session)).toBeNull()
      expect(await service.resolve(current)).toMatchObject({ userId: 'user-1' })
    })

    test('is refused once the new credential was refreshed, or the session ended', async () => {
      const { service, session } = await retryableSession()
      const second = await service.refresh(session, DEVICE)
      const third = await service.refresh(second, DEVICE)
      expect(await reasonOf(service.refresh(session, DEVICE))).toBe('superseded')
      await service.logout(third)
      expect(await reasonOf(service.refresh(second, DEVICE))).toBe('revoked')
    })

    test('is not answered again when the refresh named no key, or the server has no secret', async () => {
      const older = await retryableSession()
      await older.service.refresh(older.session)
      expect(await reasonOf(older.service.refresh(older.session, DEVICE))).toBe('superseded')
      const bare = createDesktopSessionService({ store: memorySessionStore() })
      const session = await bare.issue({
        email: null,
        providerExpiresAt: Date.now() + 3_600_000,
        providerSessionId: 'provider-session-1',
        userId: 'user-1',
      })
      await bare.refresh(session, DEVICE)
      expect(await reasonOf(bare.refresh(session, DEVICE))).toBe('superseded')
    })
  })
})
