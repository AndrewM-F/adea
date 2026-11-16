import { isUserPrincipalRef, type PrincipalRef, type UserPrincipalRef } from '@adea-ai/types'

import type { AuthResult } from './session'

export interface AuthIdentityMapping {
  findUserPrincipals(identity: AuthResult['identity']): Promise<readonly PrincipalRef[]>
}

/**
 * The identity mapping could not be read (its store failed). It says nothing about the caller, so
 * it must not read as "no principal": a caller answers 503, not 401. The cause stays on `cause`
 * and never in the message.
 */
export class AuthPrincipalUnavailableError extends Error {
  constructor(options?: ErrorOptions) {
    super('The account principal could not be resolved', options)
    this.name = 'AuthPrincipalUnavailableError'
  }
}

/**
 * The one user principal an authenticated session maps to, or null when it maps to none, several
 * or a non-user principal. A mapping that fails throws `AuthPrincipalUnavailableError`.
 */
export async function resolveAuthenticatedPrincipal(
  authentication: AuthResult | null,
  mapping: AuthIdentityMapping
): Promise<UserPrincipalRef | null> {
  if (!authentication) return null

  let principals: readonly PrincipalRef[]
  try {
    principals = await mapping.findUserPrincipals(authentication.identity)
  } catch (error) {
    throw new AuthPrincipalUnavailableError({ cause: error })
  }
  if (principals.length !== 1 || !isUserPrincipalRef(principals[0])) return null
  return principals[0]
}
