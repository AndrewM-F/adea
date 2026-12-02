import { desktopDataDir } from './desktop-profile'
import { activateRunningInstance, instanceSocketPath } from './single-instance'

/** Existing desktop activation, called from the Linux package launcher only on lock contention. */
export async function requestRunningInstanceActivation(): Promise<boolean> {
  const socket = instanceSocketPath(desktopDataDir())
  return socket ? activateRunningInstance(socket) : false
}
