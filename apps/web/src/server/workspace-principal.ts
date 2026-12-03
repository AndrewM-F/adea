import 'server-only'

import type { AuthResult } from '@adea-ai/auth'
import { createAuthServerAdapter, DesktopSessionRefusedError } from '@adea-ai/auth/server'
import type { AgentHqDatabase } from '@adea-ai/db'
import {
  claimTemporaryUserSession,
  createTemporaryUserSession,
  resolveTemporaryUserSession,
} from '@adea-ai/db'
import type { UserPrincipalRef } from '@adea-ai/types'

import { emailAllowlistConfiguredIn, isAllowedEmailIn } from './allowed-emails'
import type { RuntimeEnvironment } from './effect/runtime-config'
import {
  desktopPrincipalMapping,
  resolveDesktopSessionPrincipal,
  type DesktopSessionRead,
} from './desktop-auth'
import { withDesktopWorkspaceCors } from './desktop-workspace'
import { resolveOrProvisionDesktopPrincipal } from './desktop-principal'
import { registerRequestCleanup, RequestAnsweredError } from './request-scope'
import {
  createTemporaryCredential,
  digestTemporaryCredential,
  readTemporaryCredential,
} from './temporary-session'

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
  sessionRotated: boolean
  temporary: boolean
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
 * (answer 503) instead of reading as "no principal".
 */
export async function resolveWorkspacePrincipal(
  request: Request,
  options: Readonly<{
    createTemporary?: boolean
    dependencies?: WorkspacePrincipalDependencies
    /**
     * The route's own desktop session lookup, which may read the route's data in the same
     * statement (adea#292). It replaces only the store read: the credential parsing, the session
     * service and the allowlist below are the same either way.
     */
    desktopSessionRead?: DesktopSessionRead
  }> = {}
): Promise<WorkspacePrincipalResolution | null> {
  try {
    // A caller that does not provide its dependencies is refused as unavailable: the resolver never
    // falls back to a default connection or environment (adea#284 C1).
    if (!options.dependencies) {
      throw new WorkspacePrincipalUnavailableError(request, {
        cause: new Error('workspace principal dependencies are not provided'),
      })
    }
    return await resolvePrincipal(request, { ...options, dependencies: options.dependencies })
  } catch (error) {
    if (error instanceof WorkspacePrincipalUnavailableError) throw error
    throw new WorkspacePrincipalUnavailableError(request, { cause: error })
  }
}

async function resolvePrincipal(
  request: Request,
  options: Readonly<{
    createTemporary?: boolean
    dependencies: WorkspacePrincipalDependencies
    desktopSessionRead?: DesktopSessionRead
  }>
): Promise<WorkspacePrincipalResolution | null> {
  const { dependencies } = options
  const environment = dependencies.environment
  const allowlisted = emailAllowlistConfiguredIn(environment)
  const allowed = (email: string | null | undefined) => isAllowedEmailIn(email, environment)
  const database = dependencies.database()
  if (request.headers.get('authorization')?.startsWith('Desktop ')) {
    try {
      const principal = await resolveDesktopSessionPrincipal(
        request,
        database,
        environment,
        options.desktopSessionRead
      )
      // The allowlist gates DESKTOP sessions too, not just cookie sessions. It
      // used to be checked only at issuance, so tightening ADEA_ALLOWED_EMAILS
      // left every already-issued desktop session working until it expired. A
      // session with no recorded email is DENIED while an allowlist is
      // configured: a record predating the column must not become a way past it.
      if (principal && !allowed(principal.email)) return null
      return principal
        ? Object.freeze({
            clearTemporaryCredential: false,
            email: principal.email ?? null,
            principal: Object.freeze({ kind: 'user' as const, userId: principal.userId }),
            sessionRotated: false,
            temporary: false,
          })
        : null
    } catch (error) {
      // A refused credential is no principal; a store that cannot answer is not a refusal.
      if (error instanceof DesktopSessionRefusedError) return null
      throw error
    }
  }
  const credential = readTemporaryCredential(request)
  let authentication: AuthResult | null = null
  // Reads the durable session row, bypassing the session-data cookie cache. Used before a request
  // grants new standing, so a session revoked or an account deleted elsewhere cannot provision or
  // claim anything from a still-valid cached copy.
  let confirmFresh: () => Promise<AuthResult | null> = noFreshSession
  // A desktop guest presents `Authorization: Temporary <credential>` and no cookies (its shell proxy
  // drops them), so there is no account session to read. Opening the account adapter anyway costs a
  // database connection and a round trip on every guest request.
  const guestHeaderOnly =
    Boolean(credential) &&
    Boolean(request.headers.get('authorization')) &&
    !request.headers.get('cookie')
  if (!guestHeaderOnly) {
    try {
      // The framework request-context module evaluates client-gated framework
      // entrypoints at import time, which keeps the whole server graph out of
      // server-runtime tests. It is loaded here — inside the only branch that
      // uses it — instead of at module scope: production behavior is identical
      // (same factory, first account call), and non-account paths never
      // evaluate the framework at all.
      const { createStartRequestContext } = await import('./auth-request-context')
      const account = createAuthServerAdapter(createStartRequestContext, undefined, {
        registerCleanup: registerRequestCleanup,
        databaseConnectionString: dependencies.authConnectionString(),
      })
      confirmFresh = () => account.refreshSession()
      // Every branch below authorizes workspace access, so the session comes from the durable row,
      // never from the session-data cookie cache: signing out ends the session's authority at once,
      // and a replayed cookie is refused (adea#321). The desktop-authorize route reads it the same
      // way before it issues a desktop session.
      authentication = await account.refreshSession()
    } catch {
      // Account persistence is optional. A missing provider configuration must not block guests.
    }
  }

  if (authentication) {
    // Account allowlist: when configured, only listed emails may hold a
    // workspace principal.
    if (!allowed(authentication.profile.email)) return null
    if (credential && sameAccount(authentication, await confirmFresh())) {
      try {
        const principal = await claimTemporaryUserSession(database, {
          credentialDigest: await digestTemporaryCredential(credential),
          identity: authentication.identity,
          ...(authentication.profile.displayName
            ? { profile: { displayName: authentication.profile.displayName } }
            : {}),
        })
        return Object.freeze({
          clearTemporaryCredential: true,
          email: authentication.profile.email ?? null,
          principal,
          sessionRotated: false,
          temporary: false,
        })
      } catch {
        // A claimed, expired, or foreign temporary credential must not block a valid account.
      }
    }

    const principal = await resolveOrProvisionDesktopPrincipal(
      authentication,
      desktopPrincipalMapping(dependencies.database),
      async () => sameAccount(authentication, await confirmFresh())
    )
    return principal
      ? Object.freeze({
          clearTemporaryCredential: Boolean(credential),
          email: authentication.profile.email ?? null,
          principal,
          sessionRotated: false,
          temporary: false,
        })
      : null
  }

  if (credential) {
    // The allowlist disables guest access entirely.
    if (allowlisted) return null
    const principal = await resolveTemporaryUserSession(
      database,
      await digestTemporaryCredential(credential)
    )
    if (principal) {
      return Object.freeze({
        clearTemporaryCredential: false,
        principal,
        sessionRotated: false,
        temporary: true,
      })
    }
  }

  // The allowlist disables guest access entirely.
  if (!options.createTemporary || allowlisted) return null
  const createdCredential = createTemporaryCredential()
  const expiresAt = new Date(dependencies.now() + TEMPORARY_SESSION_LIFETIME_MS)
  const session = await createTemporaryUserSession(database, {
    credentialDigest: await digestTemporaryCredential(createdCredential),
    displayName: 'Temporary operator',
    expiresAt,
  })
  return Object.freeze({
    clearTemporaryCredential: Boolean(credential),
    createdCredential,
    expiresAt,
    principal: session.principal,
    // A presented-but-unrecognized credential means the previous guest session
    // was silently rotated (expired, unknown database, reset data). Surface it
    // so the UI can warn instead of showing a bare empty workspace.
    sessionRotated: Boolean(credential),
    temporary: true,
  })
}
