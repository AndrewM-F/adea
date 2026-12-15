import type { RuntimeConfig } from './effect/runtime-config'
import type { RequestAuthority } from './effect/request-authority'
import type { WorkspaceRouteFailure } from './effect/workspace-route'
import { WorkspaceRouteCommandFailed, WorkspaceRouteRefusal } from './effect/error-catalogue'
import type { ApiWorkspaceArchiveResponse } from '@adea-ai/api-client'
import { Effect } from 'effect'
import type { WorkspacePrincipalResolution } from './workspace-principal'
import type { ManagementOperations, ManagementOperationsEffect } from './management-operations'
import { settledStep } from './effect/promise-boundary'
import { runWriteRequest } from './effect/boundary'
import type { RequestDatabase } from './effect/database'
import { provideRequestDatabase } from './database'
import { WorkspaceRouteInvalidRequest, WorkspaceRouteUnavailable } from './effect/workspace-route'
import {
  guardLifecycleRoute,
  isWorkspaceUuid,
  lifecycleMapping,
  principalFrom,
  type PrincipalPorts,
  readLifecycleBody,
} from './workspace-lifecycle-request'
import { workspaceJsonResponse } from './workspace-response'
import { readJsonRequest } from './bounded-request-body'

const archiveFailedBody = {
  code: 'workspace_archive_failed',
  message: 'Workspace could not be archived. Try again.',
}

type ArchiveDependencies = Readonly<{
  /** The management operations over the request's database (RequestDatabase, adea#285 C2). */
  operations: Effect.Effect<
    ManagementOperations | ManagementOperationsEffect,
    never,
    RequestDatabase
  >
  resolvePrincipal(
    request: Request,
    ports: PrincipalPorts
  ): Promise<WorkspacePrincipalResolution | null>
}>

/**
 * Archives one optional workspace through the shared management inventory.
 * The client must send the explicit confirmation captured by its dialog.
 */
export async function workspaceArchivePost(
  request: Request,
  workspaceId: string,
  dependencies: ArchiveDependencies
) {
  return runWriteRequest(
    provideRequestDatabase(workspaceArchiveProgram(request, workspaceId, dependencies)),
    {
      request,
      // Any store or response failure after the principal answers the archive failure body.
      mapping: lifecycleMapping(request, (_cause, resolution) =>
        workspaceJsonResponse(archiveFailedBody, resolution, request, {
          status: 500,
          headers: { 'cache-control': 'no-store' },
        })
      ),
    }
  )
}

export function workspaceArchiveProgram(
  request: Request,
  workspaceId: string,
  dependencies: ArchiveDependencies
): Effect.Effect<
  Response,
  WorkspaceRouteFailure,
  RequestAuthority | RequestDatabase | RuntimeConfig
> {
  return Effect.gen(function* () {
    yield* guardLifecycleRoute(request)
    const resolution = yield* principalFrom((ports) =>
      dependencies.resolvePrincipal(request, ports)
    )
    if (!isWorkspaceUuid(workspaceId)) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())

    const body = yield* readLifecycleBody(() => readJsonRequest(request))
    if (body === null || typeof body !== 'object' || Array.isArray(body))
      return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
    const input = body as Record<string, unknown>
    if (Object.keys(input).length !== 1 || input.confirmed !== true)
      return yield* Effect.fail(new WorkspaceRouteInvalidRequest())

    const operations = yield* dependencies.operations
    const outcome = yield* Effect.suspend(() => {
      const program = operations.workspaceArchive({
        confirmed: true,
        principal: resolution.principal,
        workspaceId,
      })
      return Effect.isEffect(program) ? program : settledStep(() => program)
    }).pipe(
      Effect.catchDefect((cause) =>
        Effect.fail(new WorkspaceRouteCommandFailed({ cause, resolution }))
      )
    )
    if (!outcome.ok) {
      if (outcome.failure.reason === 'workspace_personal_protected')
        return yield* Effect.fail(
          new WorkspaceRouteRefusal({
            body: {
              code: 'workspace_personal_protected',
              message: 'Your personal workspace cannot be archived.',
            },
            headers: { 'cache-control': 'no-store' },
            resolution,
            status: 409,
          })
        )
      if (
        outcome.failure.code === 'unavailable' ||
        outcome.failure.code === 'forbidden' ||
        outcome.failure.code === 'unsupported'
      )
        return yield* Effect.fail(new WorkspaceRouteUnavailable())
      return yield* Effect.fail(
        new WorkspaceRouteRefusal({
          body: archiveFailedBody,
          headers: { 'cache-control': 'no-store' },
          resolution,
          status: 500,
        })
      )
    }
    const payload: ApiWorkspaceArchiveResponse = { archived: true, workspaceId }
    return yield* Effect.try({
      try: () =>
        workspaceJsonResponse(payload, resolution, request, {
          headers: { 'cache-control': 'no-store' },
        }),
      catch: (cause) => new WorkspaceRouteCommandFailed({ cause, resolution }),
    })
  })
}
