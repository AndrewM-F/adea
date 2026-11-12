// Electrobun names a non-stable bundle `${name}-${channel}.app` and has no
// option to change it, so the live build's folder would be "Adea (Dev)-dev.app".
// This moves the bundle to "Adea (Dev).app" (the name macOS shows in Finder,
// Activity Monitor and permission prompts) and leaves a relative symlink at the
// channel path, which `electrobun dev` launches and rebuilds through.
import { lstatSync, readdirSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'

export const LIVE_BUNDLE_NAME = 'Adea (Dev)'

/** Returns the bundle path to edit, or undefined when there is no bundle. */
export function nameLiveBundle(buildDir: string, appName: string): string | undefined {
  const bundle = `${LIVE_BUNDLE_NAME}.app`
  const target = join(buildDir, bundle)
  const built = readdirSync(buildDir).find(
    (entry) => entry !== bundle && entry.startsWith(`${appName}-`) && entry.endsWith('.app')
  )
  if (!built) return undefined
  const builtPath = join(buildDir, built)
  // A rebuild that wrote through the symlink already left the bundle in place.
  if (lstatSync(builtPath).isSymbolicLink()) return target
  rmSync(target, { recursive: true, force: true })
  renameSync(builtPath, target)
  symlinkSync(bundle, builtPath)
  return target
}
