import 'server-only'
import {
  readRetentionStatus,
  RETENTION_CATEGORIES,
  RetentionCleanupError,
  type AgentHqDatabase,
} from '@adea-ai/db'
import type { UserPrincipalRef } from '@adea-ai/types'
import { Data, Effect } from 'effect'

import { applicationDatabase } from './database'
import { guardDesktopWorkspaceRequest, withDesktopWorkspaceCors } from './desktop-workspace'
import { runRequest } from './effect/boundary'
import {
  MembershipGuardRefused,
  MembershipUnauthenticated,
  MembershipUnavailable,
  membershipRouteMapping,
  type MembershipRouteError,
} from './membership-request'
import type { WorkspacePrincipalResolution } from './workspace-principal'
import { isUuidV1ToV8 } from './uuid-input'

/** Opaque ids here are UUIDs. Local to keep the handler free of the principal import chain. */
function isUuid(value: unknown): value is string {
  return isUuidV1ToV8(value)
}

const OPAQUE_SUBJECT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u

export type RetentionStatusDependencies = Readonly<{
  authorize(
    principal: UserPrincipalRef,
    permission: 'runtime.invoke',
    workspaceId: string
  ): Promise<Readonly<{ allowed: boolean }>>
  database?: () => AgentHqDatabase
  resolve(request: Request): Promise<WorkspacePrincipalResolution | null>
}>

/** The category or subject is not one the status read accepts: 400 invalid_request. */
class RetentionStatusInvalidRequest extends Data.TaggedError('RetentionStatusInvalidRequest')<{}> {}

type RetentionStatusRouteError = MembershipRouteError | RetentionStatusInvalidRequest

/** The one HTTP mapping of the status route. The no-store body carries no session headers. */
const retentionStatusMapping =
  (request: Request) =>
  (error: RetentionStatusRouteError): Response => {
    // oxlint-disable-next-line no-underscore-dangle -- Data.TaggedError's own discriminant
    if (error._tag === 'RetentionStatusInvalidRequest')
      return withDesktopWorkspaceCors(
        Response.json(
          { code: 'invalid_request' },
          { status: 400, headers: { 'cache-control': 'private, no-store' } }
        ),
        request
      )
    return membershipRouteMapping(request)(error)
  }

/**
 * Read-only retention status for one subject. Owner and admin only, through the
 * existing `runtime.invoke` privilege: no new permission is minted here. The
 * response reports facts (authority, holds, evidence counts, and the period
 * decision). It never dispatches cleanup.
 */
export function handleRetentionStatus(
  request: Request,
  params: Readonly<{ workspaceId: string }>,
  dependencies: RetentionStatusDependencies
) {
  return runRequest(
    Effect.gen(function* () {
      const rejected = guardDesktopWorkspaceRequest(request)
      if (rejected) {
        rejected.headers.set('cache-control', 'private, no-store')
        return yield* Effect.fail(new MembershipGuardRefused({ response: rejected }))
      }
      if (!isUuid(params.workspaceId)) return yield* Effect.fail(new MembershipUnavailable())
      const resolution = yield* Effect.promise(() => dependencies.resolve(request))
      if (!resolution) return yield* Effect.fail(new MembershipUnauthenticated())
      const authorization = yield* Effect.promise(() =>
        dependencies.authorize(resolution.principal, 'runtime.invoke', params.workspaceId)
      )
      if (!authorization.allowed) return yield* Effect.fail(new MembershipUnavailable())

      const url = new URL(request.url)
      const category = url.searchParams.get('category')
      const subjectId = url.searchParams.get('subjectId')
      if (
        !category ||
        !(RETENTION_CATEGORIES as readonly string[]).includes(category) ||
        !subjectId ||
        !OPAQUE_SUBJECT.test(subjectId)
      )
        return yield* Effect.fail(new RetentionStatusInvalidRequest())

      // Only the cleanup refusal for bad input is an answer. Any other rejection stays a defect:
      // Effect.promise rethrows the original error through the request boundary.
      const read = yield* Effect.promise(async () => {
        try {
          return {
            status: await readRetentionStatus((dependencies.database ?? applicationDatabase)(), {
              category: category as (typeof RETENTION_CATEGORIES)[number],
              subjectId,
              workspaceId: params.workspaceId,
            }),
          }
        } catch (error) {
          if (error instanceof RetentionCleanupError && error.code === 'invalid_input') return null
          throw error
        }
      })
      if (!read) return yield* Effect.fail(new RetentionStatusInvalidRequest())
      return withDesktopWorkspaceCors(
        Response.json(
          { status: read.status },
          { status: 200, headers: { 'cache-control': 'private, no-store' } }
        ),
        request
      )
    }),
    { request, mapping: retentionStatusMapping(request) }
  )
}
