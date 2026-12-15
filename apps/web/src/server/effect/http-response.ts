import { Effect } from 'effect'
import { keepAliveUntil } from '../background-task'

/** The Worker retains late cleanup after the request's bounded acknowledgement window. */
function drainResponseCleanup(work: Promise<unknown>): Effect.Effect<void> {
  const observed = work.then(
    () => undefined,
    () => undefined
  )
  return Effect.promise(() => observed).pipe(
    Effect.interruptible,
    Effect.timeoutOrElse({
      duration: 5_000,
      orElse: () => Effect.sync(() => keepAliveUntil(observed)),
    })
  )
}

/** Owns even a fetch that resolves after interruption, until its body is consumed or transferred. */
export function scopedHttpResponse(fetchResponse: (signal: AbortSignal) => Promise<Response>) {
  return Effect.gen(function* () {
    const lease = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const controller = new AbortController()
        return {
          controller,
          pending: Promise.resolve().then(() => fetchResponse(controller.signal)),
          transferred: false,
        }
      }),
      (owned) =>
        Effect.suspend(() => {
          if (owned.transferred) return Effect.void
          owned.controller.abort()
          return drainResponseCleanup(
            owned.pending.then(async (response) => {
              if (response.body && !response.bodyUsed)
                await response.body.cancel().catch(() => undefined)
            })
          )
        })
    )
    const response = yield* Effect.tryPromise({ try: () => lease.pending, catch: (error) => error })
    return {
      response,
      transfer() {
        lease.transferred = true
        return response
      },
    }
  })
}

/** Reads JSON while retaining the body reader through cancellation acknowledgement. */
export function readHttpResponseJsonEffect(response: Response): Effect.Effect<unknown, unknown> {
  return Effect.scoped(
    Effect.gen(function* () {
      if (!response.body)
        return yield* Effect.try({ try: () => JSON.parse('') as unknown, catch: (error) => error })
      const reader = yield* Effect.acquireRelease(
        Effect.sync(() => response.body!.getReader()),
        (owned) =>
          Effect.suspend(() =>
            drainResponseCleanup(Promise.resolve().then(() => owned.cancel())).pipe(
              Effect.ensuring(Effect.sync(() => owned.releaseLock()))
            )
          )
      )
      const decoder = new TextDecoder()
      let text = ''
      for (;;) {
        const chunk = yield* Effect.tryPromise({
          try: () => reader.read(),
          catch: (error) => error,
        })
        if (chunk.done) break
        text += decoder.decode(chunk.value, { stream: true })
      }
      text += decoder.decode()
      return yield* Effect.try({ try: () => JSON.parse(text) as unknown, catch: (error) => error })
    })
  )
}
