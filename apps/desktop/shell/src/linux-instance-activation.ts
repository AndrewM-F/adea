import { existsSync } from 'node:fs'

import { desktopDataDir } from './desktop-profile'
import { activateRunningInstance, instanceSocketPath } from './single-instance'
import { launchUrl } from './url-scheme'

/** A Flatpak has its own XDG folders; Adea keeps its data in the computer's (flatpak-host.ts). */
function dataDirectory(): string {
  if (!existsSync('/.flatpak-info')) return desktopDataDir()
  return desktopDataDir({ ...process.env, XDG_DATA_HOME: process.env.HOST_XDG_DATA_HOME })
}

/**
 * Existing desktop activation, called from the Linux package launcher only on lock contention. A
 * link this launch was started with (the sign-in callback) goes to the running Adea.
 */
export async function requestRunningInstanceActivation(): Promise<boolean> {
  const socket = instanceSocketPath(dataDirectory())
  if (!socket) return false
  return activateRunningInstance(socket, undefined, launchUrl('adea'))
}
