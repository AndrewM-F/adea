import { createFileRoute } from '@tanstack/solid-router'

import { handleDesktopWorkspacePreflight } from '../../../../../server/desktop-workspace'
import { runRequest } from '../../../../../server/effect/boundary'
import { accountGlanceProgram, accountRouteMapping } from '../../../../../server/effect/account'

/** Two counts for the signed-in account's own phone. A sign-in that ended answers 401. */
export const Route = createFileRoute('/api/v1/account/glance')({
  server: {
    handlers: {
      GET: async ({ request }) =>
        runRequest(accountGlanceProgram(request), {
          request,
          mapping: accountRouteMapping(request),
        }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
