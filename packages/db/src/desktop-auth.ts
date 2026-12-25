import { and, eq, gt, inArray, isNull, type SQL } from 'drizzle-orm'

import type { AgentHqDatabase } from './connection'
import type { AuthIdentityKey } from './identity'
import { authIdentities, desktopAuthorizationCodes, desktopSessions, users } from './schema'
import { statementParameters } from './statement-parameters'

export type StoredDesktopAuthorizationCode = Readonly<{
  codeChallenge: string
  codeDigest: string
  /** Provider email the account allowlist is expressed in. */
  email: string | null
  expiresAt: number
  nonce: string
  providerExpiresAt: number
  providerSessionId: string
  redirectUri: StoredDesktopRedirectUri
  userId: string
}>

export type StoredDesktopSession = Readonly<{
  credentialDigest: string
  /** Provider email; null for sessions issued before the column existed. */
  email: string | null
  expiresAt: number
  providerExpiresAt: number
  providerSessionId: string
  revokedAt: number | null
  sessionId: string
  userId: string
}>

/** The installed app's and the live development app's sign-in callbacks. */
const STORED_DESKTOP_REDIRECT_URIS = ['adea://auth/callback', 'adea-dev://auth/callback'] as const
type StoredDesktopRedirectUri = (typeof STORED_DESKTOP_REDIRECT_URIS)[number]

function isStoredDesktopRedirectUri(value: string): value is StoredDesktopRedirectUri {
  return (STORED_DESKTOP_REDIRECT_URIS as readonly string[]).includes(value)
}

function authorizationCodeFromRow(
  row: typeof desktopAuthorizationCodes.$inferSelect
): StoredDesktopAuthorizationCode {
  if (!isStoredDesktopRedirectUri(row.redirectUri)) {
    throw new Error('Stored desktop authorization redirect is invalid')
  }
  return Object.freeze({
    codeChallenge: row.codeChallenge,
    codeDigest: row.codeDigest,
    expiresAt: row.expiresAt.valueOf(),
    nonce: row.nonce,
    providerExpiresAt: row.providerExpiresAt.valueOf(),
    providerSessionId: row.providerSessionId,
    email: row.email,
    redirectUri: row.redirectUri,
    userId: row.userId,
  })
}

export function sessionFromRow(row: typeof desktopSessions.$inferSelect): StoredDesktopSession {
  return Object.freeze({
    credentialDigest: row.credentialDigest,
    email: row.email,
    expiresAt: row.expiresAt.valueOf(),
    providerExpiresAt: row.providerExpiresAt.valueOf(),
    providerSessionId: row.providerSessionId,
    revokedAt: row.revokedAt?.valueOf() ?? null,
    sessionId: row.sessionId,
    userId: row.userId,
  })
}

export async function saveDesktopAuthorizationCode(
  database: AgentHqDatabase,
  record: StoredDesktopAuthorizationCode
): Promise<void> {
  await database.insert(desktopAuthorizationCodes).values({
    ...record,
    expiresAt: new Date(record.expiresAt),
    providerExpiresAt: new Date(record.providerExpiresAt),
  })
}

export async function consumeDesktopAuthorizationCode(
  database: AgentHqDatabase,
  codeDigest: string
): Promise<StoredDesktopAuthorizationCode | null> {
  const [row] = await database
    .delete(desktopAuthorizationCodes)
    .where(eq(desktopAuthorizationCodes.codeDigest, codeDigest))
    .returning()
  return row ? authorizationCodeFromRow(row) : null
}

export async function createDesktopSessionRecord(
  database: AgentHqDatabase,
  record: StoredDesktopSession
): Promise<void> {
  await database.insert(desktopSessions).values({
    credentialDigest: record.credentialDigest,
    email: record.email,
    expiresAt: new Date(record.expiresAt),
    providerExpiresAt: new Date(record.providerExpiresAt),
    providerSessionId: record.providerSessionId,
    revokedAt: record.revokedAt === null ? null : new Date(record.revokedAt),
    sessionId: record.sessionId,
    userId: record.userId,
  })
}

export async function rotateDesktopSessionRecord(
  database: AgentHqDatabase,
  input: Readonly<{
    credentialDigest: string
    expiresAt: number
    nextCredentialDigest: string
    now: number
    sessionId: string
  }>
): Promise<StoredDesktopSession | null> {
  const now = new Date(input.now)
  const [row] = await database
    .update(desktopSessions)
    .set({
      credentialDigest: input.nextCredentialDigest,
      expiresAt: new Date(input.expiresAt),
      updatedAt: now,
    })
    .where(
      and(
        eq(desktopSessions.sessionId, input.sessionId),
        eq(desktopSessions.credentialDigest, input.credentialDigest),
        isNull(desktopSessions.revokedAt),
        gt(desktopSessions.expiresAt, now)
      )
    )
    .returning()
  return row ? sessionFromRow(row) : null
}

/** Reads only the state needed to classify an already-refused refresh. */
export async function inspectDesktopSessionRecord(
  database: AgentHqDatabase,
  sessionId: string
): Promise<Readonly<{
  expiresAt: number
  revokedAt: number | null
}> | null> {
  const [row] = await database
    .select({
      expiresAt: desktopSessions.expiresAt,
      revokedAt: desktopSessions.revokedAt,
    })
    .from(desktopSessions)
    .where(eq(desktopSessions.sessionId, sessionId))
    .limit(1)
  return row
    ? Object.freeze({
        expiresAt: row.expiresAt.valueOf(),
        revokedAt: row.revokedAt?.valueOf() ?? null,
      })
    : null
}

/** What a desktop session lookup is keyed on: the presented session id and credential digest. */
export type DesktopSessionLookup = Readonly<{
  credentialDigest: string
  now: number
  sessionId: string
}>

/**
 * The one definition of a live desktop session (adea#292): this id, this credential digest, not
 * revoked, not expired at `now`, and owned by a user that is neither temporary nor disabled. The
 * caller's statement must inner join `users` on `desktop_sessions.user_id`. Every read that resolves
 * a desktop session uses this condition, so a read that also fetches route data refuses exactly the
 * sessions {@link resolveDesktopSessionRecord} refuses.
 */
export function liveDesktopSessionCondition(
  database: AgentHqDatabase,
  input: DesktopSessionLookup
): SQL {
  // Every desktop request runs this lookup: typed parameters send it in one round trip.
  const typed = statementParameters(database)
  return and(
    eq(desktopSessions.sessionId, typed.uuid(input.sessionId)),
    eq(desktopSessions.credentialDigest, typed.text(input.credentialDigest)),
    isNull(desktopSessions.revokedAt),
    gt(desktopSessions.expiresAt, typed.timestamptz(new Date(input.now))),
    eq(users.isTemporary, typed.boolean(false)),
    isNull(users.disabledAt)
  ) as SQL
}

export async function resolveDesktopSessionRecord(
  database: AgentHqDatabase,
  input: DesktopSessionLookup
): Promise<StoredDesktopSession | null> {
  const [row] = await database
    .select({ session: desktopSessions })
    .from(desktopSessions)
    .innerJoin(users, eq(desktopSessions.userId, users.id))
    .where(liveDesktopSessionCondition(database, input))
    .limit(1)
  return row ? sessionFromRow(row.session) : null
}

export async function revokeDesktopSessionRecord(
  database: AgentHqDatabase,
  input: Readonly<{ credentialDigest: string; sessionId: string }>
): Promise<boolean> {
  const [row] = await database
    .update(desktopSessions)
    .set({ revokedAt: new Date(), updatedAt: new Date() })
    .where(
      and(
        eq(desktopSessions.sessionId, input.sessionId),
        eq(desktopSessions.credentialDigest, input.credentialDigest),
        isNull(desktopSessions.revokedAt)
      )
    )
    .returning({ sessionId: desktopSessions.sessionId })
  return Boolean(row)
}

/**
 * Ends every desktop sign-in of the account an auth identity names: its live sessions are revoked
 * and its unused authorization codes go. Runs when the account's password is reset, as the web
 * sessions end then too. Answers the ids of the sessions it ended.
 */
export async function revokeDesktopSessionsForAuthIdentity(
  database: AgentHqDatabase,
  identity: AuthIdentityKey,
  now: Date = new Date()
): Promise<readonly string[]> {
  return database.transaction(async (transaction) => {
    const owner = transaction
      .select({ userId: authIdentities.userId })
      .from(authIdentities)
      .where(
        and(
          eq(authIdentities.provider, identity.provider),
          eq(authIdentities.subject, identity.subject)
        )
      )
    // Codes first, so none is left to exchange for a new session once the sessions have ended.
    await transaction
      .delete(desktopAuthorizationCodes)
      .where(inArray(desktopAuthorizationCodes.userId, owner))
    const ended = await transaction
      .update(desktopSessions)
      .set({ revokedAt: now, updatedAt: now })
      .where(and(inArray(desktopSessions.userId, owner), isNull(desktopSessions.revokedAt)))
      .returning({ sessionId: desktopSessions.sessionId })
    return ended.map((row) => row.sessionId)
  })
}
