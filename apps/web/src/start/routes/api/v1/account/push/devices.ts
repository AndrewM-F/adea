import { createFileRoute } from '@tanstack/solid-router'

import { handleDesktopWorkspacePreflight } from '../../../../../../server/desktop-workspace'
import { accountRouteMapping } from '../../../../../../server/effect/account'
import { runWriteRequest } from '../../../../../../server/effect/boundary'
import { pushRegisterProgram } from '../../../../../../server/effect/push'

/** Registers this browser or phone for notifications, or changes its choices. */
export const Route = createFileRoute('/api/v1/account/push/devices')({
  server: {
    handlers: {
      POST: async ({ request }) =>
        runWriteRequest(pushRegisterProgram(request), {
          request,
          mapping: accountRouteMapping(request),
        }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
