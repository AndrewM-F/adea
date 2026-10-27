import { simPrivateAssetKey } from './sim-private-assets'
import type { SimR2Bucket } from './sim-r2-store'

/**
 * Limit adapter lookups to one fixed object-key prefix. This is application-level
 * confinement, not a bucket IAM restriction or a substitute for the private reader.
 */
export function createSimPrefixedBucket(bucket: SimR2Bucket, prefix: string): SimR2Bucket {
  if (!/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(prefix)) {
    throw new Error('Sim export prefix must contain only safe nonempty segments')
  }
  return {
    async get(key) {
      // Percent escapes are refused even when their first decoding looks safe.
      if (typeof key !== 'string' || key.includes('%') || simPrivateAssetKey(key) === null) {
        return null
      }
      return await bucket.get(`${prefix}/${key}`)
    },
  }
}
