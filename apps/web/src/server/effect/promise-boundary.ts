import { Cause, Effect, Exit, Option, Result } from 'effect'

/** A native transaction without an abort port settles before its owning scope can close. */
export const settledStep = <A>(evaluate: () => PromiseLike<A>): Effect.Effect<A> =>
  Effect.uninterruptible(Effect.promise(evaluate))

/** The original error value for legacy failure mappings, without exposing an Effect wrapper. */
export function effectFailure<E>(cause: Cause.Cause<E>): unknown {
  const expected = Cause.findErrorOption(cause)
  if (Option.isSome(expected)) return expected.value
  const defect = Cause.findDefect(cause)
  if (Result.isSuccess(defect)) return defect.success
  return Cause.squash(cause)
}

/** Native Promise ports keep the original failure values of their owned Effect program. */
export async function runEffectPromise<A, E>(
  program: Effect.Effect<A, E>,
  signal?: AbortSignal
): Promise<A> {
  signal?.throwIfAborted()
  const exit = await Effect.runPromiseExit(program, signal ? { signal } : undefined)
  if (Exit.isSuccess(exit)) return exit.value
  throw effectFailure(exit.cause)
}
