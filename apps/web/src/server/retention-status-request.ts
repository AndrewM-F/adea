import { RequestAuthority } from './effect/request-authority'
import 'server-only'
import {
  type AgentHqDatabase,
  readRetentionStatus,
  RETENTION_CATEGORIES,
  RetentionCleanupError,
} from '@adea-ai/db'
import type { UserPrincipalRef } from '@adea-ai/types'
import { Effect } from 'effect'

import { provideRequestDatabase } from './database'
import { requestDatabaseClient } from './effect/database'
import { RuntimeConfig, type RuntimeEnvironment } from './effect/runtime-config'
import { withDesktopWorkspaceCors } from './desktop-workspace'
import { runRequest } from './effect/boundary'
import {
  routeFailureResponse,
  type WorkspaceRouteFailure,
  WorkspaceRouteGuardRefused,
  WorkspaceRouteJsonFailure,
  WorkspaceRouteUnauthenticated,
  WorkspaceRouteUnavailable,
} from './effect/error-catalogue'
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
    workspaceId: string,
    options: Readonly<{ database: AgentHqDatabase }>
  ): Promise<Readonly<{ allowed: boolean }>>
  resolve(
    request: Request,
    options: Readonly<{ database: AgentHqDatabase; environment: RuntimeEnvironment }>
  ): Promise<WorkspacePrincipalResolution | null>
}>

/** The category or subject is not one the status read accepts: 400 invalid_request, no session headers. */
const invalidRequest = () =>
  new WorkspaceRouteJsonFailure({
    status: 400,
    body: { code: 'invalid_request' },
    headers: { 'cache-control': 'private, no-store' },
    cors: true,
  })

/** The one HTTP mapping of the status route: the shared catalogue; the membership table is unused here. */
const retentionStatusMapping =
  (request: Request) =>
  (error: WorkspaceRouteFailure): Response =>
    routeFailureResponse(error, request)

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
    provideRequestDatabase(
      Effect.gen(function* () {
        const authority = yield* RequestAuthority
        const rejected = authority.guardDesktop(request)
        if (rejected) {
          rejected.headers.set('cache-control', 'private, no-store')
          return yield* Effect.fail(new WorkspaceRouteGuardRefused({ response: rejected }))
        }
        if (!isUuid(params.workspaceId)) return yield* Effect.fail(new WorkspaceRouteUnavailable())
        const database = yield* requestDatabaseClient
        const { environment } = yield* RuntimeConfig
        const resolution = yield* Effect.promise(() =>
          dependencies.resolve(request, { database, environment })
        )
        if (!resolution) return yield* Effect.fail(new WorkspaceRouteUnauthenticated())
        const authorization = yield* Effect.promise(() =>
          dependencies.authorize(resolution.principal, 'runtime.invoke', params.workspaceId, {
            database,
          })
        )
        if (!authorization.allowed) return yield* Effect.fail(new WorkspaceRouteUnavailable())

        const url = new URL(request.url)
        const category = url.searchParams.get('category')
        const subjectId = url.searchParams.get('subjectId')
        if (
          !category ||
          !(RETENTION_CATEGORIES as readonly string[]).includes(category) ||
          !subjectId ||
          !OPAQUE_SUBJECT.test(subjectId)
        )
          return yield* Effect.fail(invalidRequest())

        // Only the cleanup refusal for bad input is an answer. Any other rejection stays a defect:
        // Effect.promise rethrows the original error through the request boundary.
        const read = yield* Effect.promise(async () => {
          try {
            return {
              status: await readRetentionStatus(database, {
                category: category as (typeof RETENTION_CATEGORIES)[number],
                subjectId,
                workspaceId: params.workspaceId,
              }),
            }
          } catch (error) {
            if (error instanceof RetentionCleanupError && error.code === 'invalid_input')
              return null
            throw error
          }
        })
        if (!read) return yield* Effect.fail(invalidRequest())
        return withDesktopWorkspaceCors(
          Response.json(
            { status: read.status },
            { status: 200, headers: { 'cache-control': 'private, no-store' } }
          ),
          request
        )
      })
    ),
    { request, mapping: retentionStatusMapping(request) }
  )
}
