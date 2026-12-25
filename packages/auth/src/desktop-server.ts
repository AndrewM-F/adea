import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'

import {
  isDesktopCallbackUri,
  type DesktopCallbackUri,
  type DesktopSession,
  type DesktopSessionExchangeInput,
  type DesktopSessionRefusal,
} from './desktop'

const DEFAULT_CODE_TTL_MS = 60_000

export type DesktopAuthorizationCodeRecord = Readonly<{
  codeChallenge: string
  codeDigest: string
  /** Provider email, carried through the exchange to the session record. */
  email: string | null
  expiresAt: number
  nonce: string
  providerExpiresAt: number
  providerSessionId: string
  redirectUri: DesktopCallbackUri
  userId: string
}>

export interface DesktopAuthorizationCodeStore {
  /** Atomically returns and deletes a code record. */
  consume(codeDigest: string): Promise<DesktopAuthorizationCodeRecord | null>
  save(record: DesktopAuthorizationCodeRecord): Promise<void>
}

export type DesktopAuthorizationCodeIssue = Readonly<{
  codeChallenge: string
  /** Provider email, persisted with the code so the allowlist survives exchange. */
  email: string | null
  nonce: string
  providerExpiresAt: number
  providerSessionId: string
  redirectUri: DesktopCallbackUri
  state: string
  userId: string
}>

export type DesktopSessionRecord = Readonly<{
  /** Provider email the account allowlist is expressed in; null if unknown. */
  email: string | null
  credentialDigest: string
  expiresAt: number
  providerExpiresAt: number
  providerSessionId: string
  revokedAt: number | null
  sessionId: string
  userId: string
}>

export interface DesktopSessionStore {
  create(record: DesktopSessionRecord): Promise<void>
  revoke(input: Readonly<{ credentialDigest: string; sessionId: string }>): Promise<boolean>
  resolve(
    input: Readonly<{ credentialDigest: string; now: number; sessionId: string }>
  ): Promise<DesktopSessionRecord | null>
  rotate(
    input: Readonly<{
      credentialDigest: string
      expiresAt: number
      nextCredentialDigest: string
      now: number
      sessionId: string
    }>
  ): Promise<DesktopSessionRecord | null>
  /**
   * The session as stored, whatever credential it holds now, or null when there is none. Read only
   * after a refresh is refused, to distinguish a definitive refusal from a store outage.
   */
  inspect?(sessionId: string): Promise<DesktopStoredSessionState | null>
}

/** A stored session's state, read after a refused refresh (`DesktopSessionStore.inspect`). */
type DesktopStoredSessionState = Readonly<{
  expiresAt: number
  revokedAt: number | null
}>

export type DesktopSessionPrincipal = Readonly<{
  /** Provider email, carried so the allowlist can be re-checked at resolve. */
  email: string | null
  providerExpiresAt: number
  providerSessionId: string
  userId: string
}>

export type DesktopSessionCredential = Readonly<Pick<DesktopSession, 'credential' | 'sessionId'>>

/**
 * The presented desktop session was refused: malformed, unknown, revoked or expired. Only this
 * answer means the device should sign out; any other failure (a store outage, say) says nothing
 * about the session, so a route maps it to a retryable status instead.
 */
export class DesktopSessionRefusedError extends Error {
  readonly reason: DesktopSessionRefusal

  constructor(
    message = 'Desktop session is unavailable',
    reason: DesktopSessionRefusal = 'invalid'
  ) {
    super(message)
    this.name = 'DesktopSessionRefusedError'
    this.reason = reason
  }
}

function digest(value: string) {
  return createHash('sha256').update(value).digest('base64url')
}

function matches(left: string, right: string) {
  const leftBytes = Buffer.from(left)
  const rightBytes = Buffer.from(right)
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes)
}

function assertBounded(value: string, name: string, minimum = 16, maximum = 512) {
  if (value.length < minimum || value.length > maximum) {
    throw new Error(`Desktop authorization ${name} is invalid`)
  }
}

export function createDesktopAuthorizationCodeBroker({
  issueSession,
  now = Date.now,
  store,
  ttlMs = DEFAULT_CODE_TTL_MS,
}: {
  issueSession(principal: DesktopSessionPrincipal): Promise<DesktopSession>
  now?: () => number
  store: DesktopAuthorizationCodeStore
  ttlMs?: number
}) {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > DEFAULT_CODE_TTL_MS) {
    throw new Error('Desktop authorization code TTL is invalid')
  }

  return {
    async exchange(input: DesktopSessionExchangeInput): Promise<DesktopSession> {
      assertBounded(input.code, 'code', 8)
      assertBounded(input.codeVerifier, 'PKCE verifier', 43, 128)
      assertBounded(input.nonce, 'nonce')
      if (!isDesktopCallbackUri(input.redirectUri)) {
        throw new Error('Desktop authorization redirect is not trusted')
      }

      const record = await store.consume(digest(input.code))
      if (!record) throw new Error('Desktop authorization code is unavailable')
      if (record.expiresAt <= now()) throw new Error('Desktop authorization code expired')
      if (record.redirectUri !== input.redirectUri) {
        throw new Error('Desktop authorization redirect mismatch')
      }
      if (!matches(record.nonce, input.nonce)) {
        throw new Error('Desktop authorization nonce mismatch')
      }
      if (!matches(record.codeChallenge, digest(input.codeVerifier))) {
        throw new Error('Desktop authorization PKCE verifier mismatch')
      }

      return issueSession({
        email: record.email,
        providerExpiresAt: record.providerExpiresAt,
        providerSessionId: record.providerSessionId,
        userId: record.userId,
      })
    },
    async issue(input: DesktopAuthorizationCodeIssue): Promise<string> {
      if (!isDesktopCallbackUri(input.redirectUri)) {
        throw new Error('Desktop authorization redirect is not trusted')
      }
      assertBounded(input.codeChallenge, 'PKCE challenge', 43, 128)
      assertBounded(input.nonce, 'nonce')
      assertBounded(input.providerSessionId, 'provider session ID', 1)
      assertBounded(input.state, 'state')
      assertBounded(input.userId, 'user ID', 1)
      if (!Number.isFinite(input.providerExpiresAt) || input.providerExpiresAt <= now()) {
        throw new Error('Desktop authorization provider session expired')
      }

      // Bounded like every other persisted field, so a hostile provider profile
      // cannot inflate a row the exchange path reads back.
      if (input.email != null && (input.email.length < 1 || input.email.length > 320)) {
        throw new Error('Desktop authorization email is invalid')
      }
      const code = randomBytes(32).toString('base64url')
      await store.save({
        codeChallenge: input.codeChallenge,
        codeDigest: digest(code),
        email: input.email ?? null,
        expiresAt: now() + ttlMs,
        nonce: input.nonce,
        providerExpiresAt: input.providerExpiresAt,
        providerSessionId: input.providerSessionId,
        redirectUri: input.redirectUri,
        userId: input.userId,
      })

      const callback = new URL(input.redirectUri)
      callback.searchParams.set('code', code)
      callback.searchParams.set('nonce', input.nonce)
      callback.searchParams.set('state', input.state)
      return callback.toString()
    },
  }
}

function refused(reason: DesktopSessionRefusal) {
  return new DesktopSessionRefusedError('Desktop session is unavailable', reason)
}

const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1_000
const MAX_SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1_000
/** How long a device whose refresh answer was lost can ask for it again. */
const REFRESH_RETRY_MS = 5 * 60_000
function toDesktopSession(record: DesktopSessionRecord, credential: string): DesktopSession {
  return Object.freeze({
    credential,
    expiresAt: new Date(record.expiresAt).toISOString(),
    sessionId: record.sessionId,
  })
}

function assertDesktopSession(session: DesktopSessionCredential) {
  try {
    assertBounded(session.credential, 'session credential', 32)
    assertBounded(session.sessionId, 'session ID', 16)
  } catch (error) {
    throw new DesktopSessionRefusedError((error as Error).message, 'invalid')
  }
}

export function createDesktopSessionService({
  now = Date.now,
  retrySecret,
  store,
  ttlMs = DEFAULT_SESSION_TTL_MS,
}: {
  now?: () => number
  /** Keys the credentials a refresh can answer again (`refresh`). Without it none can be. */
  retrySecret?: string
  store: DesktopSessionStore
  ttlMs?: number
}) {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > MAX_SESSION_TTL_MS) {
    throw new Error('Desktop session TTL is invalid')
  }

  return {
    async issue(principal: DesktopSessionPrincipal): Promise<DesktopSession> {
      const issuedAt = now()
      assertBounded(principal.providerSessionId, 'provider session ID', 1)
      assertBounded(principal.userId, 'user ID', 1)
      if (
        !Number.isFinite(principal.providerExpiresAt) ||
        principal.providerExpiresAt <= issuedAt
      ) {
        throw new Error('Desktop provider session expired')
      }

      const credential = randomBytes(32).toString('base64url')
      const record: DesktopSessionRecord = Object.freeze({
        credentialDigest: digest(credential),
        email: principal.email,
        expiresAt: issuedAt + ttlMs,
        providerExpiresAt: principal.providerExpiresAt,
        providerSessionId: principal.providerSessionId,
        revokedAt: null,
        sessionId: randomUUID(),
        userId: principal.userId,
      })
      await store.create(record)
      return toDesktopSession(record, credential)
    },
    async logout(session: DesktopSessionCredential): Promise<void> {
      assertDesktopSession(session)
      const revoked = await store.revoke({
        credentialDigest: digest(session.credential),
        sessionId: session.sessionId,
      })
      if (!revoked) throw refused('revoked')
    },
    /**
     * Replaces the credential; the presented one stops working at once. `retryKey` is a secret only
     * the device knows, the same each time it refreshes this credential. The next credential is
     * derived from it, so a device whose answer was lost gets the same answer again for five
     * minutes, while the retired credential alone, without the key, is refused as before.
     */
    async refresh(session: DesktopSessionCredential, retryKey?: string): Promise<DesktopSession> {
      assertDesktopSession(session)
      const refreshedAt = now()
      const repeatable = retryKey !== undefined && retrySecret !== undefined
      const credential = repeatable
        ? createHmac('sha256', retrySecret)
            .update(
              JSON.stringify([
                'desktop-refresh-retry-v1',
                session.sessionId,
                session.credential,
                retryKey,
              ])
            )
            .digest('base64url')
        : randomBytes(32).toString('base64url')
      const record = await store.rotate({
        credentialDigest: digest(session.credential),
        expiresAt: refreshedAt + ttlMs,
        nextCredentialDigest: digest(credential),
        now: refreshedAt,
        sessionId: session.sessionId,
      })
      if (record) return toDesktopSession(record, credential)
      if (repeatable) {
        // This device's own refresh was stored, and the credential it made is still the current one.
        const answered = await store.resolve({
          credentialDigest: digest(credential),
          now: refreshedAt,
          sessionId: session.sessionId,
        })
        if (answered && refreshedAt - (answered.expiresAt - ttlMs) <= REFRESH_RETRY_MS)
          return toDesktopSession(answered, credential)
      }
      if (!store.inspect) throw refused('superseded')
      const stored = await store.inspect(session.sessionId)
      if (!stored) throw refused('unknown')
      if (stored.revokedAt !== null) throw refused('revoked')
      if (stored.expiresAt <= refreshedAt) throw refused('expired')
      throw refused('superseded')
    },
    async resolve(session: DesktopSessionCredential): Promise<DesktopSessionPrincipal | null> {
      assertDesktopSession(session)
      const record = await store.resolve({
        credentialDigest: digest(session.credential),
        now: now(),
        sessionId: session.sessionId,
      })
      return record
        ? Object.freeze({
            email: record.email,
            providerExpiresAt: record.providerExpiresAt,
            providerSessionId: record.providerSessionId,
            userId: record.userId,
          })
        : null
    },
    async revoke(session: DesktopSessionCredential): Promise<void> {
      assertDesktopSession(session)
      const revoked = await store.revoke({
        credentialDigest: digest(session.credential),
        sessionId: session.sessionId,
      })
      if (!revoked) throw refused('revoked')
    },
  }
}
