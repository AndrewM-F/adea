// The one switch for Adea's non-essential network traffic: the requests the app makes on its own
// that no feature the person is using needs right now. Adea sends no telemetry, analytics or crash
// reports at all (docs/privacy.md); this switch also stops the few background reads that remain:
//
// - the idle check for a newer Adea release (Settings › Updates still checks when asked),
// - the npm registry read of each installed harness's newest version,
// - the models.dev price catalog for Usage's online prices.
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
  return '/etc/adea/policy.json'
}

/** Whether the managed policy turns non-essential traffic off. A missing or unreadable file does not. */
function managedPolicyDisablesTraffic(
  path: string,
  read: (path: string) => string = (file) => readFileSync(file, 'utf8')
): boolean {
  try {
    const policy: unknown = JSON.parse(read(path))
    return (
      typeof policy === 'object' &&
      policy !== null &&
      (policy as { nonessentialTraffic?: unknown }).nonessentialTraffic === false
    )
  } catch {
    return false
  }
}

/** True when Adea must make no non-essential network request. */
export function nonessentialTrafficDisabled(
  input: {
    env?: Env
    platform?: NodeJS.Platform
    read?: (path: string) => string
  } = {}
): boolean {
  const env = input.env ?? process.env
  if (truthy(env.DO_NOT_TRACK) || truthy(env.ADEA_DISABLE_NONESSENTIAL_TRAFFIC)) return true
  return managedPolicyDisablesTraffic(managedPolicyPath(input.platform, env), input.read)
}
