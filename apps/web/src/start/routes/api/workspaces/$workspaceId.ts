import { createFileRoute } from '@tanstack/solid-router'
import { withRequestScope } from '../../../../server/request-scope'
import type { ApiWorkspaceResponse, ApiWorkspaceUpdateResponse } from '@adea-ai/api-client'
import { getWorkspaceForUser, listAgentsForUser, listTasksForUser } from '@adea-ai/db'
import { Effect } from 'effect'

import { applicationDatabase } from '../../../../server/database'
import { handleDesktopWorkspacePreflight } from '../../../../server/desktop-workspace'
import { runRequest, runWriteRequest } from '../../../../server/effect/boundary'
import {
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnavailable,
} from '../../../../server/effect/workspace-route'
import { applicationManagementOperations } from '../../../../server/management-composition'
import {
  authorizeLifecycle,
  guardLifecycleRoute,
  LifecycleRefusal,
  lifecycleMapping,
  readLifecycleBody,
  resolveLifecyclePrincipal,
} from '../../../../server/workspace-lifecycle-request'
import { parseWorkspaceUpdate } from '../../../../server/workspace-request'
import { workspaceJsonResponse } from '../../../../server/workspace-response'
import { readJsonRequest } from '../../../../server/bounded-request-body'

function throwCause(cause: unknown): never {
  throw cause
}

function getProgram(request: Request, workspaceId: string) {
  return Effect.gen(function* () {
    yield* guardLifecycleRoute(request)
    const resolution = yield* resolveLifecyclePrincipal(request)
    yield* authorizeLifecycle(resolution, 'workspace.read', workspaceId)

    const workspace = yield* Effect.promise(() =>
      getWorkspaceForUser(applicationDatabase(), workspaceId, resolution.principal)
    )
    if (!workspace) return yield* Effect.fail(new WorkspaceRouteUnavailable())

    const [agents, tasks] = yield* Effect.promise(() =>
      Promise.all([
        listAgentsForUser(applicationDatabase(), workspaceId, resolution.principal),
        listTasksForUser(applicationDatabase(), workspaceId, resolution.principal),
      ])
    )
    const response: ApiWorkspaceResponse = {
      workspace,
      agents,
      tasks,
    }

    return workspaceJsonResponse(response, resolution, request, {
      headers: { 'cache-control': 'private, no-store' },
    })
  })
}

function patchProgram(request: Request, workspaceId: string) {
  return Effect.gen(function* () {
    yield* guardLifecycleRoute(request)
    const resolution = yield* resolveLifecyclePrincipal(request)
    yield* authorizeLifecycle(resolution, 'workspace.update', workspaceId)

    const body = yield* readLifecycleBody(() => readJsonRequest(request))
    const parsed = parseWorkspaceUpdate(body)
    if (!parsed) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())

    const outcome = yield* Effect.promise(() =>
      applicationManagementOperations().workspaceUpdate({
        expectedVersion: parsed.expectedVersion,
        principal: resolution.principal,
        update: parsed.update,
        workspaceId,
      })
    )
    if (!outcome.ok) {
      if (outcome.failure.code === 'stale_revision')
        return yield* Effect.fail(
          new LifecycleRefusal({
            body: { code: 'workspace_version_conflict', message: 'Workspace version conflict' },
            resolution,
            status: 409,
          })
        )
      return yield* Effect.fail(new WorkspaceRouteUnavailable())
    }
    const response: ApiWorkspaceUpdateResponse = { workspace: outcome.value }
    return workspaceJsonResponse(response, resolution, request)
  })
}

function get(request: Request, workspaceId: string) {
  return runRequest(getProgram(request, workspaceId), {
    request,
    mapping: lifecycleMapping(request, throwCause),
  })
}

function patch(request: Request, workspaceId: string) {
  return runWriteRequest(patchProgram(request, workspaceId), {
    request,
    mapping: lifecycleMapping(request, throwCause),
  })
}

function options(request: Request) {
  return handleDesktopWorkspacePreflight(request)
}
export const Route = createFileRoute('/api/workspaces/$workspaceId')({
  server: {
    handlers: {
      GET: ({ request, params }) =>
        withRequestScope(async () => get(request, (await params).workspaceId)),
      PATCH: ({ request, params }) =>
        withRequestScope(async () => patch(request, (await params).workspaceId)),
      OPTIONS: ({ request }) => withRequestScope(() => options(request)),
    },
  },
})
