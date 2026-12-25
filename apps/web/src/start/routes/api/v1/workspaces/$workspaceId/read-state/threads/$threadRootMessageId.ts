import { createFileRoute } from '@tanstack/solid-router'
import type { ApiReadStateResponse } from '@adea-ai/api-client'
import { markThreadReadState } from '@adea-ai/db'
import { Effect } from 'effect'

import { provideRequestDatabase } from '../../../../../../../../server/database'
import { RequestDatabase } from '../../../../../../../../server/effect/database'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { runWriteRequest, runPromiseRequest } from '../../../../../../../../server/effect/boundary'
import {
  parseReadStateInput,
  readStateRouteMapping,
} from '../../../../../../../../server/read-state-request'
import {
  admitWorkspaceRoute,
  workspaceRouteCommandStep,
} from '../../../../../../../../server/effect/workspace-route'
import { isUuid } from '../../../../../../../../server/task-request'
import { workspaceJsonResponse } from '../../../../../../../../server/workspace-response'
import { readJsonRequest } from '../../../../../../../../server/bounded-request-body'
import { WorkspaceRouteInvalidRequest } from '../../../../../../../../server/effect/error-catalogue'

type Context = { params: { threadRootMessageId: string; workspaceId: string } }

function post(request: Request, { params }: Context) {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const database = yield* RequestDatabase
        const { threadRootMessageId, workspaceId } = yield* Effect.promise(async () => params)
        const resolution = yield* admitWorkspaceRoute(
          request,
          'workspace.update',
          workspaceId,
          isUuid(threadRootMessageId)
        )
        const input = yield* Effect.tryPromise({
          try: async () =>
            parseReadStateInput(await readJsonRequest(request), { requireChannelId: true }),
          catch: () => new WorkspaceRouteInvalidRequest(),
        })
        const channelId = input?.channelId
        if (!input || !channelId) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        const db = yield* database.client
        return yield* workspaceRouteCommandStep(resolution, async () => {
          const payload: ApiReadStateResponse = {
            readState: await markThreadReadState(
              db,
              workspaceId,
              channelId,
              threadRootMessageId,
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
  '/api/v1/workspaces/$workspaceId/read-state/threads/$threadRootMessageId'
)({
  server: {
    handlers: {
      POST: ({ request, params }) => runPromiseRequest(request, () => post(request, { params })),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
