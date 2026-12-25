import { createFileRoute } from '@tanstack/solid-router'
import type { ApiReadStateResponse } from '@adea-ai/api-client'
import { markChannelReadState } from '@adea-ai/db'
import { Effect } from 'effect'

import { provideRequestDatabase } from '../../../../../../../../server/database'
import { RequestDatabase } from '../../../../../../../../server/effect/database'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { runWriteRequest, runPromiseRequest } from '../../../../../../../../server/effect/boundary'
import { readStateRouteMapping } from '../../../../../../../../server/read-state-request'
import {
  admitWorkspaceRoute,
  workspaceRouteCommandStep,
} from '../../../../../../../../server/effect/workspace-route'
import { parseReadStateInput } from '../../../../../../../../server/read-state-request'
import { isUuid } from '../../../../../../../../server/task-request'
import { workspaceJsonResponse } from '../../../../../../../../server/workspace-response'
import { readJsonRequest } from '../../../../../../../../server/bounded-request-body'
import { WorkspaceRouteInvalidRequest } from '../../../../../../../../server/effect/error-catalogue'

type Context = { params: { channelId: string; workspaceId: string } }

function post(request: Request, { params }: Context) {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const database = yield* RequestDatabase
        const { channelId, workspaceId } = yield* Effect.promise(async () => params)
        const resolution = yield* admitWorkspaceRoute(
          request,
          'workspace.update',
          workspaceId,
          isUuid(channelId)
        )
        const input = yield* Effect.tryPromise({
          try: async () => parseReadStateInput(await readJsonRequest(request)),
          catch: () => new WorkspaceRouteInvalidRequest(),
        })
        if (!input) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        const db = yield* database.client
        return yield* workspaceRouteCommandStep(resolution, async () => {
          const payload: ApiReadStateResponse = {
            readState: await markChannelReadState(
              db,
              workspaceId,
              channelId,
              resolution.principal,
              input.action,
              input.lastReadSequence
            ),
          }
          return workspaceJsonResponse(payload, resolution, request)
        })
      })
    ),
    { request, mapping: readStateRouteMapping(request) }
  )
}

export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/read-state/channels/$channelId'
)({
  server: {
    handlers: {
      POST: ({ request, params }) => runPromiseRequest(request, () => post(request, { params })),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
