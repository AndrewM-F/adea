import 'server-only'

import {
  consumeDesktopAuthorizationCode,
  createUserWithAuthIdentity,
  createDesktopSessionRecord,
  findUserPrincipalsByAuthIdentity,
  inspectDesktopSessionRecord,
  revokeDesktopSessionRecord,
  revokeDesktopSessionsForAuthIdentity,
  resolveDesktopSessionRecord,
  rotateDesktopSessionRecord,
  saveDesktopAuthorizationCode,
  setUserDisplayNameIfMissing,
} from '@adea-ai/db'
import {
  createDesktopAuthorizationCodeBroker,
  createDesktopSessionService,
  desktopCorsHeaders,
  DesktopSessionRefusedError,
  parseDesktopExchangeRequest,
  parseDesktopRefreshRetryKey,
  parseDesktopSessionRequest,
  type DesktopAuthorizationCodeStore,
  type DesktopSessionStore,
  type PasswordResetHook,
} from '@adea-ai/auth/server'

import type {
  AgentHqDatabase,
  DesktopSessionLookup,
  PrincipalWorkspaceAccess,
  StoredDesktopSession,
} from '@adea-ai/db'

import { allowedEmailsIn } from './allowed-emails'
import { provideRequestDatabase } from './database'
import { desktopTrustedOrigins } from './desktop-workspace'
import { runWriteRequest } from './effect/boundary'
import { settledStep } from './effect/promise-boundary'
import { requestDatabaseOpener } from './effect/database'
import { RuntimeConfig, type RuntimeEnvironment } from './effect/runtime-config'
import { Effect } from 'effect'

import { forgetRelayAccess } from './relay-access-cache'

export { desktopTrustedOrigins } from './desktop-workspace'

/**
 * What the desktop auth handlers read from outside (adea#284 C1, #285 C2): the request's database,
 * opened on first use, and the environment of the request's `RuntimeConfig`. The module opens no
 * connection and reads no process environment of its own.
 */
export type DesktopAuthPorts = Readonly<{
  database: () => AgentHqDatabase
  environment: RuntimeEnvironment
}>

/**
 * Runs one desktop auth handler through the request boundary with its ports. It is a write path (a
 * session or a code is stored), so a client that goes away does not interrupt it.
 */
export function runDesktopAuthRequest(
  request: Request,
  handle: (ports: DesktopAuthPorts) => Promise<Response> | Response
): Promise<Response> {
  return runDesktopAuthEffectRequest(request, (ports) => Effect.promise(async () => handle(ports)))
}

export function runDesktopAuthEffectRequest(
  request: Request,
  handle: (ports: DesktopAuthPorts) => Effect.Effect<Response>
): Promise<Response> {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const database = yield* requestDatabaseOpener
        const { environment } = yield* RuntimeConfig
        return yield* handle({ database, environment })
      })
    ),
    { request, mapping: (error: never): Response => error }
  )
}

function codeStore(database: AgentHqDatabase): DesktopAuthorizationCodeStore {
  return {
    consume: (codeDigest) => consumeDesktopAuthorizationCode(database, codeDigest),
    save: (record) => saveDesktopAuthorizationCode(database, record),
  }
}

/**
 * A route's own desktop session lookup (adea#292): it resolves the session under the same condition
 * as `resolveDesktopSessionRecord` (`liveDesktopSessionCondition`) and may read the route's data in
 * the same statement. It runs only inside the session service, after the credential is parsed and
 * digested, and only for the request it was made for.
 */
export type DesktopSessionRead = (
  database: AgentHqDatabase,
  lookup: DesktopSessionLookup,
  /** The account allowlist, or null: a session it refuses must leave no record of a grant. */
  allowedEmails: readonly string[] | null
) => Promise<StoredDesktopSession | null>

type SessionLookupRead = (
  database: AgentHqDatabase,
  lookup: DesktopSessionLookup
) => Promise<StoredDesktopSession | null>

function sessionStore(database: AgentHqDatabase, read?: SessionLookupRead): DesktopSessionStore {
  return {
    create: (record) => createDesktopSessionRecord(database, record),
    revoke: (input) => revokeDesktopSessionRecord(database, input),
    resolve: (input) =>
      read ? read(database, input) : resolveDesktopSessionRecord(database, input),
    rotate: (input) => rotateDesktopSessionRecord(database, input),
    inspect: (sessionId) => inspectDesktopSessionRecord(database, sessionId),
  }
}

/** The desktop session service over `database`, the request's client. */
export function desktopSessionService(
  database: AgentHqDatabase,
  read?: SessionLookupRead,
  retrySecret?: string
) {
  return createDesktopSessionService({
    store: sessionStore(database, read),
    ...(retrySecret && retrySecret.length >= 32 ? { retrySecret } : {}),
  })
}

export async function resolveDesktopSessionPrincipal(
  request: Request,
  database: AgentHqDatabase,
  environment: RuntimeEnvironment,
  read?: DesktopSessionRead
) {
  const credential = parseDesktopSessionRequest(request, desktopTrustedOrigins(environment))
  const allowedEmails = allowedEmailsIn(environment)
  const principal = await desktopSessionService(
    database,
    read && ((db, lookup) => read(db, lookup, allowedEmails))
  ).resolve(credential)
  return principal
    ? Object.freeze({
        email: principal.email,
        kind: 'user' as const,
        userId: principal.userId,
      })
    : null
}

export function desktopAuthorizationBroker(database: AgentHqDatabase) {
  const sessions = desktopSessionService(database)
  return createDesktopAuthorizationCodeBroker({
    issueSession: sessions.issue,
    store: codeStore(database),
  })
}

export function desktopPrincipalMapping(
  database: () => AgentHqDatabase,
  /** Reads the user's membership of a workspace in the same statement as the identity. */
  access?: PrincipalWorkspaceAccess
) {
  // Users the lookup found with a display name already stored. Every
  // authenticated request resolves its principal, and the backfill below was
  // an UPDATE round trip on each one even though it almost never matches a row.
  const named = new Set<string>()
  return {
    findUserPrincipals: (identity: Readonly<{ provider: string; subject: string }>) =>
      findUserPrincipalsByAuthIdentity(database(), identity, {
        ...(access ? { access } : {}),
        onNamed: (userId) => named.add(userId),
      }),
    provision: (input: Parameters<typeof createUserWithAuthIdentity>[1]) =>
      createUserWithAuthIdentity(database(), input),
    setDisplayNameIfMissing: async (input: Readonly<{ displayName: string; userId: string }>) => {
      if (named.has(input.userId)) return
      await setUserDisplayNameIfMissing(database(), input)
    },
  }
}

/** Signs every desktop out of an account whose password was reset, as the reset page says. */
export function applicationPasswordReset(database: () => AgentHqDatabase): PasswordResetHook {
  return async ({ subject }) => {
    const ended = await revokeDesktopSessionsForAuthIdentity(database(), {
      provider: 'better-auth',
      subject,
    })
    for (const sessionId of ended) forgetRelayAccess(sessionId)
  }
}

export function desktopCorsPreflight(request: Request, environment: RuntimeEnvironment) {
  const origin = request.headers.get('origin') ?? ''
  if (!desktopTrustedOrigins(environment).includes(origin)) {
    return Response.json({ error: 'Forbidden' }, { status: 403 })
  }
  return new Response(null, {
    status: 204,
    headers: {
      'access-control-allow-headers': 'Authorization, Content-Type, X-Adea-Desktop-Session',
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-origin': origin,
      'access-control-max-age': '600',
      vary: 'Origin',
    },
  })
}

export function desktopExchangeResponseEffect(
  request: Request,
  ports: DesktopAuthPorts
): Effect.Effect<Response> {
  return Effect.suspend(() => {
    const origin = request.headers.get('origin') ?? ''
    const trustedOrigins = desktopTrustedOrigins(ports.environment)
    return Effect.gen(function* () {
      const exchange = yield* Effect.promise(() =>
        parseDesktopExchangeRequest(request, trustedOrigins)
      )
      const session = yield* settledStep(() =>
        desktopAuthorizationBroker(ports.database()).exchange(exchange)
      )
      return Response.json(session, { headers: desktopCorsHeaders(origin, trustedOrigins) })
    }).pipe(
      Effect.catchDefect(() =>
        Effect.sync(() =>
          Response.json(
            { error: 'Desktop authorization exchange failed' },
            { headers: desktopCorsHeaders(origin, trustedOrigins), status: 400 }
          )
        )
      )
    )
  })
}

/**
 * Answers 401 only when the session itself is refused (malformed, unknown, revoked, expired,
 * superseded or from an untrusted origin), with the refusal's `reason`: the desktop signs out on a
 * definitive one and says why. Any other failure, such as a database outage, answers 503, which the
 * desktop keeps its session through and retries. A successful rotation retires the previous
 * credential, including when the client did not receive the response; for five minutes the device
 * that asked, and names its retry key, gets the same response again.
 */
export async function desktopSessionResponse(
  request: Request,
  action: 'logout' | 'refresh' | 'revoke',
  ports: DesktopAuthPorts
) {
  const origin = request.headers.get('origin') ?? ''
  const trustedOrigins = desktopTrustedOrigins(ports.environment)
  let sessionId: string | undefined
  try {
    const credential = parseDesktopSessionRequest(request, trustedOrigins)
    // A relay read this isolate kept for the session ends with it (relay-access-cache.ts); it is
    // dropped again once the action settles, in case a read kept it meanwhile.
    sessionId = credential.sessionId
    forgetRelayAccess(sessionId)
    const service = desktopSessionService(
      ports.database(),
      undefined,
      ports.environment.AUTH_SECRET
    )
    if (action === 'refresh') {
      const session = await service.refresh(credential, parseDesktopRefreshRetryKey(request))
      return Response.json(session, { headers: desktopCorsHeaders(origin, trustedOrigins) })
    }
    await service[action](credential)
    return new Response(null, {
      headers: desktopCorsHeaders(origin, trustedOrigins),
      status: 204,
    })
  } catch (error) {
    const refused = error instanceof DesktopSessionRefusedError
    return Response.json(
      refused
        ? { error: 'Desktop session is unavailable', reason: error.reason }
        : { error: 'Desktop session service is unavailable' },
      { headers: desktopCorsHeaders(origin, trustedOrigins), status: refused ? 401 : 503 }
    )
  } finally {
    forgetRelayAccess(sessionId)
  }
}
