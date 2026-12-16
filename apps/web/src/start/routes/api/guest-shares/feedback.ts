import { createFileRoute } from '@tanstack/solid-router'

import { runWriteRequest } from '../../../../server/effect/boundary'
import {
  guestShareGuestProgram,
  guestShareRouteMapping,
} from '../../../../server/effect/guest-shares'

/** A guest leaves a sealed suggestion for the owner (#409); it waits for the owner and never runs. */
export const Route = createFileRoute('/api/guest-shares/feedback')({
  server: {
    handlers: {
      POST: async ({ request }) =>
        runWriteRequest(guestShareGuestProgram(request, 'feedback'), {
          request,
          mapping: guestShareRouteMapping(request),
        }),
    },
  },
})
