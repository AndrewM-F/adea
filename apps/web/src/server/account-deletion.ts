import 'server-only'

import type { AccountDeletionHook } from '@adea-ai/auth/server'
import { AccountDeletionRefusedError, deleteAccountForAuthIdentity } from '@adea-ai/db'

import type { AgentHqDatabase } from '@adea-ai/db'

/**
 * The application side of self-service account deletion (adea-ai/adea#1561). Better Auth calls it
 * after it has checked the password and before it deletes its own user, sessions and credentials.
 * The rule for owned workspaces is documented on `deleteAccountForAuthIdentity`: refuse rather
 * than orphan. A refusal changes nothing on either side.
 *
 * The application rows are taken back first, in their own transaction. If Better Auth then fails
 * to delete its user, the account is already disabled for Adea (no principal resolves), and the
 * person can submit again: the application side reports `alreadyDeleted` and Better Auth finishes.
 */
export function applicationAccountDeletion(
  /** The request's database, read when the hook runs inside the request scope. */
  database: () => AgentHqDatabase
): AccountDeletionHook {
  return async ({ subject }) => {
    try {
      await deleteAccountForAuthIdentity(database(), { provider: 'better-auth', subject })
      return null
    } catch (error) {
      if (!(error instanceof AccountDeletionRefusedError)) throw error
      return {
        code: error.reason === 'owns_workspaces' ? 'OWNS_WORKSPACES' : 'PERSONAL_WORKSPACE_SHARED',
        message: error.message,
      }
    }
  }
}
