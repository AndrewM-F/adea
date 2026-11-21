import type { ApiWorkspaceArchiveResponse } from '@adea-ai/api-client'
import { Effect } from 'effect'
import type { WorkspacePrincipalResolution } from './workspace-principal'
import type { ManagementOperations } from './management-operations'
import { runWriteRequest } from './effect/boundary'
import { WorkspaceRouteInvalidRequest, WorkspaceRouteUnavailable } from './effect/workspace-route'
import {
  guardLifecycleRoute,
  isWorkspaceUuid,
  LifecycleCommandFailed,
  LifecycleRefusal,
  lifecycleMapping,
  principalFrom,
  readLifecycleBody,
} from './workspace-lifecycle-request'
import { workspaceJsonResponse } from './workspace-response'
import { readJsonRequest } from './bounded-request-body'

const archiveFailedBody = {
  code: 'workspace_archive_failed',
  message: 'Workspace could not be archived. Try again.',
}

type ArchiveDependencies = Readonly<{
  operations(): ManagementOperations
  resolvePrincipal(request: Request): Promise<WorkspacePrincipalResolution | null>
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
  return runWriteRequest(archiveProgram(request, workspaceId, dependencies), {
    request,
    // Any store or response failure after the principal answers the archive failure body.
    mapping: lifecycleMapping(request, (_cause, resolution) =>
      workspaceJsonResponse(archiveFailedBody, resolution, request, {
        status: 500,
        headers: { 'cache-control': 'no-store' },
      })
    ),
  })
}

function archiveProgram(request: Request, workspaceId: string, dependencies: ArchiveDependencies) {
  return Effect.gen(function* () {
    yield* guardLifecycleRoute(request)
    const resolution = yield* principalFrom(() => dependencies.resolvePrincipal(request))
    if (!isWorkspaceUuid(workspaceId)) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())

    const body = yield* readLifecycleBody(() => readJsonRequest(request))
    if (body === null || typeof body !== 'object' || Array.isArray(body))
      return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
    const input = body as Record<string, unknown>
    if (Object.keys(input).length !== 1 || input.confirmed !== true)
      return yield* Effect.fail(new WorkspaceRouteInvalidRequest())

    const outcome = yield* Effect.tryPromise({
      try: () =>
        dependencies.operations().workspaceArchive({
          confirmed: true,
          principal: resolution.principal,
          workspaceId,
        }),
      catch: (cause) => new LifecycleCommandFailed({ cause, resolution }),
    })
    if (!outcome.ok) {
      if (outcome.failure.reason === 'workspace_personal_protected')
        return yield* Effect.fail(
          new LifecycleRefusal({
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
        new LifecycleRefusal({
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
      catch: (cause) => new LifecycleCommandFailed({ cause, resolution }),
    })
  })
}
