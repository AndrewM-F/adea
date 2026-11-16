/** Admit an explicit immutable pin for an Agent write. */
import { isDeviceLeadProfilePin } from '@adea-ai/types'
import { ControlPlaneProxyError } from './control-plane-client'

/**
 * The built-in device lead pin is published by the user's own Pi host, so it is admitted without
 * a round trip. The workspace profile catalog and profile resolution are served only by a Local
 * Control Plane, never the hosted one, so every other pin is refused.
 */
export function admitAgentProfilePin(
  input: Readonly<{ profileId: string; profileVersion: string }>
): void {
  if (isDeviceLeadProfilePin(input)) return
  throw new ControlPlaneProxyError('CONTROL_PLANE_UNAVAILABLE', 'Control Plane is unavailable')
}
