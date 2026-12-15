import type {
  SimEntitlementChecker,
  SimEntitlementQuery,
  SimEntitlementVerdict,
} from '@adea-ai/spatial/sim-bridge'
import { Effect } from 'effect'
import { SIM_SURFACES, type SimSurface } from '../lib/sim-host-contract'
import type { SimAssetContext } from './sim-host'
import { runEffectPromise, settledStep } from './effect/promise-boundary'

/**
 * Fail-closed entitlement composition for hosted Agent Sim, written against injected ports.
 *
 * The explicit policy source is a port, and nothing here chooses it. Workspace membership is an
 * authorization fact, not an entitlement: only the policy can answer 'entitled'. Every missing,
 * thrown, malformed or unknown answer resolves to a closed verdict.
 *
 * Nothing in this module is wired into a production route. The production composition supplies the
 * principal resolver, the workspace authorizer and the policy; see
 * the hosted Sim production composition.
 */

export type SimEntitlementScope = Readonly<{
  workspaceId: string
  surface: SimSurface
  platform?: SimEntitlementQuery['platform']
}>

/** The explicit entitlement answer for a scope. Only the four known verdicts are accepted. */
export type SimEntitlementPolicy = (scope: SimEntitlementScope) => unknown

export type SimPrincipalResolver<TPrincipal> = (
  request: Request
) =>
  | TPrincipal
  | null
  | undefined
  | Promise<TPrincipal | null | undefined>
  | Effect.Effect<TPrincipal | null | undefined>

/** Only a literal `true` authorizes the read. Any other value denies. */
export type SimWorkspaceAuthorizer<TPrincipal> = (
  principal: TPrincipal,
  action: 'workspace.read',
  workspaceId: string
) => unknown

export type SimLaunchEntitlementPorts<TPrincipal> = Readonly<{
  resolvePrincipal: SimPrincipalResolver<TPrincipal>
  authorizeWorkspace: SimWorkspaceAuthorizer<TPrincipal>
  policy: SimEntitlementPolicy
}>

const VERDICTS: readonly SimEntitlementVerdict[] = [
  'entitled',
  'not_entitled',
  'unauthenticated',
  'unavailable',
]

function closed(value: unknown): SimEntitlementVerdict {
  return VERDICTS.includes(value as SimEntitlementVerdict)
    ? (value as SimEntitlementVerdict)
    : 'unavailable'
}

function wellFormed(scope: { workspaceId: unknown; surface: unknown }): boolean {
  return (
    typeof scope.workspaceId === 'string' &&
    scope.workspaceId.length > 0 &&
    (SIM_SURFACES as readonly unknown[]).includes(scope.surface)
  )
}

/**
 * Binds the launch entitlement to the request's authenticated principal. The order is fixed. A
 * malformed scope is unavailable. No principal is unauthenticated. A principal without workspace
 * read is not entitled. Only after both does the explicit policy answer. A throwing port is
 * unavailable, and nothing is asked after a failure.
 */
function bindSimLaunchEntitlementEffect<TPrincipal>(
  request: Request,
  ports: SimLaunchEntitlementPorts<TPrincipal>
): (query: Parameters<SimEntitlementChecker>[0]) => Effect.Effect<SimEntitlementVerdict> {
  return (query) =>
    Effect.gen(function* () {
      if (!wellFormed(query)) return 'unavailable'
      const resolved = ports.resolvePrincipal(request)
      const principal = yield* Effect.isEffect(resolved)
        ? resolved
        : settledStep(async () => resolved)
      if (principal === null || principal === undefined) return 'unauthenticated'
      const authorized = ports.authorizeWorkspace(principal, 'workspace.read', query.workspaceId)
      const member = yield* Effect.isEffect(authorized)
        ? (authorized as Effect.Effect<unknown>)
        : settledStep(async () => authorized)
      if (member !== true) return 'not_entitled'
      return closed(
        yield* settledStep(async () =>
          ports.policy({
            workspaceId: query.workspaceId,
            surface: query.surface,
            platform: query.platform,
          })
        )
      )
    }).pipe(Effect.catchDefect(() => Effect.succeed('unavailable' as const)))
}

/** The spatial SDK calls entitlement through its native Promise callback. */
export function bindSimLaunchEntitlement<TPrincipal>(
  request: Request,
  ports: SimLaunchEntitlementPorts<TPrincipal>
): SimEntitlementChecker {
  const check = bindSimLaunchEntitlementEffect(request, ports)
  return (query) => runEffectPromise(check(query))
}

/**
 * Asset-time entitlement for createSimHost. It is asked about the session's stored workspace and
 * surface, never about client input. The workspace policy is only one gate: the production host
 * must independently enforce membership-bound session revocation through the private read.
 * Every failure is closed.
 */
export function createSimAssetEntitlementEffect(
  policy: SimEntitlementPolicy
): (context: SimAssetContext) => Effect.Effect<SimEntitlementVerdict> {
  return (context) =>
    Effect.gen(function* () {
      if (!wellFormed(context)) return 'unavailable'
      return closed(
        yield* settledStep(async () =>
          policy({ workspaceId: context.workspaceId, surface: context.surface })
        )
      )
    }).pipe(Effect.catchDefect(() => Effect.succeed('unavailable' as const)))
}

export function createSimAssetEntitlement(
  policy: SimEntitlementPolicy
): (context: SimAssetContext) => Promise<SimEntitlementVerdict> {
  const check = createSimAssetEntitlementEffect(policy)
  return (context) => runEffectPromise(check(context))
}
