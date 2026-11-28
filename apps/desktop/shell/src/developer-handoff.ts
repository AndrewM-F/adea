// The developer app's bundle ("Adea (Dev).app", built in apps/desktop/shell/build.noindex) only
// works when `bun run desktop:live` started it: that runner starts the Vite dev server the window
// loads and passes the shell its address. macOS can still start the bundle on its own, from a
// Dock icon pinned while it ran, from Finder or from `open -b`. Started that way it has no dev
// server and no window to show, and it used to die within seconds.
//
// So a developer bundle started without the runner hands the launch to the installed launcher
// ("Adea (Dev)" in /Applications, `bun run desktop:live:install`), which starts the runner and
// with it this bundle again, and exits. A launcher that is already starting or running the app
// brings its window forward instead.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { appBundleFromExecutable } from './login-item'

/** The launcher's bundle identifier: the developer app's own identifier plus `.launcher`. */
export const developerLauncherIdentifier = (identifier: string): string => `${identifier}.launcher`

/**
 * The file a handoff leaves for the launcher: "start the app", not "bring its window forward".
 * The launcher's supervisor (`--take-handoff`, apps/desktop/scripts/live-launcher.mjs) reads it from
 * its state folder, which is this one.
 */
export const developerHandoffRequestPath = (home: string = homedir()): string =>
  join(home, 'Library', 'Application Support', 'Adea Live', 'launcher', 'start-requested')

/** Ask the launcher to start the app; false when the request could not be written. */
export function requestDeveloperStart(path: string = developerHandoffRequestPath()): boolean {
  try {
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, `${Date.now()}\n`)
    return true
  } catch {
    return false
  }
}

/** The line the developer app's shell logs once its window exists; the launcher waits for it. */
export const DEVELOPER_WINDOW_UP_LINE = 'desktop shell: window up'

type HandoffInput = Readonly<{
  platform: NodeJS.Platform
  execPath: string
  env: Readonly<Record<string, string | undefined>>
  readFile?: (path: string) => string
}>

/** The bundle identifier in an Info.plist, or undefined. */
export function plistBundleIdentifier(plist: string): string | undefined {
  return /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1]?.trim()
}

/**
 * The launcher to hand this launch to, when this process is the developer app's bundle started
 * without its runner; undefined otherwise (a release build, a run from the checkout, or a launch
 * by `desktop:live`, which always passes the dev server's address).
 */
export function developerLaunchHandoff(input: HandoffInput): string | undefined {
  if (input.platform !== 'darwin') return undefined
  if (input.env.ADEA_CLIENT_DEV_URL || input.env.ADEA_DEVELOPER_APP === '1') return undefined
  const bundle = appBundleFromExecutable(input.execPath)
  if (!bundle) return undefined
  let identifier: string | undefined
  try {
    identifier = plistBundleIdentifier(
      (input.readFile ?? ((path) => readFileSync(path, 'utf8')))(
        join(bundle, 'Contents', 'Info.plist')
      )
    )
  } catch {
    return undefined
  }
  // The developer app's identifier is the public app's plus `.live` (developerAppIdentity).
  if (!identifier?.endsWith('.live')) return undefined
  return developerLauncherIdentifier(identifier)
}
