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
// Every such name is built here and nowhere else.

/** The environment variable that names a non-default profile. */
export const DESKTOP_PROFILE_ENV = 'ADEA_PROFILE'

/** The default install's Herdr Core session. */
export const DEFAULT_CORE_SESSION = 'adea'

/** Lowercase letters, digits and hyphens, starting with a letter or digit, at most 32. */
const PROFILE_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/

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
  if (RESERVED_PROFILE_NAMES.has(value)) {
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

/** The OS credential-store service a profile uses for a default service name. */
export function credentialServiceName(base: string, profile: string | null): string {
  return profile === null ? base : `${base}.${profile}`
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
