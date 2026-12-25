// What a stored turn's `host` says when it is one of Pi Roam: `ROAM_TURN_HOST` for this machine's,
// and the same with a paired machine's id after it for the Roam there. Any other host is a paired
// machine's id, for its Pi host, or null for this machine's.
import { ROAM_TURN_HOST } from './roam-turns'

export const isRoamHost = (host: string | null | undefined): host is string =>
  host === ROAM_TURN_HOST || host?.startsWith(`${ROAM_TURN_HOST}:`) === true

/** The paired machine a host names, in its Pi host or its Roam; null for this machine. */
export const machineOfHost = (host: string): string | null => {
  if (!isRoamHost(host)) return host
  return host === ROAM_TURN_HOST ? null : host.slice(ROAM_TURN_HOST.length + 1)
}
