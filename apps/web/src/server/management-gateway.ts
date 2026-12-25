/**
 * Shared management gateway (M14.03.1, adea-ai/adea#1215).
 *
 * Human HTTP controls execute management operations through this one gateway:
 * the inventory decides whether the operation is callable on the web lane, the
 * shared authorization API decides access for the caller's user principal, and
 * the existing executor performs the mutation.
 *
 * Device-local operations stay on their authorized local APIs; a cloud caller
 * receives `device_required` instead of an inferred grant. Every
 * authorization and upstream failure is projected to a bounded typed failure, except a temporary
 * database failure: the request boundary answers that 503, never as a missing target.
 *
 * No `server-only` marker: Bun-run unit tests import this module directly.
 */
import type { UserPrincipalRef, WorkspacePermission } from '@adea-ai/types'
import { Effect } from 'effect'
import { temporaryDatabaseFailure } from './database-failure'
import { runEffectPromise, settledStep } from './effect/promise-boundary'
import {
  managementOperationSupport,
  managementOperations,
  type ManagementOperationId,
  type ManagementUnsupportedReason,
} from '@adea-ai/types/management'

type ManagementFailureCode =
  | 'conflict'
  | 'forbidden'
  | 'stale_revision'
  | 'unavailable'
  | 'unsupported'

type ManagementFailureReason = ManagementUnsupportedReason | 'workspace_personal_protected'

export type ManagementFailure = Readonly<{
  code: ManagementFailureCode
  message: string
  operation: ManagementOperationId
  reason?: ManagementFailureReason
}>

export type ManagementOutcome<T> =
  | Readonly<{ ok: true; operation: ManagementOperationId; value: T }>
  | Readonly<{ ok: false; failure: ManagementFailure }>

export type ManagementAuthorizationInput = Readonly<{
  includeArchived?: boolean
  permission: WorkspacePermission
  principal: UserPrincipalRef
  workspaceId: string
}>

export type ManagementGatewayDependencies = Readonly<{
  /** The shared authorization API; its own callback records the user decision. */
  authorize(input: ManagementAuthorizationInput): Promise<boolean>
}>

type ManagementRunInput = Readonly<{
  includeArchived?: boolean
  principal: UserPrincipalRef
  workspaceId: string
}>

export type ManagementGateway = Readonly<{
  effect?: ManagementGatewayEffect
  run<T>(
    operation: ManagementOperationId,
    input: ManagementRunInput,
    execute: () => Promise<T>
  ): Promise<ManagementOutcome<T>>
}>

export type ManagementGatewayEffect = Readonly<{
  run<T>(
    operation: ManagementOperationId,
    input: ManagementRunInput,
    execute: () => Effect.Effect<T>
  ): Effect.Effect<ManagementOutcome<T>>
}>

type NativeManagementGatewayDependencies = Readonly<{
  authorize(input: ManagementAuthorizationInput): Effect.Effect<boolean>
}>

const KNOWN_REVISIONS = new Set(['Workspace version conflict', 'Workspace order conflict'])
const KNOWN_ORDER_CONFLICTS = new Set(['Project order conflict'])

/**
 * Bounded error projection: only the exact known refusal maps to a specific
 * code, and everything else collapses to one fixed message so internal error
 * text can never reach a management caller.
 */
export function managementFailure(
  operation: ManagementOperationId,
  error: unknown
): ManagementFailure {
  const name = error instanceof Error ? error.name : ''
  const message = error instanceof Error ? error.message : ''
  const known = new Set([name, message])
  const matches = (candidates: ReadonlySet<string>) =>
    [...candidates].some((candidate) => known.has(candidate))

  if (
    matches(KNOWN_REVISIONS) ||
    matches(KNOWN_ORDER_CONFLICTS) ||
    known.has('Project promotion conflict') ||
    known.has('Project state conflict')
  )
    return Object.freeze({
      code: 'stale_revision' as const,
      message: 'Management target changed; refresh and retry',
      operation,
    })
  // Explicit promotion is only executed with the caller's confirmation; the
  // domain refusal is projected as a conflict, never as a silent success.
  if (known.has('Project promotion not confirmed'))
    return Object.freeze({
      code: 'conflict' as const,
      message: 'Management target requires explicit confirmation',
      operation,
    })
  if (known.has('Project state unchanged'))
    return Object.freeze({
      code: 'conflict' as const,
      message: 'Management target is already in the requested state',
      operation,
    })
  if (known.has('Project id conflict'))
    return Object.freeze({
      code: 'conflict' as const,
      message: 'Management target already exists',
      operation,
    })
  if (known.has('WorkspaceCleanupRequiredError') || known.has('Workspace cleanup required'))
    return Object.freeze({
      code: 'conflict' as const,
      message: 'Management target requires cleanup before this operation',
      operation,
    })
  if (known.has('WorkspacePersonalProtectedError'))
    return Object.freeze({
      code: 'forbidden' as const,
      message: 'Management operation is forbidden',
      operation,
      reason: 'workspace_personal_protected' as const,
    })
  if (
    known.has('Project sharing forbidden') ||
    known.has('Project read-only') ||
    known.has('WorkspacePersonalProtected')
  )
    return Object.freeze({
      code: 'forbidden' as const,
      message: 'Management operation is forbidden',
      operation,
    })
  if (known.has('Project unavailable') || known.has('Workspace unavailable'))
    return Object.freeze({
      code: 'unavailable' as const,
      message: 'Management target is unavailable',
      operation,
    })
  return Object.freeze({
    code: 'unavailable' as const,
    message: 'Management operation is unavailable',
    operation,
  })
}

function unsupportedFailure(
  operation: ManagementOperationId,
  reason: ManagementUnsupportedReason
): ManagementFailure {
  return Object.freeze({
    code: 'unsupported' as const,
    message: 'Management operation is not available on this lane',
    operation,
    reason,
  })
}

export function createManagementGatewayEffect(
  dependencies: NativeManagementGatewayDependencies
): ManagementGatewayEffect {
  return Object.freeze({
    run<T>(
      operation: ManagementOperationId,
      input: ManagementRunInput,
      execute: () => Effect.Effect<T>
    ): Effect.Effect<ManagementOutcome<T>> {
      return Effect.gen(function* () {
        const support = managementOperationSupport(operation, 'web')
        if (support.state === 'unsupported')
          return Object.freeze({
            failure: unsupportedFailure(operation, support.reason),
            ok: false,
          })

        const permission = permissionFor(operation)
        const first = yield* checkAuthorityEffect(dependencies, input, permission)
        if ('failed' in first) return failureOutcome<T>(operation, first.failed)
        if (!first.allowed)
          return failureOutcome<T>(operation, {
            code: 'forbidden',
            message: 'Management operation is forbidden',
          })

        // Late authority recheck after the awaited authorize: a membership
        // revocation that lands during that wait must stop the effect.
        const late = yield* checkAuthorityEffect(dependencies, input, permission)
        if ('failed' in late) return failureOutcome<T>(operation, late.failed)
        if (!late.allowed)
          return failureOutcome<T>(operation, {
            code: 'forbidden',
            message: 'Management operation is forbidden',
          })

        return yield* Effect.suspend(execute).pipe(
          Effect.map((value) =>
            Object.freeze({
              ok: true as const,
              operation,
              value,
            })
          ),
          Effect.catchDefect((error) =>
            temporaryDatabaseFailure(error)
              ? Effect.die(error)
              : Effect.succeed(
                  Object.freeze({
                    failure: managementFailure(operation, error),
                    ok: false as const,
                  })
                )
          )
        )
      })
    },
  })
}

export function createManagementGateway(
  dependencies: ManagementGatewayDependencies
): ManagementGateway {
  const effect = createManagementGatewayEffect({
    authorize: (input) => settledStep(() => dependencies.authorize(input)),
  })
  return Object.freeze({
    effect,
    run: <T>(
      operation: ManagementOperationId,
      input: ManagementRunInput,
      execute: () => Promise<T>
    ) => runEffectPromise(effect.run(operation, input, () => settledStep(execute))),
  })
}

type AuthorityCheck =
  | Readonly<{ allowed: boolean }>
  | Readonly<{ failed: Readonly<{ code: 'unavailable'; message: string }> }>

function checkAuthorityEffect(
  dependencies: NativeManagementGatewayDependencies,
  input: ManagementRunInput,
  permission: WorkspacePermission
): Effect.Effect<AuthorityCheck> {
  return Effect.suspend(() =>
    dependencies.authorize({
      ...(input.includeArchived ? { includeArchived: true } : {}),
      permission,
      principal: input.principal,
      workspaceId: input.workspaceId,
    })
  ).pipe(
    Effect.map((allowed) => Object.freeze({ allowed })),
    Effect.catchDefect((error) =>
      temporaryDatabaseFailure(error)
        ? Effect.die(error)
        : Effect.succeed(
            Object.freeze({
              failed: Object.freeze({
                code: 'unavailable' as const,
                message: 'Management authorization is unavailable',
              }),
            })
          )
    )
  )
}

function failureOutcome<T>(
  operation: ManagementOperationId,
  failure: Readonly<{
    code: 'forbidden' | 'unavailable'
    message: string
  }>
): ManagementOutcome<T> {
  return Object.freeze({
    failure: Object.freeze({ ...failure, operation }),
    ok: false,
  })
}

function permissionFor(operation: ManagementOperationId): WorkspacePermission {
  // Only callable cloud operations reach the authorization step; the inventory
  // test guarantees every one of them names a permission.
  const permission = managementOperations[operation].permission
  if (!permission) throw new Error(`Management operation ${operation} has no permission`)
  return permission
}
