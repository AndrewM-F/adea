import type { AgentHqDatabase } from '@adea-ai/db'
import type { WorkspacePrincipalResolution } from './workspace-principal'
import {
  deleteWorkspace,
  beginWorkspaceDeletion,
  WorkspaceCleanupRequiredError,
  WorkspacePersonalProtectedError,
  listWorkspacesForUser,
  WorkspaceVersionConflictError,
} from '@adea-ai/db'
import type { ApiWorkspaceDeleteResponse } from '@adea-ai/api-client'
import { Effect } from 'effect'
import { desktopTrustedOrigins, trustedDesktopWorkspaceRequest } from './desktop-workspace'
import {
  parseWorkspaceDeletion,
  workspaceDeletionOriginAllowed,
} from './workspace-deletion-request'
import { runWriteRequest } from './effect/boundary'
import { WorkspaceRouteInvalidRequest } from './effect/workspace-route'
import {
  guardLifecycleRoute,
  isWorkspaceUuid,
  LifecycleCommandFailed,
  LifecycleForbidden,
  lifecycleMapping,
  principalFrom,
  readLifecycleBody,
} from './workspace-lifecycle-request'
import { workspaceJsonResponse, workspaceUnavailableResponse } from './workspace-response'
import { readJsonRequest } from './bounded-request-body'

type DeletionDependencies = Readonly<{
  database(): AgentHqDatabase
  resolvePrincipal(request: Request): Promise<WorkspacePrincipalResolution | null>
}>

/** Answers a failed deletion with the family's own table, exactly as its catch always did. */
function deletionFailureResponse(
  cause: unknown,
  resolution: WorkspacePrincipalResolution,
  request: Request
): Response {
  if (cause instanceof WorkspacePersonalProtectedError)
    return workspaceJsonResponse(
      { code: 'workspace_personal_protected', message: cause.message },
      resolution,
      request,
      { status: 409, headers: { 'cache-control': 'no-store' } }
    )
  if (cause instanceof WorkspaceCleanupRequiredError)
    return workspaceJsonResponse(
      { message: cause.message, code: 'workspace_deletion_cleanup_required' },
      resolution,
      request,
      { status: 409, headers: { 'cache-control': 'no-store' } }
    )
  if (cause instanceof WorkspaceVersionConflictError)
    return workspaceJsonResponse(
      {
        code: 'workspace_version_conflict',
        message: 'Workspace changed. Check its current name and confirm again.',
      },
      resolution,
      request,
      { status: 409 }
    )
  if (cause instanceof Error && cause.message === 'Workspace unavailable')
    return workspaceUnavailableResponse(request)
  return workspaceJsonResponse(
    { code: 'workspace_deletion_failed', message: 'Workspace could not be deleted. Try again.' },
    resolution,
    request,
    { status: 500 }
  )
}

/** One store step or response whose failure the deletion table answers. */
const step = <A>(resolution: WorkspacePrincipalResolution, run: () => A | Promise<A>) =>
  Effect.tryPromise({
    try: async () => await run(),
    catch: (cause) => new LifecycleCommandFailed({ cause, resolution }),
  })

function deletionProgram(
  request: Request,
  workspaceId: string,
  dependencies: DeletionDependencies
) {
  return Effect.gen(function* () {
    yield* guardLifecycleRoute(request)
    if (!workspaceDeletionOriginAllowed(request))
      return yield* Effect.fail(new LifecycleForbidden())
    const resolution = yield* principalFrom(() => dependencies.resolvePrincipal(request))
    if (!isWorkspaceUuid(workspaceId)) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
    const body = yield* readLifecycleBody(() => readJsonRequest(request))
    const input = parseWorkspaceDeletion(body)
    if (!input) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())

    const device = yield* step(resolution, () =>
      trustedDesktopWorkspaceRequest(request, desktopTrustedOrigins())
    )
    if ((body as { phase?: unknown }).phase === 'prepare') {
      if (!device) return yield* Effect.fail(new LifecycleForbidden())
      yield* step(resolution, () =>
        beginWorkspaceDeletion(dependencies.database(), workspaceId, resolution.principal, input)
      )
      return yield* step(resolution, () =>
        workspaceJsonResponse({ workspaceId, cleanupPending: true }, resolution, request, {
          headers: { 'cache-control': 'no-store' },
        })
      )
    }
    yield* step(resolution, () =>
      deleteWorkspace(dependencies.database(), workspaceId, resolution.principal, {
        ...input,
        device,
      })
    )
    const workspaces = yield* step(resolution, () =>
      listWorkspacesForUser(dependencies.database(), resolution.principal)
    )
    const payload: ApiWorkspaceDeleteResponse = { deleted: true, workspaceId, workspaces }
    return yield* step(resolution, () => workspaceJsonResponse(payload, resolution, request))
  })
}

export async function workspaceDeletionPost(
  request: Request,
  workspaceId: string,
  dependencies: DeletionDependencies
) {
  return runWriteRequest(deletionProgram(request, workspaceId, dependencies), {
    request,
    mapping: lifecycleMapping(request, (cause, resolution) =>
      deletionFailureResponse(cause, resolution, request)
    ),
  })
}
