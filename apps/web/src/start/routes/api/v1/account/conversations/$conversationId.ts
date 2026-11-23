import { createFileRoute } from '@tanstack/solid-router'

import { handleDesktopWorkspacePreflight } from '../../../../../../server/desktop-workspace'
import { runRequest } from '../../../../../../server/effect/boundary'
import {
  accountConversationProgram,
  accountRouteMapping,
} from '../../../../../../server/effect/account'

/**
 * One account-wide inbox conversation by stable id, for deep links (M11.03).
 * Denied and nonexistent are the same response: revoking participation or
 * membership makes the conversation 404 exactly like a missing id, without
 * leaking names or counts.
 */
export const Route = createFileRoute('/api/v1/account/conversations/$conversationId')({
  server: {
    handlers: {
      GET: async ({ request, params }) =>
        runRequest(accountConversationProgram(request, params), {
          request,
          mapping: accountRouteMapping(request),
        }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
