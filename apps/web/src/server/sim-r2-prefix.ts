import { Effect } from 'effect'

import { simPrivateAssetKey } from './sim-private-assets'
import {
  type SimR2Absent,
  SimR2Objects,
  type SimR2Bucket,
  type SimR2Object,
  SimR2PrefixRejected,
  runSimR2Facade,
} from './sim-r2-store'

/**
 * Reads one key under a fixed prefix through the port. A key that is not a safe key, or that carries
 * a percent escape, is refused before the port is asked.
 */
export function readSimPrefixedObject(
  key: string,
  prefix: string
): Effect.Effect<SimR2Object, SimR2Absent, SimR2Objects> {
  if (typeof key !== 'string' || key.includes('%') || simPrivateAssetKey(key) === null) {
    return Effect.fail(new SimR2PrefixRejected({ key: String(key) }))
  }
  return Effect.gen(function* () {
    const objects = yield* SimR2Objects
    return yield* objects.get(`${prefix}/${key}`)
  })
}

/**
 * Limit adapter lookups to one fixed object-key prefix. This is application-level
 * confinement, not a bucket IAM restriction or a substitute for the private reader.
 */
export function createSimPrefixedBucket(bucket: SimR2Bucket, prefix: string): SimR2Bucket {
  if (!/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(prefix)) {
    throw new Error('Sim export prefix must contain only safe nonempty segments')
  }
  return {
    get(key) {
      // Percent escapes are refused even when their first decoding looks safe.
      return runSimR2Facade(readSimPrefixedObject(key, prefix), bucket)
    },
  }
}
