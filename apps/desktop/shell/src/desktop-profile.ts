// The desktop profile: which Adea install this process is.
//
// The default install has no profile, and every per-machine name it uses —
// the Herdr Core session, the OS credential-store services — is the one it has
// always used, so existing installs keep reaching their terminals and secrets.
//
// A second instance (an acceptance or test run beside the real install) sets
// `ADEA_PROFILE=<name>`. Its data directory already differs (`ADEA_DATA_DIR`);
// the profile moves the per-machine names that live outside the data directory:
//
//   Herdr Core session   `adea`                          -> `adea-<name>`
//                        (Herdr Core keeps each session's server, socket and
//                        state apart, so the profile reaches its own core)
//   credential services  `com.adea.desktop[.<slot>]`     -> `com.adea.desktop[.<slot>].<name>`
//
// A run that sets only `ADEA_DATA_DIR` to a directory other than the default
// (an isolated test or certification run, or the Adea (Dev) developer app)
// still gets its own Herdr Core session, `adea-d<hash of the data directory>`,
// so its terminals never land in the default install's session. Its credential
// services stay the default install's (only a profile moves them), except the
// usage-limits keys: an isolated run never shares those with the default
// install, so they move to `<service>.d<hash of the data directory>`.
//
// Every such name is built here and nowhere else.
import { createHash } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { posix, resolve, win32 } from 'node:path'

/** The environment variable that names a non-default profile. */
export const DESKTOP_PROFILE_ENV = 'ADEA_PROFILE'

/** The environment variable that moves every file the shell keeps. */
export const DESKTOP_DATA_DIR_ENV = 'ADEA_DATA_DIR'

/** The default install's Herdr Core session. */
export const DEFAULT_CORE_SESSION = 'adea'

/** Lowercase letters, digits and hyphens, starting with a letter or digit, at most 32. */
const PROFILE_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/

/** Hex digits of the data directory's digest in its Herdr Core session name. */
const DATA_DIR_SESSION_DIGITS = 12
/** The shape of a data directory's session suffix: no profile may take it. */
const DATA_DIR_SESSION_SUFFIX = new RegExp(`^d[0-9a-f]{${DATA_DIR_SESSION_DIGITS}}$`)

/**
 * Names a profile may not take. A profile's credential service is the default
 * service with `.<name>` appended, so a profile named after an existing slot
 * (`com.adea.desktop` + `.dev-runtime`) would be the default install's slot.
 */
const RESERVED_PROFILE_NAMES: ReadonlySet<string> = new Set([
  'default',
  'adea',
  'dev-runtime',
  'pi-device',
  'local-content',
])

export class DesktopProfileError extends Error {
  override readonly name = 'DesktopProfileError'
}

/**
 * The profile a value names: `null` for the default install (unset or empty),
 * the name for a valid profile. Anything else is refused, never coerced, so a
 * typo can never fall back to the default install's terminals and secrets.
 */
export function parseDesktopProfile(value: string | undefined): string | null {
  if (value === undefined || value === '') return null
  if (!PROFILE_NAME.test(value)) {
    throw new DesktopProfileError(
      `${DESKTOP_PROFILE_ENV} must be 1-32 lowercase letters, digits or hyphens, starting with a letter or digit`
    )
  }
  if (RESERVED_PROFILE_NAMES.has(value) || DATA_DIR_SESSION_SUFFIX.test(value)) {
    throw new DesktopProfileError(`${DESKTOP_PROFILE_ENV}=${value} is reserved`)
  }
  return value
}

/** The profile this process runs as, read once from its environment. */
export function desktopProfileFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env
): string | null {
  return parseDesktopProfile(env[DESKTOP_PROFILE_ENV])
}

/** The Herdr Core session (`HC_SESSION`) a profile owns. */
export function coreSessionName(profile: string | null): string {
  return profile === null ? DEFAULT_CORE_SESSION : `${DEFAULT_CORE_SESSION}-${profile}`
}

type DataDirectoryState = 'unused' | 'populated' | 'unknown'

/**
 * The default install's data directory, as the shell resolves it with no `ADEA_DATA_DIR`. The
 * names follow the CLI's (`cli/state.ts`), without its " CLI" suffix:
 *
 *   - macOS: `~/Library/Application Support/Adea`
 *   - Windows: `%LOCALAPPDATA%\Adea` (default `~\AppData\Local\Adea`)
 *   - Linux and others: `$XDG_DATA_HOME/adea` (default `~/.local/share/adea`)
 *
 * An environment directory counts only when it is absolute, as the XDG spec requires; a relative
 * one would move with the working directory.
 *
 * Until 0.143 every platform used the macOS location, so an existing Linux or Windows install keeps
 * its data in `~/Library/Application Support/Adea`. A populated legacy directory remains in use
 * if the platform directory is missing or empty. Never override a populated or unreadable
 * platform directory. Nothing is moved or copied.
 */
export function defaultDesktopDataDir(
  home: string = process.env.HOME ?? homedir(),
  platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
  directoryState: (path: string) => DataDirectoryState = dataDirectoryState
): string {
  // Spelled with the target platform's separators, whatever host computes it.
  if (platform === 'darwin') return posix.join(home, 'Library/Application Support/Adea')
  const path = platform === 'win32' ? win32 : posix
  let current: string
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA
    current = win32.join(
      local && win32.isAbsolute(local) ? local : win32.join(home, 'AppData', 'Local'),
      'Adea'
    )
  } else {
    const data = env.XDG_DATA_HOME
    current = posix.join(
      data && posix.isAbsolute(data) ? data : posix.join(home, '.local', 'share'),
      'adea'
    )
  }
  const legacy = path.join(home, 'Library', 'Application Support', 'Adea')
  return directoryState(current) === 'unused' && directoryState(legacy) === 'populated'
    ? legacy
    : current
}

function dataDirectoryState(path: string): DataDirectoryState {
  try {
    return readdirSync(path).length === 0 ? 'unused' : 'populated'
  } catch (error) {
    // Do not infer that the current location is unused from a permission or I/O error,
    // or from finding a non-directory. Only an absent or successfully read empty root is unused.
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'unused' : 'unknown'
  }
}

/** The data directory the shell and the dev runtime use: a non-empty `ADEA_DATA_DIR`, else the default. */
export function desktopDataDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  return env[DESKTOP_DATA_DIR_ENV] || defaultDesktopDataDir(env.HOME ?? homedir(), platform, env)
}

/**
 * The data directory `env` names when it is not the default install's, resolved; `null` when
 * `ADEA_DATA_DIR` is unset, empty or names the default directory.
 */
export function isolatedDesktopDataDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform
): string | null {
  const dataDir = env[DESKTOP_DATA_DIR_ENV]
  if (!dataDir) return null
  const resolved = resolve(dataDir)
  return resolved === resolve(defaultDesktopDataDir(env.HOME ?? homedir(), platform, env))
    ? null
    : resolved
}

/**
 * Whether this process is an isolated run beside the real install: a named profile, or a data
 * directory other than the default install's. Such a run must never read the real install's
 * sign-ins to other tools (usage-limits.ts).
 */
function isolatedDesktopProfile(
  profile: string | null,
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  return profile !== null || isolatedDesktopDataDir(env) !== null
}

/** The variable the Adea (Dev) developer app's launcher sets (`apps/desktop/scripts/live.mjs`). */
const DEVELOPER_APP_ENV = 'ADEA_DEVELOPER_APP'

/**
 * Whether this process may read the sign-ins other tools keep on this machine (usage-limits.ts):
 * the default install, and the Adea (Dev) developer app. The developer app has its own data
 * directory, so `isolatedDesktopProfile` counts it as isolated, but it is the developer's everyday
 * app on their own machine, not a run beside it. A named profile, or any other data directory (an
 * acceptance or certification run), never reads them.
 */
export function readsHostSignIns(
  profile: string | null,
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  if (!isolatedDesktopProfile(profile, env)) return true
  return profile === null && env[DEVELOPER_APP_ENV] === '1'
}

/** `d<hex>`: the suffix an isolated data directory adds to the names it owns. */
function dataDirSuffix(dataDir: string): string {
  const digest = createHash('sha256').update(resolve(dataDir)).digest('hex')
  return `d${digest.slice(0, DATA_DIR_SESSION_DIGITS)}`
}

/** The Herdr Core session an isolated data directory owns: stable for the same directory. */
export function dataDirCoreSessionName(dataDir: string): string {
  return `${DEFAULT_CORE_SESSION}-${dataDirSuffix(dataDir)}`
}

/**
 * The Herdr Core session this process reaches: the profile's when one is named, otherwise the
 * isolated data directory's, otherwise the default install's `adea`.
 */
export function activeCoreSessionName(
  profile: string | null,
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  if (profile !== null) return coreSessionName(profile)
  const isolated = isolatedDesktopDataDir(env, platform)
  return isolated === null ? DEFAULT_CORE_SESSION : dataDirCoreSessionName(isolated)
}

/** The OS credential-store service a profile uses for a default service name. */
export function credentialServiceName(base: string, profile: string | null): string {
  return profile === null ? base : `${base}.${profile}`
}

/**
 * The OS credential-store service for a store that must follow the same isolation as
 * `isolatedDesktopProfile`: the profile's when one is named, otherwise the isolated data
 * directory's `<base>.d<hash>` (a suffix no profile may take), otherwise the default install's
 * `base`, unchanged.
 */
export function isolatedCredentialServiceName(
  base: string,
  profile: string | null,
  env: Readonly<Record<string, string | undefined>> = process.env
): string {
  if (profile !== null) return credentialServiceName(base, profile)
  const isolated = isolatedDesktopDataDir(env)
  return isolated === null ? base : `${base}.${dataDirSuffix(isolated)}`
}

/**
 * A named profile runs beside the default install, so it must bring its own
 * data directory: under the default one it would find the default install's
 * sealed state and look for its keys under the profile's credential services.
 */
export function assertProfileDataDir(
  profile: string | null,
  env: Readonly<Record<string, string | undefined>> = process.env
): void {
  if (profile !== null && !env.ADEA_DATA_DIR) {
    throw new DesktopProfileError(`${DESKTOP_PROFILE_ENV}=${profile} needs its own ADEA_DATA_DIR`)
  }
}

/** This process's profile. An invalid `ADEA_PROFILE` refuses to load. */
export const ACTIVE_DESKTOP_PROFILE: string | null = desktopProfileFromEnv()
