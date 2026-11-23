import 'server-only'

import { createAuthServerAdapter } from '@adea-ai/auth/server'
import { evaluateEntryAccess } from '../lib/entry-access-policy.mjs'
import { createStartRequestContext } from './auth-request-context'
import { createGateRequestContext, gateScope } from './gate-request-context'
import { emailAllowlistConfiguredIn, isAllowedEmailIn } from './allowed-emails'
import type { RuntimeEnvironment } from './effect/runtime-config'
import { registerRequestCleanup } from './request-scope'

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
 * Reads the account-allowlist decision for the current request.
 *
 * Called both from the Worker entry (before Start's request storage exists) and
 * from route handlers (inside it), so the auth request context is chosen
 * from whichever scope is active. Reading the session through the wrong context
 * would see no cookie and fail every signed-in visitor closed.
 */
export function readWorkspaceEntryAccess(dependencies: EntryAccessDependencies) {
  const { environment } = dependencies
  return evaluateEntryAccess({
    configured: emailAllowlistConfiguredIn(environment),
    resolveEmail: () => readSessionEmail(dependencies),
    isAllowed: (email) => isAllowedEmailIn(email, environment),
  })
}

/**
 * The remote access pages always need a signed-in account, allowlist or not: they show the
 * account's own machines. The allowlist, when configured, still decides who gets in.
 */
export function readRemoteEntryAccess(dependencies: EntryAccessDependencies) {
  const { environment } = dependencies
  const allowlisted = emailAllowlistConfiguredIn(environment)
  return evaluateEntryAccess({
    configured: true,
    resolveEmail: () => readSessionEmail(dependencies),
    isAllowed: (email) => !allowlisted || isAllowedEmailIn(email, environment),
  })
}

async function readSessionEmail(dependencies: EntryAccessDependencies) {
  const session = await createAuthServerAdapter(
    gateScope() ? createGateRequestContext : createStartRequestContext,
    undefined,
    {
      registerCleanup: registerRequestCleanup,
      databaseConnectionString: dependencies.authConnectionString(),
    }
  ).getSession()
  return session?.profile.email
}
