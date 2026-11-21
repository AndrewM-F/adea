import { createFileRoute } from '@tanstack/solid-router'
import type { ApiWorkspaceCreateResponse } from '@adea-ai/api-client'
import {
  createWorkspaceWithOwner,
  ensureBootstrapWorkspaces,
  listWorkspacesForUser,
} from '@adea-ai/db'
import type { WorkspaceSceneId } from '@adea-ai/types'
import { Effect } from 'effect'

import { withRequestScope } from '../../../server/request-scope'
import { applicationDatabase } from '../../../server/database'
import { handleDesktopWorkspacePreflight } from '../../../server/desktop-workspace'
import { runRequest, runWriteRequest } from '../../../server/effect/boundary'
import {
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnavailable,
} from '../../../server/effect/workspace-route'
import {
  authorizeLifecycle,
  guardLifecycleRoute,
  lifecycleMapping,
  readLifecycleBody,
  resolveLifecyclePrincipal,
} from '../../../server/workspace-lifecycle-request'
import { workspaceJsonResponse } from '../../../server/workspace-response'
import { readJsonRequest } from '../../../server/bounded-request-body'

function isPersonalRootUnavailable(error: unknown) {
  return error instanceof Error && error.name === 'WorkspacePersonalRootUnavailableError'
}

function listProgram(request: Request) {
  return Effect.gen(function* () {
    yield* guardLifecycleRoute(request)
    const resolution = yield* resolveLifecyclePrincipal(request)
    const workspaces = yield* Effect.promise(() =>
      listWorkspacesForUser(applicationDatabase(), resolution.principal)
    )
    return workspaceJsonResponse(workspaces, resolution, request, {
      headers: { 'cache-control': 'private, no-store' },
    })
  })
}

function createProgram(request: Request) {
  return Effect.gen(function* () {
    yield* guardLifecycleRoute(request)
    const resolution = yield* resolveLifecyclePrincipal(request)
    yield* authorizeLifecycle(resolution, 'workspace.create', null)

    const idempotencyKey = request.headers.get('idempotency-key')?.trim()
    const body = yield* readLifecycleBody(() => readJsonRequest(request))
    // A JSON `null`, an array or a scalar body is not a workspace request. It is
    // refused as an invalid request, never read as an empty object.
    if (body === null || typeof body !== 'object' || Array.isArray(body))
      return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
    const candidate = body as Record<string, unknown>
    const name = typeof candidate.name === 'string' ? candidate.name.trim() : ''
    const scene = candidate.scene === undefined ? 'home' : candidate.scene
    if (
      !idempotencyKey ||
      idempotencyKey.length > 128 ||
      // The personal root's own creation key is reserved: a caller may never
      // claim the protected Home's identity for a workspace of its own.
      idempotencyKey.startsWith('personal:') ||
      ['default', 'default-home', 'default-work'].includes(idempotencyKey) ||
      !name ||
      name.length > 80 ||
      (scene !== 'home' && scene !== 'work')
    )
      return yield* Effect.fail(new WorkspaceRouteInvalidRequest())

    // The caller gets a protected Home before an optional workspace, so the
    // bootstrap runs first. A bootstrap that cannot establish one fails closed
    // instead of creating a workspace for a caller without a root.
    yield* Effect.tryPromise({
      try: () => ensureBootstrapWorkspaces(applicationDatabase(), resolution.principal),
      catch: (error) => error,
    }).pipe(
      Effect.catch((error) =>
        isPersonalRootUnavailable(error)
          ? Effect.fail(new WorkspaceRouteUnavailable())
          : Effect.die(error)
      )
    )
    const created = yield* Effect.promise(() =>
      createWorkspaceWithOwner(applicationDatabase(), {
        idempotencyKey,
        name,
        owner: resolution.principal,
        scene: scene as WorkspaceSceneId,
      })
    )
    const payload: ApiWorkspaceCreateResponse = created
    return workspaceJsonResponse(payload, resolution, request, {
      status: created.created ? 201 : 200,
    })
  })
}

function get(request: Request) {
  return runRequest(listProgram(request), {
    request,
    mapping: lifecycleMapping(request, throwCause),
  })
}

function post(request: Request) {
  return runWriteRequest(createProgram(request), {
    request,
    mapping: lifecycleMapping(request, throwCause),
  })
}

/** The list and create programs have no store step the family answers: a cause is a defect. */
function throwCause(cause: unknown): never {
  throw cause
}

function options(request: Request) {
  return handleDesktopWorkspacePreflight(request)
}
export const Route = createFileRoute('/api/workspaces')({
  server: {
    handlers: {
      GET: ({ request }) => withRequestScope(() => get(request)),
      POST: ({ request }) => withRequestScope(() => post(request)),
      OPTIONS: ({ request }) => withRequestScope(() => options(request)),
    },
  },
})
