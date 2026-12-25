import 'server-only'

import { createAuthServerAdapter } from '@adea-ai/auth/server'
import { Effect } from 'effect'
import { entryAccessResult } from '../lib/entry-access-policy.ts'
import { createStartRequestContext } from './auth-request-context'
import { createGateRequestContext, gateScope } from './gate-request-context'
import { emailAllowlistConfiguredIn, isAllowedEmailIn } from './allowed-emails'
import type { RuntimeEnvironment } from './effect/runtime-config'

/**
 * What the entry decision reads from outside the module (adea#284 C1). The Worker entry and the
 * route provide it; the module reads no environment and no binding of its own.
 */
export type EntryAccessDependencies = Readonly<{
  environment: RuntimeEnvironment
  /** The auth connection string for this request, or undefined for the local fixture. */
  authConnectionString: () => string | undefined
}>

/**
 * `unavailable`: the session could not be read, which says nothing about whether the person is
 * signed in. They are not let in, and not sent to sign in either: the page is tried again.
 */
export type EntryAccess = 'allowed' | 'sign-in' | 'denied' | 'unavailable'

/**
 * Reads the account-allowlist decision for the current request.
 *
 * Called both from the Worker entry (before Start's request storage exists) and
 * from route handlers (inside it), so the auth request context is chosen
 * from whichever scope is active. Reading the session through the wrong context
 * would see no cookie and fail every signed-in visitor closed.
 */
export function readWorkspaceEntryAccessEffect(
  dependencies: EntryAccessDependencies,
  resolveEmail: () => Promise<string | null | undefined> = () => readSessionEmail(dependencies)
): Effect.Effect<EntryAccess> {
  return Effect.suspend(() =>
    entryAccessEffect(emailAllowlistConfiguredIn(dependencies.environment), resolveEmail, (email) =>
      isAllowedEmailIn(email, dependencies.environment)
    )
  )
}

/** Remote pages always require a session, even without an allowlist. */
export function readRemoteEntryAccessEffect(
  dependencies: EntryAccessDependencies,
  resolveEmail: () => Promise<string | null | undefined> = () => readSessionEmail(dependencies)
): Effect.Effect<EntryAccess> {
  return Effect.suspend(() => {
    const allowlisted = emailAllowlistConfiguredIn(dependencies.environment)
    return entryAccessEffect(
      true,
      resolveEmail,
      (email) => !allowlisted || isAllowedEmailIn(email, dependencies.environment)
    )
  })
}

function entryAccessEffect(
  configured: boolean,
  resolveEmail: () => Promise<string | null | undefined>,
  isAllowed: (email: string) => boolean
): Effect.Effect<EntryAccess> {
  if (!configured) return Effect.succeed('allowed')
  return Effect.tryPromise({ try: resolveEmail, catch: (error) => error }).pipe(
    Effect.map((email): EntryAccess => entryAccessResult(email, isAllowed)),
    Effect.catch((error) =>
      Effect.sync((): EntryAccess => {
        console.error(
          JSON.stringify({
            event: 'entry_session_unavailable',
            message: error instanceof Error ? error.message : 'unknown error',
          })
        )
        return 'unavailable'
      })
    )
  )
}

async function readSessionEmail(dependencies: EntryAccessDependencies) {
  // The request's service is shared with the route that resolves the principal, so a gated
  // document load opens one pooler connection instead of one per call site. Imported here so
  // this module's graph stays as it was.
  const { requestAuthService } = await import('./auth-service')
  const session = await createAuthServerAdapter(
    gateScope() ? createGateRequestContext : createStartRequestContext,
    dependencies.environment,
    {
      service: requestAuthService(dependencies.environment, dependencies.authConnectionString()),
      databaseConnectionString: dependencies.authConnectionString(),
    }
  ).getSession()
  return session?.profile.email
}
