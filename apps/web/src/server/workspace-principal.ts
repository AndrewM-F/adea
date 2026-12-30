import 'server-only'

import { Effect } from 'effect'
import { runEffectPromise, settledStep } from './effect/promise-boundary'

import type { AuthResult } from '@adea-ai/auth'
import { DesktopSessionRefusedError, isAuthSessionUnavailable } from '@adea-ai/auth/server'
import type { AgentHqDatabase } from '@adea-ai/db'
import {
  claimTemporaryUserSession,
  createTemporaryUserSession,
  resolveDesktopSessionWithMembershipAndScope,
  resolveTemporaryUserSession,
  type PrincipalWorkspaceAccess,
  type PrincipalWorkspaceRead,
} from '@adea-ai/db'
import type { UserPrincipalRef, WorkspacePermission } from '@adea-ai/types'

import { emailAllowlistConfiguredIn, isAllowedEmailIn } from './allowed-emails'
import type { RuntimeEnvironment } from './effect/runtime-config'
import {
  desktopPrincipalMapping,
  resolveDesktopSessionPrincipal,
  type DesktopSessionRead,
} from './desktop-auth'
import { temporaryDatabaseFailure } from './database-failure'
import { withDesktopWorkspaceCors } from './desktop-workspace'
import { resolveOrProvisionDesktopPrincipalEffect } from './desktop-principal'
import { requestAuthAdapter } from './auth-service'
import { RequestAnsweredError } from './request-scope'
import {
  createTemporaryCredential,
  digestTemporaryCredential,
  readTemporaryCredential,
} from './temporary-session'
import { holdWorkspaceAccess, requestWorkspaceId } from './workspace-access-read'

const TEMPORARY_SESSION_LIFETIME_MS = 30 * 24 * 60 * 60 * 1_000

/**
 * What resolving a principal reads from outside the function (adea#284 C1). Each caller provides
 * them at its edge: the Promise callers through `workspace-principal-edge.ts`, the Effect routes
 * through the request's ports. Getters stay lazy, so a failing connection is still read inside the
 * resolver and answered as the 503 it was before, never at the caller.
 */
export type WorkspacePrincipalDependencies = Readonly<{
  /** The request's database client. */
  database: () => AgentHqDatabase
  /** The auth connection string for this request, or undefined for the local fixture. */
  authConnectionString: () => string | undefined
  /** The Worker environment; the account allowlist is read from it. */
  environment: RuntimeEnvironment
  /** Wall-clock time for a new temporary session's expiry. */
  now: () => number
  /** Draws one new guest from the caller's address's budget; asked only when one would be stored. */
  takeGuestCreation: (
    request: Request
  ) => Effect.Effect<Readonly<{ allowed: boolean; retryAfterSeconds: number }>>
}>

export type WorkspacePrincipalResolution = Readonly<{
  clearTemporaryCredential: boolean
  createdCredential?: string
  /**
   * The signed-in account's provider email, used only to match a workspace
   * invitation. Absent for temporary guests and for desktop sessions issued
   * before the email was recorded.
   */
  email?: string | null
  expiresAt?: Date
  principal: UserPrincipalRef
  /** The browser's or phone app's own sign-in; absent for desktop sessions and guests. */
  sessionId?: string
  sessionRotated: boolean
  temporary: boolean
  /**
   * The workspace membership and event check read in the same statement as a cookie principal,
   * when the caller asked for `workspaceEventsAfter` and the path read the membership. Absent for
   * paths that read it separately, such as a claimed guest credential.
   */
  workspaceAccess?: PrincipalWorkspaceRead & Readonly<{ eventsWaiting: boolean }>
}>

/**
 * The session store or database could not say who is asking. It is not a refusal: the answer is
 * 503, so a desktop or browser keeps its session and retries, where a 401 would sign it out.
 * Inside the request boundary it answers the request by itself.
 */
export class WorkspacePrincipalUnavailableError extends RequestAnsweredError {
  constructor(request: Request, options?: ErrorOptions) {
    super(
      withDesktopWorkspaceCors(
        Response.json(
          { code: 'session_unavailable', message: 'Session service is unavailable' },
          { status: 503, headers: { 'cache-control': 'no-store', 'retry-after': '5' } }
        ),
        request
      ),
      'The session service is unavailable',
      options
    )
    this.name = 'WorkspacePrincipalUnavailableError'
  }
}

/**
 * The caller's address has created its budget of new guests for now. No guest was stored: the
 * answer is 429 with Retry-After, and the same call succeeds later. An account and an existing
 * guest are never refused this way.
 */
export class GuestCreationLimitedError extends RequestAnsweredError {
  constructor(request: Request, retryAfterSeconds: number) {
    super(
      withDesktopWorkspaceCors(
        Response.json(
          { code: 'too_many_requests', message: 'Too many requests' },
          {
            status: 429,
            headers: {
              'cache-control': 'no-store',
              'retry-after': String(Math.max(1, Math.ceil(retryAfterSeconds))),
            },
          }
        ),
        request
      ),
      'The address has created its budget of guests'
    )
    this.name = 'GuestCreationLimitedError'
  }
}

/** SQLSTATE classes that describe the server or the way to it (its limits included), never a row. */
const INFRASTRUCTURE_SQLSTATE = /^(?:08|53|57|58)[0-9A-Z]{3}$/

/**
 * Why the principal could not be read, for the Worker's log: the answer is the same 503 whatever
 * the cause. It names the error's class and code. Only an infrastructure error's own message is kept
 * (Hyperdrive reports its own errors as `58000`); any other can quote the statement and its
 * parameters.
 */
export function principalFailureLog(cause: unknown): Readonly<Record<string, string>> {
  let name = 'unknown'
  let failure = cause
  for (let depth = 0; failure instanceof Error && depth < 8; depth += 1) {
    name = failure.name
    const code: unknown = Reflect.get(failure, 'code')
    if (typeof code === 'string' && /^[A-Z0-9_]{2,40}$/.test(code))
      return {
        event: 'principal_unavailable',
        name,
        code,
        ...(INFRASTRUCTURE_SQLSTATE.test(code) ? { message: failure.message.slice(0, 300) } : {}),
      }
    failure = failure.cause
  }
  return { event: 'principal_unavailable', name }
}

/** No account adapter: there is no durable session to confirm against. */
const noFreshSession = async (): Promise<AuthResult | null> => null

/** Whether a fresh session read still names the same account as the (possibly cached) one. */
function sameAccount(cached: AuthResult, fresh: AuthResult | null) {
  return (
    fresh !== null &&
    fresh.identity.provider === cached.identity.provider &&
    fresh.identity.subject === cached.identity.subject
  )
}

/**
 * Who is asking: a principal, or null when the request carries no credential this service accepts
 * (answer 401). A failure to look the credential up throws `WorkspacePrincipalUnavailableError`
 * (answer 503) instead of reading as "no principal". Creating a guest past the address's budget
 * throws `GuestCreationLimitedError` (answer 429).
 */
export function resolveWorkspacePrincipalEffect(
  request: Request,
  options: Readonly<{
    /**
     * The permission the route checks next, when its grant is audited: the grant is then recorded
     * by the statement that reads the principal and the membership.
     */
    auditGrant?: WorkspacePermission
    createTemporary?: boolean
    dependencies?: WorkspacePrincipalDependencies
    desktopSessionRead?: DesktopSessionRead
    /**
     * When set, a cookie principal's membership statement also checks whether the workspace's
     * event log holds an event after this sequence, reported as `workspaceAccess`.
     */
    workspaceEventsAfter?: number
  }> = {}
): Effect.Effect<WorkspacePrincipalResolution | null> {
  return Effect.gen(function* () {
    if (!options.dependencies) {
      throw new WorkspacePrincipalUnavailableError(request, {
        cause: new Error('workspace principal dependencies are not provided'),
      })
    }
    return yield* resolvePrincipalEffect(request, {
      ...options,
      dependencies: options.dependencies,
    })
  }).pipe(
    Effect.catchDefect((error) => {
      if (
        error instanceof WorkspacePrincipalUnavailableError ||
        error instanceof GuestCreationLimitedError
      )
        return Effect.die(error)
      console.error(JSON.stringify(principalFailureLog(error)))
      return Effect.die(new WorkspacePrincipalUnavailableError(request, { cause: error }))
    })
  )
}

function resolvePrincipalEffect(
  request: Request,
  options: Readonly<{
    auditGrant?: WorkspacePermission
    createTemporary?: boolean
    dependencies: WorkspacePrincipalDependencies
    desktopSessionRead?: DesktopSessionRead
    workspaceEventsAfter?: number
  }>
): Effect.Effect<WorkspacePrincipalResolution | null> {
  return Effect.gen(function* () {
    const { dependencies } = options
    const environment = dependencies.environment
    const allowlisted = emailAllowlistConfiguredIn(environment)
    const allowed = (email: string | null | undefined) => isAllowedEmailIn(email, environment)
    const database = dependencies.database()
    // A route under a workspace checks this principal's membership of it next: the principal's own
    // lookup reads it too, and `workspace-access-read.ts` hands it to that one check.
    const workspaceId = requestWorkspaceId(request)
    const { auditGrant, workspaceEventsAfter } = options
    const reads = new Map<string, PrincipalWorkspaceRead>()
    let workspaceAccess: (PrincipalWorkspaceRead & Readonly<{ eventsWaiting: boolean }>) | undefined
    const access: PrincipalWorkspaceAccess | undefined = workspaceId
      ? {
          ...(auditGrant ? { audit: { permission: auditGrant } } : {}),
          ...(workspaceEventsAfter === undefined ? {} : { afterSequence: workspaceEventsAfter }),
          onRead: (userId, read) => reads.set(userId, read),
          workspaceId,
        }
      : undefined
    const withAccess = (principal: UserPrincipalRef): UserPrincipalRef => {
      const read = reads.get(principal.userId)
      if (workspaceId && read) {
        holdWorkspaceAccess(principal, workspaceId, read)
        const eventsWaiting = read.eventsWaiting
        if (workspaceEventsAfter !== undefined && eventsWaiting !== undefined)
          workspaceAccess = Object.freeze({ ...read, eventsWaiting })
      }
      return principal
    }
    if (request.headers.get('authorization')?.startsWith('Desktop ')) {
      return yield* settledStep(() =>
        resolveDesktopSessionPrincipal(
          request,
          database,
          environment,
          options.desktopSessionRead ??
            (workspaceId
              ? async (db, lookup, allowedEmails) => {
                  const read = await resolveDesktopSessionWithMembershipAndScope(
                    db,
                    lookup,
                    workspaceId,
                    auditGrant ? { allowedEmails, permission: auditGrant } : undefined
                  )
                  if (read.session) reads.set(read.session.userId, read.data)
                  return read.session
                }
              : undefined)
        )
      ).pipe(
        Effect.map((principal) => {
          // Tightening the account allowlist also revokes already-issued desktop sessions.
          if (principal && !allowed(principal.email)) return null
          if (!principal) return null
          const resolved = withAccess(
            Object.freeze({ kind: 'user' as const, userId: principal.userId })
          )
          return Object.freeze({
            clearTemporaryCredential: false,
            email: principal.email ?? null,
            principal: resolved,
            sessionRotated: false,
            temporary: false,
            ...(workspaceAccess ? { workspaceAccess } : {}),
          })
        }),
        Effect.catchDefect((error) =>
          error instanceof DesktopSessionRefusedError ? Effect.succeed(null) : Effect.die(error)
        )
      )
    }
    const credential = readTemporaryCredential(request)
    let confirmFresh: () => Promise<AuthResult | null> = noFreshSession
    // Desktop guest proxies drop cookies. Their header-only requests must not open account storage.
    const guestHeaderOnly =
      Boolean(credential) &&
      Boolean(request.headers.get('authorization')) &&
      !request.headers.get('cookie')
    const authentication = guestHeaderOnly
      ? null
      : yield* Effect.gen(function* () {
          // Loading the framework only on the account path keeps server-runtime tooling independent.
          const { createStartRequestContext } = yield* settledStep(
            () => import('./auth-request-context')
          )
          const account = requestAuthAdapter(
            createStartRequestContext,
            environment,
            dependencies.authConnectionString()
          )
          confirmFresh = () => account.refreshSession()
          // Durable session authority ends immediately at sign-out, even while a cookie cache survives.
          return yield* settledStep(() => account.refreshSession())
        }).pipe(
          Effect.catchDefect((error) =>
            // An unread session is not a signed-out one: reading it so would answer 401, or start a
            // signed-in person as a new guest.
            isAuthSessionUnavailable(error) || temporaryDatabaseFailure(error)
              ? Effect.die(error)
              : Effect.succeed(null)
          )
        )

    if (authentication) {
      if (!allowed(authentication.profile.email)) return null
      if (credential && sameAccount(authentication, yield* settledStep(() => confirmFresh()))) {
        const claimed = yield* Effect.gen(function* () {
          const credentialDigest = yield* settledStep(() => digestTemporaryCredential(credential))
          return yield* settledStep(() =>
            claimTemporaryUserSession(database, {
              credentialDigest,
              identity: authentication.identity,
              ...(authentication.profile.displayName
                ? { profile: { displayName: authentication.profile.displayName } }
                : {}),
            })
          )
        }).pipe(
          Effect.catchDefect((error) =>
            // The answer below drops the guest credential, the only way back to the guest's work,
            // so a claim the database could not finish is asked for again.
            temporaryDatabaseFailure(error) ? Effect.die(error) : Effect.succeed(null)
          )
        )
        // Claimed, expired or foreign temporary credentials must not block an otherwise valid account.
        if (claimed)
          return Object.freeze({
            clearTemporaryCredential: true,
            email: authentication.profile.email ?? null,
            principal: claimed,
            sessionId: authentication.session.id,
            sessionRotated: false,
            temporary: false,
          })
      }
      const principal = yield* resolveOrProvisionDesktopPrincipalEffect(
        authentication,
        desktopPrincipalMapping(dependencies.database, access),
        async () => sameAccount(authentication, await confirmFresh())
      )
      if (!principal) return null
      const resolved = withAccess(principal)
      return Object.freeze({
        clearTemporaryCredential: Boolean(credential),
        email: authentication.profile.email ?? null,
        principal: resolved,
        sessionId: authentication.session.id,
        sessionRotated: false,
        temporary: false,
        ...(workspaceAccess ? { workspaceAccess } : {}),
      })
    }
    if (credential) {
      if (allowlisted) return null
      const digest = yield* settledStep(() => digestTemporaryCredential(credential))
      const principal = yield* settledStep(() =>
        resolveTemporaryUserSession(database, digest, undefined, access)
      )
      if (principal) {
        const resolved = withAccess(principal)
        return Object.freeze({
          clearTemporaryCredential: false,
          principal: resolved,
          sessionRotated: false,
          temporary: true,
          ...(workspaceAccess ? { workspaceAccess } : {}),
        })
      }
    }
    if (!options.createTemporary || allowlisted) return null
    const budget = yield* dependencies.takeGuestCreation(request)
    if (!budget.allowed) throw new GuestCreationLimitedError(request, budget.retryAfterSeconds)
    const createdCredential = createTemporaryCredential()
    const expiresAt = new Date(dependencies.now() + TEMPORARY_SESSION_LIFETIME_MS)
    const credentialDigest = yield* settledStep(() => digestTemporaryCredential(createdCredential))
    const session = yield* settledStep(() =>
      createTemporaryUserSession(database, {
        credentialDigest,
        displayName: 'Temporary operator',
        expiresAt,
      })
    )
    return Object.freeze({
      clearTemporaryCredential: Boolean(credential),
      createdCredential,
      expiresAt,
      principal: session.principal,
      // A presented but unrecognized credential is a rotation the UI must explain.
      sessionRotated: Boolean(credential),
      temporary: true,
    })
  })
}

export function resolveWorkspacePrincipal(
  ...args: Parameters<typeof resolveWorkspacePrincipalEffect>
) {
  return runEffectPromise(resolveWorkspacePrincipalEffect(...args))
}
