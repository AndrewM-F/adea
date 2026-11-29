import { and, eq, gt, isNull } from 'drizzle-orm'

import type { AgentHqDatabase } from './connection'
import { desktopAuthorizationCodes, desktopSessions, users } from './schema'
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

function sessionFromRow(row: typeof desktopSessions.$inferSelect): StoredDesktopSession {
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

export async function resolveDesktopSessionRecord(
  database: AgentHqDatabase,
  input: Readonly<{ credentialDigest: string; now: number; sessionId: string }>
): Promise<StoredDesktopSession | null> {
  const now = new Date(input.now)
  // Every desktop request runs this lookup: typed parameters send it in one round trip.
  const typed = statementParameters(database)
  const [row] = await database
    .select({ session: desktopSessions })
    .from(desktopSessions)
    .innerJoin(users, eq(desktopSessions.userId, users.id))
    .where(
      and(
        eq(desktopSessions.sessionId, typed.uuid(input.sessionId)),
        eq(desktopSessions.credentialDigest, typed.text(input.credentialDigest)),
        isNull(desktopSessions.revokedAt),
        gt(desktopSessions.expiresAt, typed.timestamptz(now)),
        eq(users.isTemporary, typed.boolean(false)),
        isNull(users.disabledAt)
      )
    )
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
