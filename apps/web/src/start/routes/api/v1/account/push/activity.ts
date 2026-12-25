import { createFileRoute } from '@tanstack/solid-router'

import { handleDesktopWorkspacePreflight } from '../../../../../../server/desktop-workspace'
import { accountRouteMapping } from '../../../../../../server/effect/account'
import { runWriteRequest } from '../../../../../../server/effect/boundary'
import { pushActivityProgram } from '../../../../../../server/effect/push'

/** Work the desktop app saw on its own machine, for the person's phones. */
export const Route = createFileRoute('/api/v1/account/push/activity')({
  server: {
    handlers: {
      POST: async ({ request }) =>
        runWriteRequest(pushActivityProgram(request), {
          request,
          mapping: accountRouteMapping(request),
        }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
