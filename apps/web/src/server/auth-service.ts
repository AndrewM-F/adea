import 'server-only'

import {
  createBetterAuthContextAdapter,
  createBetterAuthService,
  hasSessionEnded,
} from '@adea-ai/auth/server'

import type { RuntimeEnvironment } from './effect/runtime-config'
import { registerRequestCleanup, requestScopedValue } from './request-scope'

const requestAuthServiceKey = Symbol('authService')

/**
 * A page or API read that finds the session expired deletes it, just as signing out does, so its
 * phone or browser stops being notified here too. Loaded only then: most reads end no session.
 */
export async function endReadSession(sessionId: string): Promise<void> {
  const [{ endSessionPush }, { applicationDatabase }] = await Promise.all([
    import('./push/session-ended'),
    import('./database'),
  ])
  await endSessionPush(applicationDatabase)(sessionId)
}

/**
 * The request's self-hosted Better Auth service, built once per request.
 *
 * Building one is not free: the configuration is re-read and re-validated, the pooler
 * connection is opened, and the `betterAuth()` router is rebuilt before the session row is
 * even read. A gated page view used to pay that twice — the entry gate and the route each
 * built their own — so the service lives in the request scope, exactly as the application
 * database does (`database.ts`), and never crosses a request boundary.
 *
 * The connection string comes from the request's environment, so a second call with the same
 * value is the same service. Outside a request scope (tests, scripts) each call builds its
 * own, as before.
 */
export function requestAuthService(
  environment: RuntimeEnvironment,
  connectionString: string | undefined
) {
  return requestScopedValue(requestAuthServiceKey, () => {
    const service = createBetterAuthService(
      environment,
      undefined,
      connectionString,
      undefined,
      undefined,
      endReadSession
    )
    registerRequestCleanup(service.close)
    return service
  })
}

/** The request's auth adapter, over {@link requestAuthService}, for the given request context. */
export function requestAuthAdapter(
  context: Parameters<typeof createBetterAuthContextAdapter>[1],
  environment: RuntimeEnvironment,
  connectionString: string | undefined
) {
  return createBetterAuthContextAdapter(
    requestAuthService(environment, connectionString).auth,
    context
  )
}

/** Whether the browser's or phone app's own sign-in is over; false when nobody could say. */
export const accountSessionEnded = (
  request: Request,
  environment: RuntimeEnvironment,
  connectionString: string | undefined
): Promise<boolean> =>
  hasSessionEnded(requestAuthService(environment, connectionString).auth, request.headers)
