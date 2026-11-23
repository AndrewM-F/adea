/**
 * Server-only Effect services for one Worker request (adea#284).
 *
 * Each service is provided per request by `runRequest` (`./boundary`). None of them is a module
 * global: the request, its resources and its background work belong to one invocation, and two
 * concurrent requests never share them.
 */
import { Cause, Context, Effect, Exit, Layer, Scope } from 'effect'

import { runAfterResponse } from '../background-task'
import type { ControlPlaneClient } from './control-plane-port'
import type { RuntimeConfig } from './runtime-config'
import type { RequestAuthority } from './request-authority'
import type { WorkerBindings } from '../worker-bindings'

/** The incoming request. Its `signal` interrupts the request's program. */
export class RequestInfo extends Context.Service<RequestInfo, { readonly request: Request }>()(
  '@adea/web/RequestInfo'
) {}

/** The Worker bindings captured for this invocation. Read-only; `undefined` outside the Worker. */
export class WorkerEnv extends Context.Service<
  WorkerEnv,
  { readonly bindings: WorkerBindings | undefined }
>()('@adea/web/WorkerEnv') {}

/**
 * Request-owned resources. `acquire` ties a resource's release to the request scope, so it is
 * released exactly once when the request closes: after the handler returns, or later when a
 * streaming body that `retain()`ed the scope finishes. A resource acquired after the scope began
 * closing is released at once instead of leaking.
 */
export class RequestResources extends Context.Service<
  RequestResources,
  {
    readonly acquire: <A, E, R>(
      acquire: Effect.Effect<A, E, R>,
      release: (value: A) => Effect.Effect<unknown>
    ) => Effect.Effect<A, E, R>
  }
>()('@adea/web/RequestResources') {}

/**
 * Work that finishes after the response. It always has an owner (the Worker's `waitUntil`, through
 * `runAfterResponse`) and a failure is logged as `background_task_failure`, never dropped silently.
 * The work must already have its services provided.
 */
export class BackgroundWork extends Context.Service<
  BackgroundWork,
  { readonly run: (name: string, work: Effect.Effect<unknown, unknown>) => Effect.Effect<void> }
>()('@adea/web/BackgroundWork') {}

/** Every service `runRequest` provides. */
export type RequestServices =
  | RequestInfo
  | WorkerEnv
  | RequestResources
  | BackgroundWork
  | RequestAuthority
  | ControlPlaneClient
  | RuntimeConfig

export function requestInfoLayer(request: Request): Layer.Layer<RequestInfo> {
  return Layer.succeed(RequestInfo, { request })
}

export function workerEnvLayer(bindings: WorkerBindings | undefined): Layer.Layer<WorkerEnv> {
  return Layer.succeed(WorkerEnv, { bindings })
}

export function requestResourcesLayer(scope: Scope.Scope): Layer.Layer<RequestResources> {
  return Layer.succeed(RequestResources, {
    acquire: (acquire, release) =>
      Effect.acquireRelease(acquire, release).pipe(Scope.provide(scope)),
  })
}

/** Logs one background failure. Interruption is not a failure. */
export type BackgroundFailureLog = (entry: {
  readonly event: 'background_task_failure'
  readonly task: string
  readonly cause: string
}) => void

const consoleFailureLog: BackgroundFailureLog = (entry) => console.error(JSON.stringify(entry))

export function backgroundWorkLayer(
  log: BackgroundFailureLog = consoleFailureLog
): Layer.Layer<BackgroundWork> {
  return Layer.succeed(BackgroundWork, {
    run: (name, work) =>
      Effect.sync(() =>
        runAfterResponse(async () => {
          const exit = await Effect.runPromiseExit(work)
          if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
            log({ event: 'background_task_failure', task: name, cause: Cause.pretty(exit.cause) })
          }
        })
      ),
  })
}
