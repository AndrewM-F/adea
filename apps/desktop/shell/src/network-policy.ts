// The one switch for Adea's non-essential network traffic: the requests the app makes on its own
// that no feature the person is using needs right now. Adea sends no telemetry, analytics or crash
// reports at all (docs/privacy.md); this switch also stops the few background reads that remain:
//
// - the idle check for a newer Adea release (off unless opted in, see below; the version dialog
//   still checks when the person opens it),
// - the npm registry read of each installed harness's newest version (only when Settings ›
//   Harnesses is open),
// - the models.dev price catalog for Usage's online prices (only once they are turned on).
//
// Catalog checks for installed apps run before loading those apps, at most once a day per
// relevant source. The idle release check is opt-in: it runs only when
// `ADEA_UPDATE_CHECK_WHEN_IDLE=1` or the managed policy says `{ "updateCheckWhenIdle": true }`, and
// never while the switch below is on.
//
// It is on when `DO_NOT_TRACK=1`, when `ADEA_DISABLE_NONESSENTIAL_TRAFFIC=1`, or when the managed
// policy file an administrator installs says `{ "nonessentialTraffic": false }`:
//
// - macOS: /Library/Application Support/Adea/policy.json
// - Linux: /etc/adea/policy.json
// - Windows: %ProgramData%\Adea\policy.json
//
// A Dock or Finder launch does not see shell environment variables, which is why the policy file
// exists: MDM tools can install it for every user.
import { fromHost } from './flatpak-host'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

type Env = Readonly<Record<string, string | undefined>>

const truthy = (value: string | undefined) =>
  value !== undefined && ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase())

/** Where an administrator installs the managed policy on this platform. */
function managedPolicyPath(
  platform: NodeJS.Platform = process.platform,
  env: Env = process.env
): string {
  if (platform === 'darwin') return '/Library/Application Support/Adea/policy.json'
  if (platform === 'win32') return join(env.ProgramData ?? 'C:\\ProgramData', 'Adea', 'policy.json')
  return fromHost('/etc/adea/policy.json')
}

type ManagedPolicy = Readonly<{ nonessentialTraffic?: unknown; updateCheckWhenIdle?: unknown }>

/** The managed policy file's object, or an empty one when it is missing, unreadable or not JSON. */
function managedPolicy(
  path: string,
  read: (path: string) => string = (file) => readFileSync(file, 'utf8')
): ManagedPolicy {
  try {
    const policy: unknown = JSON.parse(read(path))
    return typeof policy === 'object' && policy !== null ? (policy as ManagedPolicy) : {}
  } catch {
    return {}
  }
}

type PolicyInput = {
  env?: Env
  platform?: NodeJS.Platform
  read?: (path: string) => string
}

/** True when Adea must make no non-essential network request. */
export function nonessentialTrafficDisabled(input: PolicyInput = {}): boolean {
  const env = input.env ?? process.env
  if (truthy(env.DO_NOT_TRACK) || truthy(env.ADEA_DISABLE_NONESSENTIAL_TRAFFIC)) return true
  return (
    managedPolicy(managedPolicyPath(input.platform, env), input.read).nonessentialTraffic === false
  )
}

/**
 * True only when the person or an administrator opted in to the idle release check
 * (`ADEA_UPDATE_CHECK_WHEN_IDLE=1`, or `{ "updateCheckWhenIdle": true }` in the managed policy),
 * and non-essential traffic is not off. Without it, starting Adea asks the release feed nothing:
 * the version dialog checks when it is opened.
 */
export function idleUpdateCheckAllowed(input: PolicyInput = {}): boolean {
  if (nonessentialTrafficDisabled(input)) return false
  const env = input.env ?? process.env
  if (truthy(env.ADEA_UPDATE_CHECK_WHEN_IDLE)) return true
  return (
    managedPolicy(managedPolicyPath(input.platform, env), input.read).updateCheckWhenIdle === true
  )
}
