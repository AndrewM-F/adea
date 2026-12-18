import { Cause, Data, Effect, Exit, Option, Result } from 'effect'

export class HostOperationFailure extends Data.TaggedError('HostOperationFailure')<{
  readonly original: unknown
}> {
  constructor(original: unknown) {
    super({ original })
  }
}

/** A synchronous native operation, with its original failure retained for the caller. */
export const hostSync = <A>(operation: () => A): Effect.Effect<A, HostOperationFailure> =>
  Effect.try({ try: operation, catch: (error) => new HostOperationFailure(error) })

/** A native operation must settle before a surrounding resource can be released. */
export function hostNative<A>(
  operation: (signal: AbortSignal) => PromiseLike<A>
): Effect.Effect<A, HostOperationFailure> {
  return Effect.callback((resume, signal) => {
    let running: Promise<A>
    try {
      running = Promise.resolve(operation(signal))
    } catch (error) {
      resume(Effect.fail(new HostOperationFailure(error)))
      return
    }
    void running.then(
      (value) => resume(Effect.succeed(value)),
      (error) => resume(Effect.fail(new HostOperationFailure(error)))
    )
    return Effect.promise(() =>
      running.then(
        () => undefined,
        () => undefined
      )
    )
  })
}

/** Preserve the Promise callers' original error values at the host boundary. */
function unwrap<A, E>(exit: Exit.Exit<A, E>): A {
  if (Exit.isSuccess(exit)) return exit.value
  const error = Cause.findErrorOption(exit.cause)
  if (Option.isSome(error))
    throw error.value instanceof HostOperationFailure ? error.value.original : error.value
  const defect = Cause.findDefect(exit.cause)
  if (Result.isSuccess(defect)) throw defect.success
  throw Cause.squash(exit.cause)
}

/** A synchronous host program for synchronous callers, failing with the original error. */
export function runHostSync<A, E>(program: Effect.Effect<A, E>): A {
  return unwrap(Effect.runSyncExit(program))
}

export async function runHostEffect<A, E>(
  program: Effect.Effect<A, E>,
  signal?: AbortSignal
): Promise<A> {
  signal?.throwIfAborted()
  return unwrap(await Effect.runPromiseExit(program, signal ? { signal } : undefined))
}

type HostSignals = {
  exitCode?: NodeJS.Process['exitCode']
  on(signal: 'SIGINT' | 'SIGTERM', handler: () => void): void
  off(signal: 'SIGINT' | 'SIGTERM', handler: () => void): void
}

/** CLI signals interrupt the owned program and wait for its finalizers before exiting. */
export async function runHostMain<E>(
  program: Effect.Effect<void, E>,
  host: HostSignals = process
): Promise<void> {
  const controller = new AbortController()
  let exitCode: number | undefined
  const interrupt = () => {
    exitCode ??= 130
    controller.abort()
  }
  const terminate = () => {
    exitCode ??= 143
    controller.abort()
  }
  host.on('SIGINT', interrupt)
  host.on('SIGTERM', terminate)
  try {
    const exit = await Effect.runPromiseExit(program, { signal: controller.signal })
    if (exitCode !== undefined && Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
      host.exitCode = exitCode
      return
    }
    unwrap(exit)
  } finally {
    host.off('SIGINT', interrupt)
    host.off('SIGTERM', terminate)
  }
}
