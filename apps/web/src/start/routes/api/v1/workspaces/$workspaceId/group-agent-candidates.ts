import { createFileRoute } from '@tanstack/solid-router'
import { listAuthorizedGroupAgentCandidates } from '@adea-ai/db'
import { Effect } from 'effect'

import { withRequestScope } from '../../../../../../server/request-scope'
import { provideRequestDatabase } from '../../../../../../server/database'
import { RequestDatabase } from '../../../../../../server/effect/database'
import { handleDesktopWorkspacePreflight } from '../../../../../../server/desktop-workspace'
import { runRequest } from '../../../../../../server/effect/boundary'
import {
  admitWorkspaceRoute,
  WorkspaceRouteInvalidRequest,
} from '../../../../../../server/effect/workspace-route'
import {
  listGroupAgentCandidates,
  parseGroupAgentCandidateScope,
} from '../../../../../../server/group-agent-candidates'
import { readCandidateSourceWorkspaceIds } from '../../../../../../server/group-grant-requests'
import { projectAgentRouteMapping } from '../../../../../../server/project-agent-request'
import { workspaceJsonResponse } from '../../../../../../server/workspace-response'

/**
 * GET the foreign Agents this workspace's groups may consider (#1178), from the source workspaces
 * named by repeated `sourceWorkspaceId` parameters. Only sources where the caller can update the
 * workspace contribute. A listing never enlists: `grantsEnlistment` is always false and the
 * issuer re-proves source authority under a lock when a group is saved. A refused or failed read is
 * `status: 'unavailable'` with no candidates, so it cannot be read as "none".
 */
function get(request: Request, workspaceId: string) {
  return runRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const database = yield* RequestDatabase
        const resolution = yield* admitWorkspaceRoute(request, 'workspace.read', workspaceId)
        const sourceWorkspaceIds = readCandidateSourceWorkspaceIds(new URL(request.url))
        if (!sourceWorkspaceIds) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        const scope = parseGroupAgentCandidateScope(
          { sourceWorkspaceIds, workspaceId },
          resolution.principal
        )
        if (!scope) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        const listing = yield* database.use((db) =>
          listGroupAgentCandidates(scope, {
            listCandidates: (validated) => listAuthorizedGroupAgentCandidates(db, validated),
          })
        )
        return workspaceJsonResponse(listing, resolution, request)
      })
    ),
    { request, mapping: projectAgentRouteMapping(request) }
  )
}

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/group-agent-candidates')({
  server: {
    handlers: {
      GET: ({ request, params }) => withRequestScope(() => get(request, params.workspaceId)),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
