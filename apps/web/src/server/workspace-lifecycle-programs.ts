import type { WorkspaceRouteFailure } from './effect/workspace-route'
import type { RequestAuthority } from './effect/request-authority'
import type { RuntimeConfig } from './effect/runtime-config'
import type {
  ApiWorkspaceCreateResponse,
  ApiWorkspaceResponse,
  ApiWorkspaceUpdateResponse,
  ApiWorkspaceBootstrapResponse,
  ApiWorkspaceClaimResponse,
} from '@adea-ai/api-client'
import {
  createWorkspaceWithOwner,
  ensureBootstrapWorkspaces,
  listWorkspacesForUser,
  getWorkspaceForUser,
  listAgentsForUser,
  listTasksForUser,
  workspaceDeletionState,
  getUserDisplayName,
  claimTemporaryUserSessionForUser,
  reorderWorkspaces,
} from '@adea-ai/db'
import type { WorkspaceSceneId } from '@adea-ai/types'
import { Effect } from 'effect'
import { desktopTrustedOrigins, trustedDesktopWorkspaceRequest } from './desktop-workspace'
import { RequestDatabase } from './effect/database'
import {
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnavailable,
  WorkspaceRouteUnauthenticated,
} from './effect/workspace-route'
import {
  authorizeLifecycle,
  guardLifecycleRoute,
  readLifecycleBody,
  resolveLifecyclePrincipal,
  isWorkspaceUuid,
} from './workspace-lifecycle-request'
import { workspaceJsonResponse } from './workspace-response'
import { readJsonRequest } from './bounded-request-body'
import { WorkspaceRouteRefusal } from './effect/error-catalogue'
import { requestManagementOperations } from './management-composition'
import { parseWorkspaceUpdate, parseWorkspaceOrder } from './workspace-request'
import { digestTemporaryCredential, parseTemporaryCredential } from './temporary-session'

function isPersonalRootUnavailable(error: unknown) {
  return error instanceof Error && error.name === 'WorkspacePersonalRootUnavailableError'
}

export function workspaceListProgram(
  request: Request
): Effect.Effect<
  Response,
  WorkspaceRouteFailure,
  RequestAuthority | RequestDatabase | RuntimeConfig
> {
  return Effect.gen(function* () {
    yield* guardLifecycleRoute(request)
    const resolution = yield* resolveLifecyclePrincipal(request)
    const database = yield* RequestDatabase
    const workspaces = yield* database.use((db) => listWorkspacesForUser(db, resolution.principal))
    return workspaceJsonResponse(workspaces, resolution, request, {
      headers: { 'cache-control': 'private, no-store' },
    })
  })
}

export function workspaceCreateProgram(
  request: Request
): Effect.Effect<
  Response,
  WorkspaceRouteFailure,
  RequestAuthority | RequestDatabase | RuntimeConfig
> {
  return Effect.gen(function* () {
    yield* guardLifecycleRoute(request)
    const resolution = yield* resolveLifecyclePrincipal(request)
    yield* authorizeLifecycle(resolution, 'workspace.create', null)
    const database = yield* RequestDatabase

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
    const client = yield* database.client
    yield* Effect.tryPromise({
      try: () => ensureBootstrapWorkspaces(client, resolution.principal),
      catch: (error) => error,
    }).pipe(
      Effect.catch((error) =>
        isPersonalRootUnavailable(error)
          ? Effect.fail(new WorkspaceRouteUnavailable())
          : Effect.die(error)
      )
    )
    const created = yield* database.use((db) =>
      createWorkspaceWithOwner(db, {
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

export function workspaceDetailProgram(
  request: Request,
  workspaceId: string
): Effect.Effect<
  Response,
  WorkspaceRouteFailure,
  RequestAuthority | RequestDatabase | RuntimeConfig
> {
  return Effect.gen(function* () {
    yield* guardLifecycleRoute(request)
    const resolution = yield* resolveLifecyclePrincipal(request)
    yield* authorizeLifecycle(resolution, 'workspace.read', workspaceId)
    const database = yield* RequestDatabase

    const workspace = yield* database.use((db) =>
      getWorkspaceForUser(db, workspaceId, resolution.principal)
    )
    if (!workspace) return yield* Effect.fail(new WorkspaceRouteUnavailable())

    const [agents, tasks] = yield* database.use((db) =>
      Promise.all([
        listAgentsForUser(db, workspaceId, resolution.principal),
        listTasksForUser(db, workspaceId, resolution.principal),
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

export function workspaceUpdateProgram(
  request: Request,
  workspaceId: string
): Effect.Effect<
  Response,
  WorkspaceRouteFailure,
  RequestAuthority | RequestDatabase | RuntimeConfig
> {
  return Effect.gen(function* () {
    yield* guardLifecycleRoute(request)
    const resolution = yield* resolveLifecyclePrincipal(request)
    yield* authorizeLifecycle(resolution, 'workspace.update', workspaceId)

    const body = yield* readLifecycleBody(() => readJsonRequest(request))
    const parsed = parseWorkspaceUpdate(body)
    if (!parsed) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())

    const operations = yield* requestManagementOperations
    const outcome = yield* Effect.promise(() =>
      operations.workspaceUpdate({
        expectedVersion: parsed.expectedVersion,
        principal: resolution.principal,
        update: parsed.update,
        workspaceId,
      })
    )
    if (!outcome.ok) {
      if (outcome.failure.code === 'stale_revision')
        return yield* Effect.fail(
          new WorkspaceRouteRefusal({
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

export function workspaceDeletionStateProgram(
  request: Request,
  workspaceId: string
): Effect.Effect<
  Response,
  WorkspaceRouteFailure,
  RequestAuthority | RequestDatabase | RuntimeConfig
> {
  return Effect.gen(function* () {
    yield* guardLifecycleRoute(request)
    const resolution = yield* resolveLifecyclePrincipal(request)
    if (!isWorkspaceUuid(workspaceId)) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
    const database = yield* RequestDatabase
    const state = yield* database.use((db) =>
      workspaceDeletionState(db, workspaceId, resolution.principal)
    )
    if (!state) return yield* Effect.fail(new WorkspaceRouteUnavailable())
    return workspaceJsonResponse({ workspaceId, state }, resolution, request, {
      headers: { 'cache-control': 'no-store' },
    })
  })
}

export function workspaceReopenProgram(
  request: Request,
  workspaceId: string
): Effect.Effect<
  Response,
  WorkspaceRouteFailure,
  RequestAuthority | RequestDatabase | RuntimeConfig
> {
  return Effect.gen(function* () {
    yield* guardLifecycleRoute(request)
    const resolution = yield* resolveLifecyclePrincipal(request)
    const operations = yield* requestManagementOperations
    const outcome = yield* Effect.promise(() =>
      operations.workspaceReopen({
        principal: resolution.principal,
        workspaceId,
      })
    )
    if (!outcome.ok) return yield* Effect.fail(new WorkspaceRouteUnavailable())
    return workspaceJsonResponse({ workspace: outcome.value }, resolution, request)
  })
}

export function workspaceBootstrapProgram(
  request: Request
): Effect.Effect<
  Response,
  WorkspaceRouteFailure,
  RequestAuthority | RequestDatabase | RuntimeConfig
> {
  return Effect.gen(function* () {
    yield* guardLifecycleRoute(request)
    const resolution = yield* resolveLifecyclePrincipal(request, { createTemporary: true })
    yield* authorizeLifecycle(resolution, 'workspace.create', null)
    const database = yield* RequestDatabase
    const client = yield* database.client

    // The bootstrap is replay-safe: a repeated call for the same principal
    // converges on the same protected Home instead of minting a second one.
    // A bootstrap that cannot establish exactly one protected personal root has
    // not provisioned Home. Fail closed instead of handing back a session whose
    // workspace list omits it. Any other failure is a defect.
    const workspaces = yield* Effect.tryPromise({
      try: () => ensureBootstrapWorkspaces(client, resolution.principal),
      catch: (error) => error,
    }).pipe(
      Effect.catch((error) =>
        isPersonalRootUnavailable(error)
          ? Effect.fail(new WorkspaceRouteUnavailable())
          : Effect.die(error)
      )
    )
    const displayName = yield* database.use((db) => getUserDisplayName(db, resolution.principal))

    // Home is the caller's own protected personal root. It is the only workspace
    // this entry may activate: any other workspace in the list is shared with
    // the caller and is never their active workspace.
    const payload: ApiWorkspaceBootstrapResponse = {
      activeWorkspace: workspaces.find((workspace) => workspace.isPersonal) ?? null,
      principal: {
        ...(displayName ? { displayName } : {}),
        temporary: resolution.temporary,
        userId: resolution.principal.userId,
      },
      sessionRotated: resolution.sessionRotated,
      ...(resolution.createdCredential &&
      trustedDesktopWorkspaceRequest(request, desktopTrustedOrigins())
        ? { temporaryCredential: resolution.createdCredential }
        : {}),
      workspaces,
    }
    return workspaceJsonResponse(payload, resolution, request, {
      headers: { 'cache-control': 'no-store' },
    })
  })
}

export function workspaceClaimProgram(
  request: Request
): Effect.Effect<
  Response,
  WorkspaceRouteFailure,
  RequestAuthority | RequestDatabase | RuntimeConfig
> {
  return Effect.gen(function* () {
    yield* guardLifecycleRoute(request)
    if (!trustedDesktopWorkspaceRequest(request, desktopTrustedOrigins()))
      return yield* Effect.fail(new WorkspaceRouteUnavailable())

    const resolution = yield* resolveLifecyclePrincipal(request)
    if (resolution.temporary) return yield* Effect.fail(new WorkspaceRouteUnauthenticated())
    const credential = parseTemporaryCredential(request.headers.get('x-adea-temporary-session'))
    if (!credential) return yield* Effect.fail(new WorkspaceRouteUnavailable())

    // Any failure of the claim, its digest included, answers the same 404.
    const database = yield* RequestDatabase
    const client = yield* database.client
    yield* Effect.tryPromise({
      try: async () => {
        await claimTemporaryUserSessionForUser(client, {
          credentialDigest: await digestTemporaryCredential(credential),
          target: resolution.principal,
        })
      },
      catch: () => new WorkspaceRouteUnavailable(),
    })
    const payload: ApiWorkspaceClaimResponse = { claimed: true }
    return workspaceJsonResponse(payload, resolution, request, {
      headers: { 'cache-control': 'no-store' },
    })
  })
}

function isOrderConflict(error: unknown) {
  return error instanceof Error && error.message === 'Workspace order conflict'
}

export function workspaceReorderProgram(
  request: Request
): Effect.Effect<
  Response,
  WorkspaceRouteFailure,
  RequestAuthority | RequestDatabase | RuntimeConfig
> {
  return Effect.gen(function* () {
    yield* guardLifecycleRoute(request)
    const resolution = yield* resolveLifecyclePrincipal(request)
    const body = yield* readLifecycleBody(() => readJsonRequest(request))
    const ids = parseWorkspaceOrder(body)
    if (!ids) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
    const database = yield* RequestDatabase
    const client = yield* database.client
    // Only an order conflict is answered; any other failure is a defect and rethrows unchanged.
    const workspaces = yield* Effect.tryPromise({
      try: () => reorderWorkspaces(client, resolution.principal, ids),
      catch: (cause) => cause,
    }).pipe(
      Effect.catch((cause) =>
        isOrderConflict(cause)
          ? Effect.fail(
              new WorkspaceRouteRefusal({
                body: {
                  code: 'workspace_order_conflict',
                  message: 'Your workspace list changed. Refresh it and try again.',
                },
                resolution,
                status: 409,
              })
            )
          : Effect.die(cause)
      )
    )
    return workspaceJsonResponse(workspaces, resolution, request, {
      headers: { 'cache-control': 'private, no-store' },
    })
  })
}
