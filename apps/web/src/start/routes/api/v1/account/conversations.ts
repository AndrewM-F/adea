import { createFileRoute } from '@tanstack/solid-router'

import {
  desktopTrustedOrigins,
  handleDesktopWorkspacePreflight,
} from '../../../../../server/desktop-workspace'
import { runRequest } from '../../../../../server/effect/boundary'
import {
  accountConversationsProgram,
  accountRouteMapping,
} from '../../../../../server/effect/account'

/**
 * Account-wide conversation inbox (M11.03). No workspace is selected or
 * checked: the query is scoped to the caller's own memberships, project access
 * and private participation alone, so the results are identical no matter
 * which workspace is open.
 */
export const Route = createFileRoute('/api/v1/account/conversations')({
  server: {
    handlers: {
      GET: async ({ request }) =>
        runRequest(accountConversationsProgram(request, desktopTrustedOrigins(process.env)), {
          request,
          mapping: accountRouteMapping,
        }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
