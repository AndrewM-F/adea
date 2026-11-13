import { authDatabaseConnectionForRequest } from './auth-database'
import 'server-only'

import { createAuthServerAdapter } from '@adea-ai/auth/server'
import { evaluateEntryAccess } from '../lib/entry-access-policy.mjs'
import { createStartRequestContext } from './auth-request-context'
import { createGateRequestContext, gateScope } from './gate-request-context'
import { emailAllowlistConfigured, isAllowedEmail } from './allowed-emails'
import { registerRequestCleanup } from './request-scope'

/**
 * Reads the account-allowlist decision for the current request.
 *
 * Called both from the Worker entry (before Start's request storage exists) and
 * from route handlers (inside it), so the auth request context is chosen
 * from whichever scope is active. Reading the session through the wrong context
 * would see no cookie and fail every signed-in visitor closed.
 */
export function readWorkspaceEntryAccess() {
  return evaluateEntryAccess({
    configured: emailAllowlistConfigured(),
    resolveEmail: readSessionEmail,
    isAllowed: isAllowedEmail,
  })
}

/**
 * The remote access pages always need a signed-in account, allowlist or not: they show the
 * account's own machines. The allowlist, when configured, still decides who gets in.
 */
export function readRemoteEntryAccess() {
  const allowlisted = emailAllowlistConfigured()
  return evaluateEntryAccess({
    configured: true,
    resolveEmail: readSessionEmail,
    isAllowed: (email) => !allowlisted || isAllowedEmail(email),
  })
}

async function readSessionEmail() {
  const session = await createAuthServerAdapter(
    gateScope() ? createGateRequestContext : createStartRequestContext,
    undefined,
    {
      registerCleanup: registerRequestCleanup,
      databaseConnectionString: authDatabaseConnectionForRequest(),
    }
  ).getSession()
  return session?.profile.email
}
