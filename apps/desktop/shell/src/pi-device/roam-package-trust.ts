// This trust anchor is absent in every ordinary source checkout and shipping
// build. Only the protected, isolated packaging owner may populate its scratch
// copy from the independently authenticated vendor and companion receipts.
import type { RoamPackageTrust } from './roam-packaged-release.ts'

export function trustedRoamPackage(): RoamPackageTrust | undefined {
  return undefined
}
