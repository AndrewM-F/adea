import { Effect } from 'effect'
import { HostOperationFailure } from './host-effect.ts'

/** Give cooperative I/O its acknowledgement window without trapping host shutdown forever. */
function drain(pending: Promise<unknown>, timeoutMs: number): Effect.Effect<void> {
  const observed = pending.then(
    () => undefined,
    () => undefined
  )
  return Effect.promise(() => observed).pipe(
    Effect.interruptible,
    Effect.timeoutOrElse({ duration: timeoutMs, orElse: () => Effect.void })
  )
}

/** Owns a pending response before dispatch, including cancellation of a late delivered body. */
export function scopedHostResponse<
  A extends { readonly body: ReadableStream<Uint8Array> | null; readonly bodyUsed?: boolean },
>(dispatch: (signal: AbortSignal) => Promise<A>, drainMs = 5_000) {
  return Effect.gen(function* () {
    const lease = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const controller = new AbortController()
        return { controller, pending: Promise.resolve().then(() => dispatch(controller.signal)) }
      }),
      (owned) =>
        Effect.suspend(() => {
          owned.controller.abort()
          // The continuation keeps a late answer observed even after the bounded drain finishes.
          return drain(
            owned.pending.then(async (response) => {
              if (response.body && !response.bodyUsed && !response.body.locked)
                await response.body.cancel().catch(() => undefined)
            }),
            drainMs
          )
        })
    )
    const response = yield* Effect.tryPromise({
      try: () => lease.pending,
      catch: (error) => new HostOperationFailure(error),
    })
    return { response, abort: () => lease.controller.abort() }
  })
}

/** The body lock always releases, including when a foreign cancel callback never acknowledges. */
export function scopedHostReader(
  body: ReadableStream<Uint8Array>,
  abort?: () => void,
  drainMs = 5_000
) {
  return Effect.acquireRelease(
    Effect.try({ try: () => body.getReader(), catch: (error) => new HostOperationFailure(error) }),
    (reader) =>
      Effect.suspend(() => {
        abort?.()
        const cancelled = Promise.resolve().then(() => reader.cancel())
        return drain(cancelled, drainMs).pipe(
          Effect.ensuring(Effect.sync(() => reader.releaseLock()))
        )
      })
  )
}
