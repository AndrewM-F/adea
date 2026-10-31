/**
 * The built-in Octy lead profile the device Pi host publishes on every start.
 *
 * The hosted Control Plane catalog does not hold this profile: the user's own
 * machine does, and it maps exactly this profile id and version (at whatever
 * per-Agent `profileRevision` Adea pins). It is therefore always available, and
 * no catalog round trip admits it. Any other pin keeps the hosted resolution.
 */
export const DEVICE_LEAD_PROFILE_PIN = Object.freeze({
  profileId: 'prf_01K8Z0CTYEAD0000000000000A',
  profileVersion: 'pfv_01K8Z0CTYEAD0000000000000A',
} as const)

/** True only for the exact built-in pin; never for a prefix, case variant or padded value. */
export function isDeviceLeadProfilePin(
  pin: Readonly<{ profileId: string; profileVersion: string }>
): boolean {
  return (
    pin.profileId === DEVICE_LEAD_PROFILE_PIN.profileId &&
    pin.profileVersion === DEVICE_LEAD_PROFILE_PIN.profileVersion
  )
}
