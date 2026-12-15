import {
  createSimLaunchIssuer,
  parseSimLaunchRequest,
  type SimLaunchCodeStore,
  type SimLaunchIssueResult,
} from '@adea-ai/spatial/sim-bridge'
import type { createSimIssuerStores } from '@adea-ai/db'
import { isUserPrincipalRef, type UserPrincipalRef } from '@adea-ai/types'
import { Effect } from 'effect'

import { createSimAllowlistPolicy, type SimAllowlistLookup } from './sim-allowlist'
import { createSimApi } from './sim-http'
import {
  bindSimLaunchEntitlement,
  type SimEntitlementPolicy,
  type SimPrincipalResolver,
  type SimWorkspaceAuthorizer,
} from './sim-entitlement'
import { runEffectPromise, settledStep } from './effect/promise-boundary'

/**
 * The approved Adea-side launch composition.
 *
 * Three things decide a launch, in this order: the request's authenticated principal, the
 * workspace read authorization for the workspace the request names, and an explicit entitlement
 * policy. Only the policy may answer `entitled`. Membership alone never entitles, and the desktop
 * shell's claimed identity, an official origin or a client platform hint prove nothing.
 *
 * The code storage is bound to the workspace the entitlement verified, so a code can never be
 * issued against a workspace the caller supplied but the account may not use. The store is
 * supplied as a factory: one durable store per verified workspace, never one shared map.
 *
 * Nothing here chooses an entitlement source, a hosting origin or a storage engine. The caller
 * supplies each one, and an absent origin is `not_configured` rather than a default.
 */

type SimLaunchServicePorts<TPrincipal> = Readonly<{
  /** The request's authenticated principal, or null when the request has none. */
  resolvePrincipal: SimPrincipalResolver<TPrincipal>
  /** The workspace read authorization for the request's principal. */
  authorizeWorkspace: SimWorkspaceAuthorizer<TPrincipal>
  /** The explicit entitlement answer for one workspace and surface. */
  policy: SimEntitlementPolicy
}>

export type SimLaunchServiceOptions<TPrincipal> = Readonly<{
  /** The exact origin of the separately hosted Sim service. Absent means "not configured". */
  frameOrigin: string | null | undefined
  /** Durable single-use code storage, one store per verified workspace. */
  createStore: (workspaceId: string, principal: TPrincipal) => SimLaunchCodeStore
  ports: SimLaunchServicePorts<TPrincipal>
  /** Permits `http://` loopback origins. Only acceptance fixtures set it. */
  allowLoopbackHttp?: boolean
  /** Code lifetime in milliseconds, clamped to the contract maximum. */
  codeTtlMs?: number
  now?: () => number
}>

/**
 * The launch service: a request and a body in, a grant or a closed refusal out. It never answers
 * `granted` on its own; the entitlement composition does, and every failure there stays closed.
 */
function createSimLaunchServiceEffect<TPrincipal>(
  options: SimLaunchServiceOptions<TPrincipal>
): (request: Request, body: unknown) => Effect.Effect<SimLaunchIssueResult> {
  const now = options.now ?? Date.now
  return (request, body) =>
    Effect.gen(function* () {
      // The workspace is taken from the parsed request and re-verified by the entitlement
      // composition below. The store is bound to that same workspace, so the stored code and the
      // entitlement decision can never describe different workspaces.
      const parsed = parseSimLaunchRequest(body)
      if (!parsed) return { status: 'invalid_request' }
      let principal: TPrincipal | null | undefined
      const store: SimLaunchCodeStore = {
        issue: (code, binding, expiresAt) => {
          if (principal === null || principal === undefined)
            throw new Error('Sim principal missing')
          return options.createStore(parsed.workspaceId, principal).issue(code, binding, expiresAt)
        },
        redeem: () => {
          throw new Error('Issuer cannot redeem')
        },
      }
      const issuer = createSimLaunchIssuer({
        frameOrigin: options.frameOrigin,
        allowLoopbackHttp: options.allowLoopbackHttp === true,
        entitlement: bindSimLaunchEntitlement(request, {
          ...options.ports,
          resolvePrincipal: (incoming) =>
            Effect.suspend(() => {
              const resolved = options.ports.resolvePrincipal(incoming)
              return (
                Effect.isEffect(resolved) ? resolved : settledStep(async () => resolved)
              ).pipe(
                Effect.tap((value) =>
                  Effect.sync(() => {
                    principal = value
                  })
                )
              )
            }),
        }),
        store,
        codeTtlMs: options.codeTtlMs,
        now,
      })
      // The spatial package owns this SDK contract and calls the Promise entitlement callback.
      // Issuing the single-use code is atomic from the request's point of view.
      return yield* settledStep(() => issuer(body))
    })
}

export function createSimLaunchService<TPrincipal>(
  options: SimLaunchServiceOptions<TPrincipal>
): (request: Request, body: unknown) => Promise<SimLaunchIssueResult> {
  const issue = createSimLaunchServiceEffect(options)
  return (request, body) => runEffectPromise(issue(request, body))
}

/** Explicit application composition; missing ports leave the HTTP boundary unconfigured. */
export function createSimApplicationApi<TPrincipal>(options: {
  frameOrigin?: string | null
  trustedHostOrigins: readonly string[]
  resolvePrincipal?: SimPrincipalResolver<TPrincipal>
  authorizeWorkspace?: SimWorkspaceAuthorizer<TPrincipal>
  allowlist?: SimAllowlistLookup
  createStore?: (workspaceId: string, principal: TPrincipal) => SimLaunchCodeStore
}) {
  const { resolvePrincipal, authorizeWorkspace, allowlist, createStore } = options
  const issue =
    typeof resolvePrincipal === 'function' &&
    typeof authorizeWorkspace === 'function' &&
    typeof allowlist === 'function' &&
    typeof createStore === 'function'
      ? createSimLaunchService({
          frameOrigin: options.frameOrigin,
          createStore,
          ports: {
            resolvePrincipal,
            authorizeWorkspace,
            policy: createSimAllowlistPolicy(allowlist),
          },
        })
      : undefined
  return createSimApi({
    frameOrigin: options.frameOrigin,
    trustedHostOrigins: options.trustedHostOrigins,
    issue,
  })
}

/** Supplies the existing durable lookup and workspace-bound issuer stores for an explicit DB. */
type SimDatabaseIssuerOptions = {
  frameOrigin?: string | null
  database: Parameters<typeof createSimIssuerStores>[0]
  resolvePrincipal: SimPrincipalResolver<UserPrincipalRef>
  authorizeWorkspace: SimWorkspaceAuthorizer<UserPrincipalRef>
  /** Production uses the DB package; tests can supply disposable adapter factories. */
  adapters?: SimDatabaseLaunchAdapters
  /**
   * Whether the request's principal holds a verified email on the Sim email allowlist
   * (sim-email-allowlist.ts). It is asked only after the principal has workspace read, and only
   * when the workspace has no grant for the surface: then the grant row is added before the code is
   * issued, so every later check still reads a grant row. An operator revocation is never undone.
   */
  emailAllowlisted?: () => boolean
}

export type SimDatabaseLaunchAdapters = Pick<
  typeof import('@adea-ai/db'),
  'createSimAllowlistLookup' | 'createSimMembershipIssuerStores' | 'grantSimAllowlistForEmail'
>

/**
 * The launch-time allowlist: a grant row answers as before. Without one, a principal on the email
 * allowlist adds the grant through `grantSimAllowlistForEmail`. That refuses a workspace an operator
 * revoked (or archived, or asked to delete), so an operator denial always wins over the email list.
 */
function launchAllowlistLookup(
  adapters: SimDatabaseLaunchAdapters,
  database: SimDatabaseIssuerOptions['database'],
  emailAllowlisted: (() => boolean) | undefined
): SimAllowlistLookup {
  const lookup = adapters.createSimAllowlistLookup(database)
  return (scope) =>
    runEffectPromise(
      Effect.gen(function* () {
        if ((yield* settledStep(async () => lookup(scope))) === true) return true
        if (emailAllowlisted?.() !== true) return false
        const granted = yield* settledStep(() =>
          adapters.grantSimAllowlistForEmail(database, scope)
        ).pipe(
          Effect.catchDefect((error) =>
            error instanceof Error && error.name === 'SimAllowlistWorkspaceUnavailableError'
              ? Effect.succeed(false)
              : Effect.die(error)
          )
        )
        if (granted !== true) return false
        return (yield* settledStep(async () => lookup(scope))) === true
      })
    )
}

/** Resolve the production adapters only when an admitted request needs to issue a code. */
export function createSimDatabaseLaunchIssuerEffect(options: SimDatabaseIssuerOptions) {
  return Effect.gen(function* () {
    const adapters = options.adapters ?? (yield* settledStep(() => import('@adea-ai/db')))
    const { createSimMembershipIssuerStores } = adapters
    return createSimLaunchServiceEffect({
      frameOrigin: options.frameOrigin,
      ports: {
        resolvePrincipal: options.resolvePrincipal,
        authorizeWorkspace: options.authorizeWorkspace,
        policy: createSimAllowlistPolicy(
          launchAllowlistLookup(adapters, options.database, options.emailAllowlisted)
        ),
      },
      createStore: (workspaceId, principal) => {
        if (!isUserPrincipalRef(principal)) throw new Error('Sim user principal required')
        return createSimMembershipIssuerStores(options.database, principal.userId)(workspaceId)
      },
    })
  })
}

async function createSimDatabaseLaunchIssuer(options: SimDatabaseIssuerOptions) {
  const issue = await runEffectPromise(createSimDatabaseLaunchIssuerEffect(options))
  return (request: Request, body: unknown) => runEffectPromise(issue(request, body))
}

export async function createSimDatabaseApplicationApi(
  options: SimDatabaseIssuerOptions & { trustedHostOrigins: readonly string[] }
) {
  const issue = await createSimDatabaseLaunchIssuer(options)
  return createSimApi({
    frameOrigin: options.frameOrigin,
    trustedHostOrigins: options.trustedHostOrigins,
    issue,
  })
}
