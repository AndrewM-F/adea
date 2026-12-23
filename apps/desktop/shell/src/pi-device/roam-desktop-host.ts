// The trusted shell may attach an independently verified staged Roam release.
// Until the release owner supplies one there is no selected host or launch.
import { realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'

import { ACTIVE_DESKTOP_PROFILE, assertProfileDataDir, desktopDataDir } from '../desktop-profile'
import type { DesktopIdentityAuthority } from '../dev-runtime/channel/identity'
import { createSelectedRoamHost } from './roam-selected-host'

/** Supplied by the trusted packaging owner, not a renderer, arbitrary
 * environment-supplied executable, PATH discovery or independent install.
 * The caller must already have verified release provenance and layout. */
type StagedRoamRelease = Readonly<{
  releaseRoot: string
  manifest: unknown
  packageMetadata: unknown
}>

/** @public Compose the Roam lifecycle with the same device/profile boundary
 * that the shell uses for its existing canonical identity. Opening the
 * owner does not start or select a host; callers must explicitly do so. */
export function createDesktopRoamHost(options: {
  release?: StagedRoamRelease
  identity: DesktopIdentityAuthority
  clientOnly: boolean
}) {
  const { release, identity, clientOnly } = options
  if (!release || clientOnly || !isAbsolute(release.releaseRoot)) return undefined
  if (process.platform !== 'linux' && process.platform !== 'darwin') return undefined
  try {
    assertProfileDataDir(ACTIVE_DESKTOP_PROFILE)
    const dataDir = desktopDataDir()
    if (!isAbsolute(dataDir)) return undefined
    const canonicalDataDir = realpathSync(dataDir)
    // A named profile cannot alias the default install's directory, even
    // when the explicit directory is a filesystem alias.
    if (ACTIVE_DESKTOP_PROFILE !== null) {
      const defaultDir = desktopDataDir({ ...process.env, ADEA_DATA_DIR: undefined })
      try {
        if (canonicalDataDir === realpathSync(defaultDir)) return undefined
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined
      }
    }
    return createSelectedRoamHost({
      profile: ACTIVE_DESKTOP_PROFILE,
      dataDir: canonicalDataDir,
      releaseRoot: release.releaseRoot,
      manifest: release.manifest,
      packageMetadata: release.packageMetadata,
      identity,
    })
  } catch {
    // The shell's existing backend and rollback path remain independent.
    return undefined
  }
}
