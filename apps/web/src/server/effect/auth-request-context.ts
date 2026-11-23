/**
 * The auth request context as an Effect service (adea#285 C1). The Start adapter's context binds
 * the request helpers of this app; the port hands one to a route program per request, so the
 * program reads its context from the request it runs under rather than from a module-level import.
 */
import type { RequestContext } from '@adea-ai/auth/start'
import { Context, Effect, Layer } from 'effect'

import { createStartRequestContext } from '../auth-request-context'

export interface AuthRequestContextShape {
  /** A fresh context for this request. */
  readonly create: Effect.Effect<RequestContext>
}

export class AuthRequestContext extends Context.Service<
  AuthRequestContext,
  AuthRequestContextShape
>()('@adea/web/AuthRequestContext') {}

/** The live port: the app's Start request context, bound per request. */
export const authRequestContextLayer: Layer.Layer<AuthRequestContext> = Layer.succeed(
  AuthRequestContext,
  { create: Effect.sync(() => createStartRequestContext()) }
)
