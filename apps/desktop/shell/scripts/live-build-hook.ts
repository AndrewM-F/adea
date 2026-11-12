// Electrobun postBuild hook for the live development desktop (`bun run desktop:live`):
// the shared hook, then the bundle named "Adea (Dev)" everywhere. Electrobun names
// a dev bundle `${name}-dev.app` and cannot be told otherwise, so the bundle moves
// to "Adea (Dev).app" (live-bundle-name.ts) and its Info.plist names match.
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import secureDesktopBuild from '@adea-ai/app-framework/desktop-build-hook'
import { LIVE_BUNDLE_NAME, nameLiveBundle } from './live-bundle-name'

export default async function liveDesktopBuild(): Promise<void> {
  await secureDesktopBuild()
  const buildDir = process.env.ELECTROBUN_BUILD_DIR
  const appName = process.env.ELECTROBUN_APP_NAME
  if (process.platform !== 'darwin' || !buildDir || !appName) return
  const bundle = nameLiveBundle(buildDir, appName)
  if (!bundle) return
  const plist = join(bundle, 'Contents', 'Info.plist')
  if (!existsSync(plist)) return
  for (const key of ['CFBundleName', 'CFBundleDisplayName']) {
    spawnSync('plutil', ['-replace', key, '-string', LIVE_BUNDLE_NAME, plist], { stdio: 'ignore' })
  }
}
