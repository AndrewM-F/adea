import { createFileRoute } from '@tanstack/solid-router'

import { handleDesktopWorkspacePreflight } from '../../../../../server/desktop-workspace'
import { runRequest } from '../../../../../server/effect/boundary'
import {
  accountProfileProgram,
  accountProfileUpdateProgram,
  accountRouteMapping,
} from '../../../../../server/effect/account'

/**
 * The signed-in account's own profile: the name and photo shown for it on every machine it signs
 * in on. GET reads it; POST `{ name?, photo?: null }` sets or clears the name and clears the photo.
 * A guest session has none (403).
 */
export const Route = createFileRoute('/api/v1/account/profile')({
  server: {
    handlers: {
      GET: async ({ request }) =>
        runRequest(accountProfileProgram(request), {
          request,
          mapping: accountRouteMapping(request),
        }),
      POST: async ({ request }) =>
        runRequest(accountProfileUpdateProgram(request), {
          request,
          mapping: accountRouteMapping(request),
        }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})
