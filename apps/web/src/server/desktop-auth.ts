import 'server-only'

import {
  consumeDesktopAuthorizationCode,
  createUserWithAuthIdentity,
  createDesktopSessionRecord,
  findUserPrincipalsByAuthIdentity,
  revokeDesktopSessionRecord,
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
  parseDesktopSessionRequest,
  type DesktopAuthorizationCodeStore,
  type DesktopSessionStore,
} from '@adea-ai/auth/server'

import type { AgentHqDatabase } from '@adea-ai/db'

import { provideRequestDatabase } from './database'
import { desktopTrustedOrigins } from './desktop-workspace'
import { runWriteRequest } from './effect/boundary'
import { requestDatabaseOpener } from './effect/database'
import { RuntimeConfig, type RuntimeEnvironment } from './effect/runtime-config'
import { Effect } from 'effect'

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
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const database = yield* requestDatabaseOpener
        const { environment } = yield* RuntimeConfig
        return yield* Effect.promise(async () => handle({ database, environment }))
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

function sessionStore(database: AgentHqDatabase): DesktopSessionStore {
  return {
    create: (record) => createDesktopSessionRecord(database, record),
    revoke: (input) => revokeDesktopSessionRecord(database, input),
    resolve: (input) => resolveDesktopSessionRecord(database, input),
    rotate: (input) => rotateDesktopSessionRecord(database, input),
  }
}

/** The desktop session service over `database`, the request's client. */
export function desktopSessionService(database: AgentHqDatabase) {
  return createDesktopSessionService({ store: sessionStore(database) })
}

export async function resolveDesktopSessionPrincipal(
  request: Request,
  database: AgentHqDatabase,
  environment: RuntimeEnvironment
) {
  const credential = parseDesktopSessionRequest(request, desktopTrustedOrigins(environment))
  const principal = await desktopSessionService(database).resolve(credential)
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

export function desktopPrincipalMapping(database: () => AgentHqDatabase) {
  // Users the lookup found with a display name already stored. Every
  // authenticated request resolves its principal, and the backfill below was
  // an UPDATE round trip on each one even though it almost never matches a row.
  const named = new Set<string>()
  return {
    findUserPrincipals: (identity: Readonly<{ provider: string; subject: string }>) =>
      findUserPrincipalsByAuthIdentity(database(), identity, {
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

export async function desktopExchangeResponse(request: Request, ports: DesktopAuthPorts) {
  const origin = request.headers.get('origin') ?? ''
  const trustedOrigins = desktopTrustedOrigins(ports.environment)
  try {
    const exchange = await parseDesktopExchangeRequest(request, trustedOrigins)
    const session = await desktopAuthorizationBroker(ports.database()).exchange(exchange)
    return Response.json(session, { headers: desktopCorsHeaders(origin, trustedOrigins) })
  } catch {
    return Response.json(
      { error: 'Desktop authorization exchange failed' },
      { headers: desktopCorsHeaders(origin, trustedOrigins), status: 400 }
    )
  }
}

/**
 * Answers 401 only when the session itself is refused (malformed, unknown, revoked, expired or from
 * an untrusted origin): the desktop treats that as signed out. Any other failure, such as a
 * database outage, answers 503, which the desktop keeps its session through and retries.
 */
export async function desktopSessionResponse(
  request: Request,
  action: 'logout' | 'refresh' | 'revoke',
  ports: DesktopAuthPorts
) {
  const origin = request.headers.get('origin') ?? ''
  const trustedOrigins = desktopTrustedOrigins(ports.environment)
  try {
    const credential = parseDesktopSessionRequest(request, trustedOrigins)
    const service = desktopSessionService(ports.database())
    if (action === 'refresh') {
      const session = await service.refresh(credential)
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
      {
        error: refused
          ? 'Desktop session is unavailable'
          : 'Desktop session service is unavailable',
      },
      { headers: desktopCorsHeaders(origin, trustedOrigins), status: refused ? 401 : 503 }
    )
  }
}
