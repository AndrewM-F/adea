import { routeFailureResponse } from '../../../../../../../server/effect/error-catalogue'
import { createFileRoute } from '@tanstack/solid-router'
import {
  createRuntimeNodeChallenge,
  listRuntimeNodesForUser,
  runtimeNodeIdsOwnedBy,
  RuntimeNodeError,
} from '@adea-ai/db'
import { Effect } from 'effect'

import { provideRequestDatabase } from '../../../../../../../server/database'
import { RequestDatabase } from '../../../../../../../server/effect/database'
import { runRequest, runWriteRequest } from '../../../../../../../server/effect/boundary'
import { admitMachineRoute } from '../../../../../../../server/group-member-machine-route'
import {
  workspaceRouteCommandStep,
  WorkspaceRouteInvalidRequest,
} from '../../../../../../../server/effect/workspace-route'
import {
  handleDesktopWorkspacePreflight,
  withDesktopWorkspaceCors,
} from '../../../../../../../server/desktop-workspace'
import { parseRuntimeNodeChallengeRequest } from '../../../../../../../server/runtime-node-request'
import {
  workspaceJsonResponse,
  workspaceUnavailableResponse,
} from '../../../../../../../server/workspace-response'
import { readJsonBodyEffect } from '../../../../../../../server/runtime-node-route'

function runtimeNodeRefusalResponse(request: Request, error: unknown) {
  if (error instanceof RuntimeNodeError) {
    return withDesktopWorkspaceCors(
      Response.json({ code: error.code, message: error.message }, { status: 409 }),
      request
    )
  }
  return workspaceUnavailableResponse(request)
}

function get(request: Request, workspaceId: string) {
  return runRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        // A member admitted to a group, without `runtime.invoke`, sees only their own machines,
        // which run their own group turns (#388).
        const { resolution, groupScoped } = yield* admitMachineRoute(request, workspaceId)
        const requestDatabase = yield* RequestDatabase
        const database = yield* requestDatabase.client
        return yield* workspaceRouteCommandStep(resolution, async () => {
          // A forgotten machine path is kept for audit but is no longer one of the machines.
          const listed = (await listRuntimeNodesForUser(database, workspaceId)).filter(
            (node) => !node.forgottenAt
          )
          const own = groupScoped
            ? await runtimeNodeIdsOwnedBy(database, workspaceId, resolution.principal.userId)
            : undefined
          const visible = own ? listed.filter((node) => own.has(node.id)) : listed
          const nodes = visible.map(({ forgottenAt: _forgottenAt, ...node }) => node)
          return workspaceJsonResponse({ nodes }, resolution, request, {
            headers: { 'cache-control': 'private, no-store' },
          })
        })
      })
    ),
    {
      request,
      mapping: (error) =>
        routeFailureResponse(error, request, (cause) => runtimeNodeRefusalResponse(request, cause)),
    }
  )
}

/** Open a pairing challenge for a machine's signed-in session. */
function post(request: Request, workspaceId: string) {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        // A member admitted to a group may pair their own machine to run their group turns (#388).
        const { resolution } = yield* admitMachineRoute(request, workspaceId)
        const body = yield* readJsonBodyEffect(request)
        const parsed = parseRuntimeNodeChallengeRequest(body)
        if (!parsed) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())

        const requestDatabase = yield* RequestDatabase
        const database = yield* requestDatabase.client
        return yield* workspaceRouteCommandStep(resolution, async () => {
          const challenge = await createRuntimeNodeChallenge(database, {
            createdByUserId: resolution.principal.userId,
            kind: parsed.kind,
            nonce:
              crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', ''),
            purpose: 'pair',
            workspaceId,
          })

          return workspaceJsonResponse({ challenge, node: null }, resolution, request, {
            headers: { 'cache-control': 'private, no-store' },
          })
        })
      })
    ),
    {
      request,
      mapping: (error) =>
        routeFailureResponse(error, request, (cause) => runtimeNodeRefusalResponse(request, cause)),
    }
  )
}

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/runtime-nodes/')({
  server: {
    handlers: {
      GET: ({ request, params }) => get(request, params.workspaceId),
      POST: ({ request, params }) => post(request, params.workspaceId),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
