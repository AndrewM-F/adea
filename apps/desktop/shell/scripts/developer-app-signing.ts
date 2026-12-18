// A stable code signature for the developer app (Adea (Dev), macOS only; never a release build).
//
// Electrobun's dev build leaves the bundle with only the linker's ad-hoc signature on its
// launcher: Info.plist is not bound, no resources are sealed, and the designated requirement is
// that one cdhash, which every Electrobun developer app on the Mac shares. macOS keeps a Screen
// Recording or Microphone grant against the designated requirement, so a grant made in System
// Settings never matched the shell reliably and "Allow it, then reopen ADEA" did nothing.
// Re-signing with a stable identity from the login keychain (`adea-local-codesign`, or
// ADEA_DEV_CODESIGN_IDENTITY) gives the bundle a designated requirement of its identifier plus
// that certificate, which survives every rebuild. Without the identity the build goes on as
// before, with one line saying why grants will not stick.
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

export const DEFAULT_DEV_CODESIGN_IDENTITY = 'adea-local-codesign'
export const DEV_CODESIGN_IDENTITY_VARIABLE = 'ADEA_DEV_CODESIGN_IDENTITY'

export type DeveloperSigningPlan =
  | { sign: false; reason: 'not_developer_app' | 'not_macos' | 'no_bundle' }
  | { sign: false; reason: 'no_identity'; identity: string; message: string }
  | { sign: true; identity: string; bundle: string; argv: string[] }

/** The identity name `security find-identity -v -p codesigning` lists, quoted, per line. */
export function listedIdentities(findIdentityOutput: string): string[] {
  return [...findIdentityOutput.matchAll(/^\s*\d+\)\s+[0-9A-F]{40}\s+"([^"]+)"/gm)].map(
    (match) => match[1]!
  )
}

/** What the build hook does for this bundle: the codesign argv, or why it skips. */
export function planDeveloperAppSigning(input: {
  developerApp: boolean
  platform: NodeJS.Platform
  env: Record<string, string | undefined>
  bundle: string | undefined
  identifier: string
  identities: string[]
}): DeveloperSigningPlan {
  if (!input.developerApp) return { sign: false, reason: 'not_developer_app' }
  if (input.platform !== 'darwin') return { sign: false, reason: 'not_macos' }
  if (!input.bundle) return { sign: false, reason: 'no_bundle' }
  const identity =
    input.env[DEV_CODESIGN_IDENTITY_VARIABLE]?.trim() || DEFAULT_DEV_CODESIGN_IDENTITY
  if (!input.identities.includes(identity))
    return {
      sign: false,
      reason: 'no_identity',
      identity,
      message:
        `Developer app left ad-hoc signed: no "${identity}" code-signing identity in the keychain, ` +
        `so Screen Recording and Microphone grants will not survive rebuilds. Create one, or set ` +
        `${DEV_CODESIGN_IDENTITY_VARIABLE} to an identity \`security find-identity -v -p codesigning\` lists.`,
    }
  return {
    sign: true,
    identity,
    bundle: input.bundle,
    // No hardened runtime: a dev build loads unsigned code (bun, the flat app files).
    argv: [
      'codesign',
      '--force',
      '--deep',
      '--sign',
      identity,
      '--identifier',
      input.identifier,
      input.bundle,
    ],
  }
}

/** The one real `.app` the build made (the "-dev.app" name beside it is a symlink). */
export function developerBundleIn(root: string): string | undefined {
  if (!existsSync(root)) return undefined
  return readdirSync(root)
    .filter((name) => name.endsWith('.app'))
    .map((name) => join(root, name))
    .find((path) => lstatSync(path).isDirectory())
}

/** The bundle's CFBundleIdentifier, read from its XML Info.plist. */
export function bundleIdentifier(bundle: string): string | undefined {
  const plist = join(bundle, 'Contents', 'Info.plist')
  if (!existsSync(plist)) return undefined
  return readFileSync(plist, 'utf8').match(
    /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/
  )?.[1]
}

/** Signs the developer bundle under `root` when it can; never fails the build. */
export function signDeveloperApp(input: {
  root: string
  developerApp: boolean
  env?: Record<string, string | undefined>
  log?: (line: string) => void
}): DeveloperSigningPlan {
  const log = input.log ?? ((line) => process.stdout.write(`${line}\n`))
  const env = input.env ?? process.env
  const found =
    input.developerApp && process.platform === 'darwin'
      ? spawnSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' })
      : undefined
  const bundle = input.developerApp ? developerBundleIn(input.root) : undefined
  const plan = planDeveloperAppSigning({
    developerApp: input.developerApp,
    platform: process.platform,
    env,
    bundle,
    identifier: (bundle && bundleIdentifier(bundle)) || 'dev.adea.desktop.live',
    identities: listedIdentities(found?.stdout ?? ''),
  })
  if (!plan.sign) {
    if (plan.reason === 'no_identity') log(plan.message)
    return plan
  }
  const [command, ...args] = plan.argv
  const signed = spawnSync(command!, args, { encoding: 'utf8' })
  if (signed.status === 0) log(`Signed the developer app with "${plan.identity}": ${plan.bundle}`)
  else
    log(
      `Developer app left ad-hoc signed: codesign failed (${(signed.stderr || signed.stdout).trim().split('\n').pop()})`
    )
  return plan
}
