import type { RequestContext } from '@adea-ai/auth/start'
import { Effect, Layer } from 'effect'

import { provideRequestDatabase } from '../../../../../server/database'
import { runWriteRequest, settledStep } from '../../../../../server/effect/boundary'
import { requestDatabaseOpener } from '../../../../../server/effect/database'
import { RuntimeConfig } from '../../../../../server/effect/runtime-config'
import { AuthDatabase, authDatabaseLayer } from '../../../../../server/effect/auth-database'
import {
  AuthRequestContext,
  authRequestContextLayer,
} from '../../../../../server/effect/auth-request-context'
import { createFileRoute } from '@tanstack/solid-router'
import { registerRequestCleanup } from '../../../../../server/request-scope'
import {
  createAuthServerAdapter,
  isAuthSessionUnavailable,
  parseDesktopAuthorizationRequest,
} from '@adea-ai/auth/server'
import { sessionUnavailableDocument } from '../../../../http-policy'

import { endReadSession } from '../../../../../server/auth-service'
import { isAllowedEmailIn } from '../../../../../server/allowed-emails'
import {
  desktopAuthorizationBroker,
  desktopPrincipalMapping,
  type DesktopAuthPorts,
} from '../../../../../server/desktop-auth'
import {
  canonicalDesktopAuthorizationUrl,
  createDesktopCompletionUrl,
  createDesktopErrorCompletionUrl,
  createDesktopSignInUrl,
  takeLinkError,
} from '../../../../../lib/desktop-auth-navigation'
import { resolveOrProvisionDesktopPrincipalEffect } from '../../../../../server/desktop-principal'
function getEffect(
  request: Request,
  databaseConnectionString: string | undefined,
  requestContext: RequestContext,
  ports: DesktopAuthPorts
) {
  return Effect.gen(function* () {
    // The sign-in page still gets the original address, and says that the link is dead.
    const opened = new URL(request.url)
    const authorization = parseDesktopAuthorizationRequest(
      takeLinkError(opened) ? new Request(opened) : request
    )
    // An installed build that predates the product's move still opens the old
    // host in the browser. Continue on the canonical origin, where the sign-in
    // and completion pages live; the shell's later API calls stay on the old host.
    const canonical = canonicalDesktopAuthorizationUrl(
      new URL(request.url),
      ports.environment.AUTH_BASE_URL
    )
    if (canonical) {
      return new Response(null, {
        status: 303,
        headers: { 'cache-control': 'no-store', location: canonical.toString() },
      })
    }
    const authentication = yield* settledStep(() =>
      createAuthServerAdapter(() => requestContext, undefined, {
        registerCleanup: registerRequestCleanup,
        databaseConnectionString,
        sessionEnded: endReadSession,
        // A desktop session outlives the browser one, so it is issued only from the durable session
        // row, never from the session-data cookie cache.
      })
        .refreshSession()
        // The sign-in page checks again and returns here, so an unread session may go there too.
        .catch(() => null)
    )
    if (!authentication) {
      const signIn = createDesktopSignInUrl(new URL(request.url))
      return new Response(null, {
        status: 303,
        headers: {
          'cache-control': 'no-store',
          location: `${signIn.pathname}${signIn.search}`,
        },
      })
    }
    // Account allowlist: when configured, only listed emails may start a
    // desktop session. Rejected accounts land on the early-access notice in
    // the browser, and the completion hash returns an error to the app so it
    // leaves the waiting state.
    if (!isAllowedEmailIn(authentication.profile.email, ports.environment)) {
      const completion = createDesktopErrorCompletionUrl(new URL(request.url), 'early_access')
      return new Response(null, {
        status: 303,
        headers: {
          'cache-control': 'no-store',
          location: `${completion.pathname}${completion.hash}`,
          'referrer-policy': 'no-referrer',
        },
      })
    }
    const principal = yield* resolveOrProvisionDesktopPrincipalEffect(
      authentication,
      desktopPrincipalMapping(ports.database)
    )
    if (!principal) return Response.json({ error: 'Forbidden' }, { status: 403 })

    const callback = yield* settledStep(() =>
      desktopAuthorizationBroker(ports.database()).issue({
        ...authorization,
        // Carried onto the session so the allowlist can be re-checked when the
        // session is RESOLVED, not only when it is issued. Without it, tightening
        // ADEA_ALLOWED_EMAILS left every already-issued desktop session working
        // until it expired.
        email: authentication.profile.email ?? null,
        providerExpiresAt: Date.parse(authentication.session.expiresAt),
        providerSessionId: authentication.session.id,
        userId: principal.userId,
      })
    )
    const completion = createDesktopCompletionUrl(new URL(request.url), callback)
    return new Response(null, {
      status: 303,
      headers: {
        'cache-control': 'no-store',
        location: `${completion.pathname}${completion.hash}`,
        'referrer-policy': 'no-referrer',
      },
    })
  }).pipe(
    Effect.catchDefect((error) =>
      Effect.succeed(
        isAuthSessionUnavailable(error)
          ? sessionUnavailableDocument(request)
          : Response.json({ error: 'Invalid desktop authorization request' }, { status: 400 })
      )
    )
  )
}
export const Route = createFileRoute('/api/auth/desktop/authorize')({
  server: {
    handlers: {
      GET: ({ request }) =>
        runWriteRequest(
          provideRequestDatabase(
            Effect.gen(function* () {
              const auth = yield* AuthDatabase
              const connection = yield* auth.connectionString
              const requestContext = yield* (yield* AuthRequestContext).create
              const database = yield* requestDatabaseOpener
              const { environment } = yield* RuntimeConfig
              return yield* getEffect(request, connection, requestContext, {
                database,
                environment,
              })
            }).pipe(Effect.provide(Layer.mergeAll(authDatabaseLayer, authRequestContextLayer)))
          ),
          { request, mapping: (error: never): Response => error }
        ),
    },
  },
})
