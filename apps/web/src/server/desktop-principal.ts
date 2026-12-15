import { Cause, Effect, Exit } from 'effect'
import { effectFailure, runEffectPromise, settledStep } from './effect/promise-boundary'
import {
  resolveAuthenticatedPrincipal,
  type AuthIdentityMapping,
  type AuthResult,
} from '@adea-ai/auth'
type DesktopPrincipalProvisioning = AuthIdentityMapping &
  Readonly<{
    provision(input: {
      identity: AuthResult['identity']
      profile?: Readonly<{
        displayName?: string
      }>
    }): Promise<unknown>
    setDisplayNameIfMissing(
      input: Readonly<{
        displayName: string
        userId: string
      }>
    ): Promise<void>
  }>
function accountLabel(authentication: AuthResult) {
  return (authentication.profile.displayName || authentication.profile.email)?.trim() || null
}
export function resolveOrProvisionDesktopPrincipalEffect(
  authentication: AuthResult,
  provisioning: DesktopPrincipalProvisioning,
  /**
   * Re-checks the account against the durable session before a new principal is provisioned. The
   * session read may come from Better Auth's cookie cache, which can outlive a deleted account by
   * a few minutes; provisioning from it would recreate that account's principal.
   */
  confirmFresh: () => Promise<boolean> = async () => true
) {
  return Effect.gen(function* () {
    const displayName = accountLabel(authentication)
    const existing = yield* settledStep(async () =>
      resolveAuthenticatedPrincipal(authentication, provisioning)
    )
    if (existing) {
      if (displayName) {
        yield* settledStep(async () =>
          provisioning
            .setDisplayNameIfMissing({ displayName, userId: existing.userId })
            .catch(() => undefined)
        )
      }
      return existing
    }
    if (!(yield* settledStep(async () => confirmFresh()))) return null
    const attempt = yield* Effect.exit(
      settledStep(async () =>
        provisioning.provision({
          identity: authentication.identity,
          ...(displayName
            ? {
                profile: {
                  displayName,
                },
              }
            : {}),
        })
      )
    )
    if (Exit.isFailure(attempt)) {
      if (Cause.hasInterrupts(attempt.cause)) return yield* Effect.failCause(attempt.cause)
      const error = effectFailure(attempt.cause)
      const concurrentWinner = yield* settledStep(async () =>
        resolveAuthenticatedPrincipal(authentication, provisioning)
      )
      if (concurrentWinner) {
        if (displayName) {
          yield* settledStep(async () =>
            provisioning
              .setDisplayNameIfMissing({
                displayName,
                userId: concurrentWinner.userId,
              })
              .catch(() => undefined)
          )
        }
        return concurrentWinner
      }
      throw error
    }
    return yield* settledStep(async () =>
      resolveAuthenticatedPrincipal(authentication, provisioning)
    )
  })
}

export function resolveOrProvisionDesktopPrincipal(
  ...args: Parameters<typeof resolveOrProvisionDesktopPrincipalEffect>
) {
  return runEffectPromise(resolveOrProvisionDesktopPrincipalEffect(...args))
}
