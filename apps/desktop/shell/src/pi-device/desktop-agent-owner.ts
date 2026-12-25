import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

type DesktopAgentOwner = 'legacy' | 'roam' | 'disabled'

/** Only the compiled, nonshipping Roam qualification build requests Roam.
 * Client-only mode never silently selects a different owner. */
export function selectDesktopAgentOwner(options: {
  clientOnly: boolean
  roamQualificationRequested: boolean
}): DesktopAgentOwner {
  if (options.roamQualificationRequested) {
    if (options.clientOnly) throw new Error('Roam qualification requires full-mode intent')
    return 'roam'
  }
  return options.clientOnly ? 'disabled' : 'legacy'
}

function inside(parent: string, path: string): boolean {
  const suffix = relative(parent, path)
  return suffix === '' || (suffix !== '..' && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix))
}

/** Nonshipping startup must never open the default or an existing legacy profile.
 * The native qualification runner precreates a fresh 0700 root and unique profile.
 * Refuse before preferences, vaults or local stores are opened, not after launch. */
export function assertFreshRoamQualificationProfile(
  profile: string | null,
  dataDir: string,
  defaultDir: string
): void {
  if (!profile || !/^roam-qualification-[a-f0-9]{8,13}$/.test(profile))
    throw new Error('Roam qualification requires a named qualification profile')
  if (!isAbsolute(dataDir) || !isAbsolute(defaultDir) || !process.getuid)
    throw new Error('Roam qualification requires a private canonical data directory')
  try {
    const root = resolve(dataDir)
    if (root !== dataDir) throw new Error('Roam qualification data directory not canonical')
    const stat = lstatSync(root)
    let canonicalDefault = resolve(defaultDir)
    try {
      canonicalDefault = realpathSync(canonicalDefault)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      // A missing default still cannot alias the qualification root through its parent.
      canonicalDefault = join(realpathSync(dirname(canonicalDefault)), basename(canonicalDefault))
    }
    if (
      !stat.isDirectory() ||
      stat.uid !== process.getuid() ||
      (stat.mode & 0o7777) !== 0o700 ||
      realpathSync(root) !== root ||
      inside(canonicalDefault, root) ||
      inside(root, canonicalDefault) ||
      readdirSync(root).length > 0
    ) {
      throw new Error('Roam qualification data directory not isolated')
    }
  } catch {
    throw new Error('Roam qualification requires a fresh private canonical data directory')
  }
}

// Only the accountless qualification bootstrap, fixed read status and its
// exclusive local Agent adapter may reach the bridge command registry.
const ROAM_QUALIFICATION_COMMANDS = new Set([
  'adea_app_version',
  'capability_snapshot',
  'desktop_auth_attempt_load',
  'desktop_dev_runtime_status',
  'desktop_identity_scope',
  'desktop_identity_startup_scope',
  'desktop_notice_open_take',
  'desktop_preferences_snapshot',
  'desktop_prompt_link_take',
  'desktop_startup_marks',
  'desktop_temporary_workspace_load',
  'desktop_user_session_load',
  'local_agent_request',
  'system_theme_snapshot',
  'window_opacity_snapshot',
])

export function roamQualificationAllowsInvoke(command: string): boolean {
  return ROAM_QUALIFICATION_COMMANDS.has(command)
}
