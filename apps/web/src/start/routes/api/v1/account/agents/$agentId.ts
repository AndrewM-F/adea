import { createFileRoute } from '@tanstack/solid-router'

import {
  desktopTrustedOrigins,
  handleDesktopWorkspacePreflight,
} from '../../../../../../server/desktop-workspace'
import { runRequest } from '../../../../../../server/effect/boundary'
import {
  accountAgentLookupProgram,
  accountRouteMapping,
} from '../../../../../../server/effect/account'

/**
 * One account-wide directory Agent by stable id, for deep links (M11.03).
 * Denied and nonexistent are the same response: the lookup is scoped to the
 * caller's own memberships, and invisible rows answer 404 like missing ones.
 */
export const Route = createFileRoute('/api/v1/account/agents/$agentId')({
  server: {
    handlers: {
      GET: async ({ request, params }) =>
        runRequest(accountAgentLookupProgram(request, desktopTrustedOrigins(process.env), params), {
          request,
          mapping: accountRouteMapping,
        }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
