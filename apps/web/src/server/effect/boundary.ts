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
 *   response, as the Promise request scope did.
 *
 * Resources acquired through `RequestResources` close with the request scope, not when the
 * program returns, so a streaming body that `retain()`ed the scope keeps them open.
 */
import { Cause, Effect, Exit, Layer, Option, Result } from 'effect'

import {
  currentRequestEffectScope,
  openRequestScope,
  RequestAnsweredError,
  recordRequestFailure,
  type RequestScope,
} from '../request-scope'
import { workerBindings } from '../worker-bindings'
import { controlPlaneClientLayer } from './control-plane-port'
import { runtimeConfigLayer, runtimeEnvironment } from './runtime-config'
import { productionRequestAuthority, requestAuthorityLayer } from './request-authority'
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
 * Runs `program` for `request`. Inside an open request scope (a route that holds
 * `openRequestScope`), resources join that scope. Otherwise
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

/**
 * Runs a Promise-returning route handler at the boundary. It is the bridge for handlers that still
 * reach their store through the request scope (`the application database`, `registerRequestCleanup`)
 * rather than through the `RequestDatabase` service. It is `runWriteRequest` underneath, so it never
 * interrupts on client abort, exactly as the Promise request scope never did, and a `RequestAnsweredError`
 * still answers with its own response. The handler cannot fail with a mapped error, so the mapping
 * is unreachable.
 */
export function runPromiseRequest(
  request: Request,
  handler: () => PromiseLike<Response> | Response
): Promise<Response> {
  return runWriteRequest(
    Effect.promise(async () => handler()),
    {
      request,
      mapping: (error: never): Response => error,
    }
  )
}

/**
 * Runs one Promise step in a request scope of its own and returns its value. It is for background
 * work that must outlive the handler's scope, such as a step the handler schedules with
 * `BackgroundWork`: the step opens its own scope and closes it when it settles.
 */
export async function runRequestStep<T>(step: () => Promise<T> | T): Promise<T> {
  const owned = openRequestScope()
  try {
    return await owned.run(step)
  } catch (error) {
    recordRequestFailure(owned, error)
    // Only Response-returning work throws this, so the answer is the work's own type.
    if (error instanceof RequestAnsweredError) return error.response as T
    throw error
  } finally {
    await owned.end()
  }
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
  // The environment is read once, here at the edge, and handed to every port that needs it.
  const environment = runtimeEnvironment()
  const layer = Layer.mergeAll(
    requestInfoLayer(options.request),
    workerEnvLayer(workerBindings()),
    requestResourcesLayer(scope),
    backgroundWorkLayer(),
    requestAuthorityLayer(productionRequestAuthority(environment)),
    controlPlaneClientLayer,
    runtimeConfigLayer(environment)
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
