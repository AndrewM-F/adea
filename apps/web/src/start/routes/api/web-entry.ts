import { createFileRoute } from '@tanstack/solid-router'
import { Effect } from 'effect'
import { runRequest } from '../../../server/effect/boundary'
import { RuntimeConfig } from '../../../server/effect/runtime-config'
import { productionEntryAccessDependencies } from '../../../server/workspace-principal-edge'
import { readWorkspaceEntryAccess } from '../../../server/workspace-entry-access'

// This route has no expected failure: its only errors are defects, which runRequest rethrows.
const noExpectedFailure = (error: never): Response => error

// Never turn this per-request allowlist decision into a public/static cache.
const entryAccess = Effect.gen(function* () {
  const { environment } = yield* RuntimeConfig
  const access = yield* Effect.promise(() =>
    readWorkspaceEntryAccess(productionEntryAccessDependencies(environment))
  )
  return Response.json(
    { access },
    {
      status: access === 'allowed' ? 200 : access === 'sign-in' ? 401 : 403,
      headers: { 'Cache-Control': 'private, no-store', Vary: 'Cookie, Authorization' },
    }
  )
})

export const Route = createFileRoute('/api/web-entry')({
  server: {
    handlers: {
      GET: ({ request }) => runRequest(entryAccess, { request, mapping: noExpectedFailure }),
    },
  },
})
