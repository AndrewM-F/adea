import {
  canonicalBridgeOrigin,
  parseSimLaunchRequest,
  type SimLaunchIssueResult,
} from '@adea-ai/spatial/sim-bridge'
import { Cause, Effect } from 'effect'

import { readBoundedRequestBytesEffect } from './bounded-request-body'
import { runEffectPromise, settledStep } from './effect/promise-boundary'

export function simJsonBodyEffect(request: Request): Effect.Effect<unknown> {
  return Effect.gen(function* () {
    if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json'))
      return null
    // This protocol has always bounded actual bytes independently of a Content-Length claim.
    const body = yield* readBoundedRequestBytesEffect(
      { body: request.body, headers: new Headers() },
      4096
    )
    if (!body) return null
    return yield* Effect.try(() => JSON.parse(new TextDecoder().decode(body)) as unknown).pipe(
      Effect.catch(() => Effect.succeed(null))
    )
  })
}

const response = (body: unknown, status = 200) =>
  Response.json(body, {
    status,
    headers: { 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer' },
  })

/** HTTP composition around an authoritative issuer, never an entitlement decision itself. */
export function createSimApiEffect(options: {
  frameOrigin?: string | null
  allowLoopbackHttp?: boolean
  trustedHostOrigins: readonly string[]
  issue?: (request: Request, body: unknown) => Effect.Effect<SimLaunchIssueResult>
}) {
  const origin = canonicalBridgeOrigin(options.frameOrigin, options)
  return {
    configuration: () =>
      response({ frameOrigin: origin, allowLoopbackHttp: options.allowLoopbackHttp === true }),
    launch(request: Request) {
      return Effect.gen(function* () {
        if (!options.trustedHostOrigins.includes(request.headers.get('origin') ?? '')) {
          return response({ status: 'denied', reason: 'unauthenticated' }, 403)
        }
        const body = yield* simJsonBodyEffect(request)
        if (!parseSimLaunchRequest(body)) return response({ status: 'invalid_request' }, 400)
        // Missing authority must never become "all authenticated users are entitled".
        if (!origin || !options.issue)
          return response({ status: 'unavailable', reason: 'not_configured' })
        return yield* Effect.suspend(() => options.issue!(request, body)).pipe(
          Effect.map((issued) => response(issued)),
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause)
              ? Effect.failCause(cause)
              : Effect.succeed(response({ status: 'unavailable', reason: 'service_unavailable' }))
          )
        )
      })
    },
  }
}

/** The Promise facade stays at the native HTTP and injected issuer boundary. */
export function createSimApi(
  options: Omit<Parameters<typeof createSimApiEffect>[0], 'issue'> & {
    issue?: (request: Request, body: unknown) => Promise<SimLaunchIssueResult>
  }
) {
  const native = createSimApiEffect({
    ...options,
    issue: options.issue
      ? (request, body) => settledStep(() => options.issue!(request, body))
      : undefined,
  })
  return {
    configuration: native.configuration,
    launch: (request: Request) => runEffectPromise(native.launch(request)),
  }
}
