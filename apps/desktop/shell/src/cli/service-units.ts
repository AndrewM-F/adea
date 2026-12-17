// Where each platform's per-user service manager reads the `adea serve` unit. Shared by
// `adea service` (which writes it) and `adea update` (which keeps any release a unit still names).
import { homedir } from 'node:os'
import { join, posix } from 'node:path'

export const SYSTEMD_UNIT = 'adea.service'
export const LAUNCHD_LABEL = 'dev.adea.cli'
export const WINDOWS_TASK = 'Adea CLI'
export const WINDOWS_DIRECT_FIREWALL_RULE = 'Adea CLI Direct'

/** The unit file for `platform`; on Windows it lives in the data directory, so it needs one. */
export function serviceUnitPath(
  platform: NodeJS.Platform,
  options: Readonly<{ home?: string; dataDir?: string }> = {}
): string | undefined {
  const home = options.home ?? homedir()
  // A systemd or launchd path is a POSIX path, whichever platform computes it. The Windows script
  // sits in the data directory, so it takes this host's own form, like the directory itself.
  if (platform === 'linux') return posix.join(home, '.config', 'systemd', 'user', SYSTEMD_UNIT)
  if (platform === 'darwin')
    return posix.join(home, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`)
  if (platform === 'win32' && options.dataDir) return join(options.dataDir, 'cli', 'service.cmd')
  return undefined
}
