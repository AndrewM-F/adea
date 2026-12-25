import { Effect, Exit } from 'effect'
import {
  authOriginRefusal,
  deletionBodyRefusal,
  createBetterAuthService,
  createUnconfiguredDelivery,
  deliveryFailureResponse,
  trackAuthDeliveryFailures,
  withNoStore,
  type AuthEnvironment,
  type AuthServiceConsumer,
} from '@adea-ai/auth/server'

import { readBoundedTextEffect } from '../bounded-request-body'

/** Credentials, tokens and callback addresses: no auth request carries more than this. */
export const AUTH_BODY_MAX_BYTES = 64 * 1024

type RouteMethod = 'DELETE' | 'GET' | 'PATCH' | 'POST' | 'PUT'

/** The real Better Auth handler is a Promise API; the request lifecycle remains owned here. */
export function authRequestEffect(
  method: RouteMethod,
  request: Request,
  environment: AuthEnvironment,
  consumer: AuthServiceConsumer,
  createService: typeof createBetterAuthService = createBetterAuthService
): Effect.Effect<Response> {
  return Effect.uninterruptible(
    Effect.gen(function* () {
      const tracked = yield* Effect.sync(() =>
        trackAuthDeliveryFailures(consumer.delivery ?? createUnconfiguredDelivery())
      )
      const service = yield* Effect.sync(() =>
        createService(
          environment,
          tracked.delivery,
          consumer.databaseConnectionString,
          consumer.accountDeletion,
          consumer.passwordHasher,
          consumer.sessionEnded,
          consumer.passwordReset,
          consumer.clientAddressHeader
        )
      )
      const response = yield* Effect.exit(
        Effect.gen(function* () {
          const refusal = authOriginRefusal(method, request, service.config)
          if (refusal) return refusal
          const bounded = yield* boundedAuthRequest(request)
          if (bounded instanceof Response) return bounded
          if (method === 'POST' && new URL(request.url).pathname.endsWith('/delete-user')) {
            const body = yield* Effect.tryPromise({
              try: () => bounded.clone().json(),
              catch: () => null,
            }).pipe(Effect.catch(() => Effect.succeed(null)))
            const deletionRefusal = deletionBodyRefusal(body)
            if (deletionRefusal) return withNoStore(deletionRefusal)
          }
          const value = yield* Effect.promise(() => service.auth.handler(bounded))
          const result = withNoStore(value)
          return deliveryFailureResponse(request, result, tracked.failure()) ?? result
        })
      )
      const cleanup = yield* Effect.exit(Effect.promise(() => service.close()))
      if (Exit.isFailure(cleanup)) return yield* Effect.failCause(cleanup.cause)
      if (Exit.isFailure(response)) return yield* Effect.failCause(response.cause)
      return response.value
    })
  )
}

/**
 * The same request with its body already read. Better Auth reads a body whole, before it knows the
 * caller, so the limit is applied here first.
 */
function boundedAuthRequest(request: Request): Effect.Effect<Request | Response> {
  if (!request.body) return Effect.succeed(request)
  return readBoundedTextEffect(request, AUTH_BODY_MAX_BYTES).pipe(
    Effect.map((body): Request | Response => {
      const headers = new Headers(request.headers)
      headers.delete('content-length')
      return new Request(request.url, {
        method: request.method,
        headers,
        body,
        signal: request.signal,
      })
    }),
    Effect.catch((error) =>
      Effect.succeed(
        withNoStore(
          error.reason === 'too_large'
            ? Response.json({ error: 'Request body too large' }, { status: 413 })
            : Response.json({ error: 'Invalid request body' }, { status: 400 })
        )
      )
    )
  )
}
