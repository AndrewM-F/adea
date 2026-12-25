// The first thing a packaged launch does about updates: settle one that another process is applying.
import { settlePackagedUpdateLaunch } from '@adea-ai/app-framework/packaged-update-startup'

import releaseConfig from '../../release-config.json' with { type: 'json' }

/** What `release-config.json`, shipped at `Resources/app` for gate recovery, must name. */
export const PACKAGED_IDENTITY = {
  slug: releaseConfig.releaseFeed.app,
  identifier: releaseConfig.appId,
  name: releaseConfig.appName,
} as const

/**
 * Runs before this process reads anything else from its app tree. A launch that lands in the swap
 * would run the old shell with the new version's files, so it waits for a live update helper and
 * recovers the launch gate a killed one left. `exit` means the tree was replaced and the installed
 * app was started instead of this one.
 */
export function settleUpdateLaunch(options: {
  entryDirectory: string
  /** Where the shell keeps `update-channel.json`. */
  stateDirectory: string
  log: (line: string) => void
  waitMs?: number
}): Promise<'start' | 'exit'> {
  return settlePackagedUpdateLaunch({
    entryDirectory: options.entryDirectory,
    dataDirectory: options.stateDirectory,
    identity: PACKAGED_IDENTITY,
    log: options.log,
    ...(options.waitMs === undefined ? {} : { waitMs: options.waitMs }),
  })
}
