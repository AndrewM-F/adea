/**
 * The one way a Worker request runs an Effect program (adea#284, D8).
 *
 * There is no process-wide runtime here: every call builds the request's own services from its
 * arguments and the current request scope, runs the program once, and maps the result once.
 * Success, expected failure, interruption and defect stay distinct:
 *
 * - success: the program's `Response`;
 * - expected failure: `mapping(error)`, the route family's single HTTP mapping;
 * - interruption (the client went away, `request.signal`): an empty 499 response;
 * - defect: the original thrown value is rethrown, so the Worker entry's existing fail-closed
 *   handling and logging still apply. A legacy `RequestAnsweredError` defect answers with its own
 *   response, as `withRequestScope` does.
 *
 * Resources acquired through `RequestResources` close with the request scope, not when the
 * program returns, so a streaming body that `retain()`ed the scope keeps them open.
 */
import { Cause, Effect, Exit, Layer, Option, Result } from 'effect'

import {
  currentRequestEffectScope,
  openRequestScope,
  RequestAnsweredError,
  type RequestScope,
} from '../request-scope'
import { workerBindings } from '../worker-bindings'
import {
  backgroundWorkLayer,
  requestInfoLayer,
  requestResourcesLayer,
  type RequestServices,
  workerEnvLayer,
} from './services'

/** Maps a route family's expected failures to HTTP. Exhaustive over `E` by type. */
type HttpMapping<E> = (error: E) => Response

export interface RunRequestOptions<E> {
  readonly request: Request
  readonly mapping: HttpMapping<E>
}

/** Status used when the client went away before the program finished. Nobody reads the body. */
/**
 * A step that may change state and has no cancellation signal, such as resolving the principal
 * (it can claim a temporary credential or provision a desktop principal). It runs to its end even
 * when the client goes away: an interrupted read waits for it to settle before the request scope
 * closes, so the step never outlives the resources it uses.
 */
export const settledStep = <A>(evaluate: () => PromiseLike<A>): Effect.Effect<A> =>
  Effect.uninterruptible(Effect.promise(evaluate))

export const CLIENT_CLOSED_STATUS = 499

/**
 * Runs `program` for `request`. Inside an open request scope (a route wrapped in
 * `withRequestScope`, or one holding `openRequestScope`), resources join that scope. Otherwise
 * `runRequest` opens a scope of its own and closes it when the program settles.
 */
export async function runRequest<E>(
  program: Effect.Effect<Response, E, RequestServices>,
  options: RunRequestOptions<E>
): Promise<Response> {
  return runOwned(program, options, true)
}

/**
 * {@link runRequest} for a route that writes durable state or sends outward. The client going away
 * (`request.signal`) does NOT interrupt the program: once a write has started it runs to its end,
 * exactly as the Promise handler it replaces did, and the response is produced even if nobody reads
 * it. Use it for every route that writes; reads use {@link runRequest}.
 */
export async function runWriteRequest<E>(
  program: Effect.Effect<Response, E, RequestServices>,
  options: RunRequestOptions<E>
): Promise<Response> {
  return runOwned(program, options, false)
}

async function runOwned<E>(
  program: Effect.Effect<Response, E, RequestServices>,
  options: RunRequestOptions<E>,
  interruptOnAbort: boolean
): Promise<Response> {
  const existing = currentRequestEffectScope()
  if (existing) return runInScope(program, options, existing, interruptOnAbort)
  const owned: RequestScope = openRequestScope()
  try {
    return await owned.run(() => {
      const scope = currentRequestEffectScope()
      if (!scope) throw new Error('A new request scope must be open')
      return runInScope(program, options, scope, interruptOnAbort)
    })
  } finally {
    await owned.end()
  }
}

async function runInScope<E>(
  program: Effect.Effect<Response, E, RequestServices>,
  options: RunRequestOptions<E>,
  scope: Parameters<typeof requestResourcesLayer>[0],
  interruptOnAbort: boolean
): Promise<Response> {
  const layer = Layer.mergeAll(
    requestInfoLayer(options.request),
    workerEnvLayer(workerBindings()),
    requestResourcesLayer(scope),
    backgroundWorkLayer()
  )
  const exit = await Effect.runPromiseExit(
    program.pipe(Effect.provide(layer)),
    interruptOnAbort ? { signal: options.request.signal } : undefined
  )
  return responseFromExit(exit, options.mapping)
}

/** Classifies one request's `Exit`. */
function responseFromExit<E>(exit: Exit.Exit<Response, E>, mapping: HttpMapping<E>): Response {
  if (Exit.isSuccess(exit)) return exit.value
  const expected = Cause.findErrorOption(exit.cause)
  if (Option.isSome(expected)) return mapping(expected.value)
  if (Cause.hasInterruptsOnly(exit.cause))
    return new Response(null, { status: CLIENT_CLOSED_STATUS })
  const defect = Cause.findDefect(exit.cause)
  if (Result.isSuccess(defect)) {
    if (defect.success instanceof RequestAnsweredError) return defect.success.response
    throw defect.success
  }
  throw Cause.squash(exit.cause)
}
