import { createFileRoute } from '@tanstack/solid-router'

import {
  desktopTrustedOrigins,
  handleDesktopWorkspacePreflight,
} from '../../../../../server/desktop-workspace'
import { runRequest } from '../../../../../server/effect/boundary'
import { accountRouteMapping, accountSummaryProgram } from '../../../../../server/effect/account'

/**
 * Counts-only unread status across every workspace the caller belongs to
 * (ADR 0011). No workspace permission is checked here: the query itself is
 * scoped to the caller's own memberships, so it can only ever describe
 * workspaces the caller could open.
 */
export const Route = createFileRoute('/api/v1/account/summary')({
  server: {
    handlers: {
      GET: async ({ request }) =>
        runRequest(accountSummaryProgram(request, desktopTrustedOrigins(process.env)), {
          request,
          mapping: accountRouteMapping,
        }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
