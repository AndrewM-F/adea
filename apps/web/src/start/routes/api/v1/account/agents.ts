import { createFileRoute } from '@tanstack/solid-router'

import { handleDesktopWorkspacePreflight } from '../../../../../server/desktop-workspace'
import { runRequest } from '../../../../../server/effect/boundary'
import { accountAgentsProgram, accountRouteMapping } from '../../../../../server/effect/account'

export const Route = createFileRoute('/api/v1/account/agents')({
  server: {
    handlers: {
      GET: async ({ request }) =>
        runRequest(accountAgentsProgram(request), {
          request,
          mapping: accountRouteMapping(request),
        }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
