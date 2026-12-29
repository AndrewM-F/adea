import 'server-only'

import type { AuthAdapter } from './adapter'
import {
  createBetterAuthContextAdapter,
  createBetterAuthServer,
  createPostgresAuthDatabase,
  handleBetterAuthRequest,
  type AuthRequestContextFactory,
  type BetterAuthInstance,
} from './better-auth-server'
import type {
  AccountDeletionHook,
  PasswordHasher,
  PasswordResetHook,
  SessionEndedHook,
} from './better-auth-options'
import { readBetterAuthConfig, type AuthEnvironment, type BetterAuthConfig } from './config'
import { AUTH_ERROR_CODES } from './errors'
import {
  createUnconfiguredDelivery,
  trackAuthDeliveryFailures,
  type AuthDelivery,
  type AuthDeliveryKind,
} from './delivery'

type RouteMethod = 'DELETE' | 'GET' | 'PATCH' | 'POST' | 'PUT'

/**
 * A self-hosted Better Auth service plus the teardown that releases its
 * database connection.
 */
export type BetterAuthService = Readonly<{
  auth: BetterAuthInstance
  close(): Promise<void>
  config: BetterAuthConfig
}>

export type AuthServiceConsumer = Readonly<{
  /** The header in which the host writes the caller's address (`createBetterAuthOptions`). */
  clientAddressHeader?: string
  /**
   * A service the caller already built and owns for this request. Supplying it shares one
   * construction (and one pooler connection) between every call site in the request; the
   * caller that supplies it is the one that registers its teardown.
   */
  service?: BetterAuthService
  /**
   * Registers the service teardown with the caller's request scope so a Worker
   * releases its database socket when the request ends. Without it the caller
   * owns `close()`. Not called when `service` was supplied.
   */
  registerCleanup?: (close: () => Promise<void>) => void
  /**
   * The verification and password-reset transport for this request. Omitted, the
   * service uses the fail-closed default, which rejects every message.
   */
  delivery?: AuthDelivery
  /** Trusted platform pooler connection supplied by the hosting adapter. */
  databaseConnectionString?: string
  /**
   * Takes back the application side of an account the person deletes. Omitted, the service
   * keeps account deletion switched off.
   */
  accountDeletion?: AccountDeletionHook
  /** Where password hashing runs. Omitted, in process (`createBetterAuthOptions`). */
  passwordHasher?: PasswordHasher
  /** Told of each session that ended in this request. */
  sessionEnded?: SessionEndedHook
  /** Ends the application's own sign-ins of an account whose password was reset. */
  passwordReset?: PasswordResetHook
}>

/**
 * Builds a fresh, request-owned self-hosted Better Auth service for the
 * configured Railway PostgreSQL instance. Nothing is cached at module scope: a
 * Cloudflare Worker isolate serves many requests, and a process-global
 * connection would leak one request's socket into another. The caller closes
 * the returned service (or registers `close` with its request scope).
 */
export function createBetterAuthService(
  environment: AuthEnvironment = process.env,
  delivery: AuthDelivery = createUnconfiguredDelivery(),
  databaseConnectionString?: string,
  accountDeletion?: AccountDeletionHook,
  passwordHasher?: PasswordHasher,
  sessionEnded?: SessionEndedHook,
  passwordReset?: PasswordResetHook,
  clientAddressHeader?: string
): BetterAuthService {
  const settings = readBetterAuthConfig(environment)
  // Validate canonical configuration even when the hosting adapter supplies a
  // request-owned Hyperdrive connection. Hyperdrive verifies origin TLS.
  const database = createPostgresAuthDatabase(databaseConnectionString ?? settings.databaseUrl)
  return {
    auth: createBetterAuthServer({
      ...(accountDeletion ? { accountDeletion } : {}),
      config: settings,
      database: database.database,
      delivery,
      ...(passwordHasher ? { passwordHasher } : {}),
      ...(sessionEnded ? { sessionEnded } : {}),
      ...(passwordReset ? { passwordReset } : {}),
      ...(clientAddressHeader ? { clientAddressHeader } : {}),
    }),
    close: database.close,
    config: settings,
  }
}

/**
 * The server-side auth adapter the application calls. The implementation uses
 * the self-hosted Better Auth service. Pass a
 * `consumer.registerCleanup` (for example the app's `registerRequestCleanup`)
 * so the request-owned connection is released with the request.
 */
export function createAuthServerAdapter(
  context: AuthRequestContextFactory,
  environment: AuthEnvironment = process.env,
  consumer: AuthServiceConsumer = {}
): AuthAdapter {
  const service =
    consumer.service ??
    createBetterAuthService(
      environment,
      consumer.delivery,
      consumer.databaseConnectionString,
      undefined,
      consumer.passwordHasher,
      consumer.sessionEnded
    )
  // A supplied service belongs to whoever built it: registering its teardown here would close
  // the shared connection out from under the other call sites in the request.
  if (!consumer.service) consumer.registerCleanup?.(service.close)
  return createBetterAuthContextAdapter(service.auth, context)
}

export async function handleAuthRequest(
  method: RouteMethod,
  request: Request,
  _path?: string,
  environment: AuthEnvironment = process.env,
  consumer: AuthServiceConsumer = {}
): Promise<Response> {
  const tracked = trackAuthDeliveryFailures(consumer.delivery ?? createUnconfiguredDelivery())
  const service = createBetterAuthService(
    environment,
    tracked.delivery,
    consumer.databaseConnectionString,
    consumer.accountDeletion,
    consumer.passwordHasher,
    consumer.sessionEnded,
    consumer.passwordReset,
    consumer.clientAddressHeader
  )
  try {
    const response = await handleBetterAuthRequest(service.auth, method, request, service.config)
    return deliveryFailureResponse(request, response, tracked.failure()) ?? response
  } finally {
    await service.close()
  }
}

// The endpoints whose whole job is to send one email. Anywhere else (sign-up, sign-in) the
// account outcome stands and the person can ask for the email again from the form.
const EMAIL_ONLY_PATHS = ['/send-verification-email', '/request-password-reset']

/**
 * When a send-only endpoint's email could not be handed to the transport, Better Auth either
 * answers `{status:true}` (password reset sends in the background and swallows the error) or a
 * bare 500. Neither tells the person to try again, so both become one retryable 503 with a stable
 * code and no provider detail. An unknown or already-verified address never reaches the
 * transport and still gets the generic answer.
 */
export function deliveryFailureResponse(
  request: Request,
  response: Response,
  failure: AuthDeliveryKind | null
): Response | null {
  if (!failure) return null
  if (response.status !== 200 && response.status < 500) return null
  const path = new URL(request.url).pathname
  if (!EMAIL_ONLY_PATHS.some((suffix) => path.endsWith(suffix))) return null
  return Response.json(
    {
      code: AUTH_ERROR_CODES.emailDeliveryFailed.toUpperCase(),
      message: 'The email could not be sent. Try again in a few minutes.',
    },
    {
      status: 503,
      headers: {
        'cache-control': 'no-store',
        expires: '0',
        pragma: 'no-cache',
        'retry-after': '60',
      },
    }
  )
}

export { createAuthAdapter, type AuthAdapter } from './adapter'
export { createBetterAuthDriver, type BetterAuthServerApi } from './better-auth-driver'
export {
  createBetterAuthServerAdapter,
  createBetterAuthContextAdapter,
  hasSessionEnded,
  authOriginRefusal,
  deletionBodyRefusal,
  withNoStore,
  type AuthRequestContext,
  type AuthRequestContextFactory,
  type BetterAuthInstance,
} from './better-auth-server'
export { readBetterAuthConfig, type AuthEnvironment, type BetterAuthConfig } from './config'
export {
  AuthDeliveryUnavailableError,
  createRecordingAuthDelivery,
  trackAuthDeliveryFailures,
  createUnconfiguredDelivery,
  type AuthDelivery,
  type AuthDeliveryKind,
  type AuthDeliveryMessage,
} from './delivery'
export { AuthSessionUnavailableError, isAuthSessionUnavailable } from './errors'
export { normalizeProviderSession } from './session'
export {
  assertTrustedOrigin,
  createAuthorizationState,
  verifyAuthorizationState,
  type AuthorizationTransaction,
} from './security'
export {
  createDesktopAuthorizationCodeBroker,
  createDesktopSessionService,
  DesktopSessionRefusedError,
  type DesktopAuthorizationCodeIssue,
  type DesktopAuthorizationCodeRecord,
  type DesktopAuthorizationCodeStore,
  type DesktopSessionCredential,
  type DesktopSessionPrincipal,
  type DesktopSessionRecord,
  type DesktopSessionStore,
} from './desktop-server'
export {
  desktopCorsHeaders,
  parseDesktopAuthorizationRequest,
  parseDesktopExchangeRequest,
  parseDesktopRefreshRetryKey,
  parseDesktopSessionRequest,
} from './desktop-http-server'
export {
  AuthDeliveryFailedError,
  AuthDeliveryRejectedError,
  createServerAuthDelivery,
  type AuthMessageKind,
  type AuthTransportMessage,
  type AuthMessageTransport,
  type ServerAuthDeliveryOptions,
} from './delivery-server'
/** Better Auth's own scrypt pair, for a `PasswordHasher` that runs it elsewhere. */
export { hashPassword, verifyPassword } from 'better-auth/crypto'
export type {
  AccountDeletionHook,
  AccountDeletionRefusalNotice,
  PasswordHasher,
  SessionEndedHook,
  PasswordResetHook,
} from './better-auth-options'
