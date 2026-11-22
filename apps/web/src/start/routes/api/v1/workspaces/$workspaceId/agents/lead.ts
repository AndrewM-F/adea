import { createFileRoute } from '@tanstack/solid-router'
import { ensureWorkspaceLead, getWorkspaceLeadForUser } from '@adea-ai/db'
import { Effect } from 'effect'
import { provideRequestDatabase } from '../../../../../../../server/database'
import { RequestDatabase } from '../../../../../../../server/effect/database'
import { withRequestScope } from '../../../../../../../server/request-scope'
import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import { runRequest, runWriteRequest } from '../../../../../../../server/effect/boundary'
import {
  admitWorkspaceRoute,
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnavailable,
} from '../../../../../../../server/effect/workspace-route'
import { projectAgentRouteMapping } from '../../../../../../../server/project-agent-request'
import { workspaceJsonResponse } from '../../../../../../../server/workspace-response'

/** Provisioning takes no fields: an empty JSON object, within 512 bytes, and nothing else. */
async function isEmptyObjectBody(request: Request): Promise<boolean> {
  try {
    if (Number(request.headers.get('content-length') ?? 0) > 512) return false
    const text = await request.text()
    if (text.length > 512) return false
    const body = JSON.parse(text)
    return (
      Boolean(body) &&
      typeof body === 'object' &&
      !Array.isArray(body) &&
      Object.keys(body).length === 0
    )
  } catch {
    return false
  }
}

function handle(request: Request, workspaceId: string, provision: boolean) {
  const program = provideRequestDatabase(
    Effect.gen(function* () {
      const resolution = yield* admitWorkspaceRoute(
        request,
        provision ? 'workspace.update' : 'workspace.read',
        workspaceId
      )
      if (provision && !(yield* Effect.promise(() => isEmptyObjectBody(request))))
        return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const requestDatabase = yield* RequestDatabase
      const database = yield* requestDatabase.client
      // Structural provisioning and reads do not call a model or resolve credentials.
      return yield* Effect.tryPromise({
        try: async () => {
          const lead = provision
            ? await ensureWorkspaceLead(database, workspaceId, resolution.principal)
            : await getWorkspaceLeadForUser(database, workspaceId, resolution.principal)
          return workspaceJsonResponse({ lead }, resolution, request, {
            headers: { 'cache-control': 'private, no-store' },
          })
        },
        catch: () => new WorkspaceRouteUnavailable(),
      })
    })
  )
  const options = { request, mapping: projectAgentRouteMapping(request) }
  return provision ? runWriteRequest(program, options) : runRequest(program, options)
}

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/agents/lead')({
  server: {
    handlers: {
      GET: ({ request, params }) =>
        withRequestScope(() => handle(request, params.workspaceId, false)),
      POST: ({ request, params }) =>
        withRequestScope(() => handle(request, params.workspaceId, true)),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
