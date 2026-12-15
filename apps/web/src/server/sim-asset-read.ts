import { Data, Effect } from 'effect'

import { keepAliveUntil } from './background-task'
import type { SimPrivateAsset } from './sim-host'

// Bound both memory and the time for which a private read holds the authorization fence.
// Exports with larger individual files need an explicitly reviewed delivery design.
export const SIM_ASSET_MAX_BYTES = 16 * 1024 * 1024
const SIM_ASSET_READ_TIMEOUT_MS = 15_000

class SimAssetReadError extends Data.TaggedError('SimAssetReadError')<{
  readonly message: string
}> {}

/**
 * The program owns both a pending bucket answer and its body reader. The platform cannot cancel
 * a bucket lookup; a late body's cancellation is therefore handed to Worker waitUntil. Neither
 * that lookup nor a blocked stream cancellation may extend the authorization-fence deadline.
 */
export function readSimAssetWithDeadlineEffect(
  read: () => Promise<SimPrivateAsset | null>,
  timeoutMs = SIM_ASSET_READ_TIMEOUT_MS
): Effect.Effect<SimPrivateAsset | null, SimAssetReadError> {
  return Effect.scoped(
    Effect.gen(function* () {
      const lookup = yield* Effect.acquireRelease(
        Effect.sync(() => ({ pending: Promise.resolve().then(read), claimed: false })),
        (owned) =>
          Effect.sync(() => {
            if (owned.claimed) return
            keepAliveUntil(
              owned.pending
                .then((asset) => (asset ? new Response(asset.body).body?.cancel() : undefined))
                .catch(() => undefined)
            )
          })
      )
      const asset = yield* Effect.promise(() => lookup.pending)
      if (!asset) return null
      const stream = new Response(asset.body).body
      if (!stream)
        return yield* Effect.fail(new SimAssetReadError({ message: 'Sim asset has no body' }))
      const reader = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const acquired = stream.getReader()
          lookup.claimed = true
          return acquired
        }),
        (owned) =>
          Effect.sync(() => {
            keepAliveUntil(owned.cancel().catch(() => undefined))
            owned.releaseLock()
          })
      )
      const chunks: Uint8Array[] = []
      let size = 0
      for (;;) {
        const result = yield* Effect.promise(() => reader.read())
        if (result.done) break
        if (!(result.value instanceof Uint8Array))
          return yield* Effect.fail(new SimAssetReadError({ message: 'Invalid Sim asset chunk' }))
        size += result.value.byteLength
        if (size > SIM_ASSET_MAX_BYTES)
          return yield* Effect.fail(
            new SimAssetReadError({ message: 'Sim asset exceeds size limit' })
          )
        chunks.push(result.value)
      }
      const bytes = new Uint8Array(size)
      let offset = 0
      for (const chunk of chunks) {
        bytes.set(chunk, offset)
        offset += chunk.byteLength
      }
      return { body: bytes, contentType: asset.contentType }
    })
  ).pipe(
    Effect.timeoutOrElse({
      duration: timeoutMs,
      orElse: () => Effect.fail(new SimAssetReadError({ message: 'Sim asset read timed out' })),
    })
  )
}
