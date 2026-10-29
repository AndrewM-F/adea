// The release configuration (apps/desktop/release-config.json) and the app
// identity the shell is built with must name the same application.
import { readFile } from 'node:fs/promises'
import type { InstallerPlatform } from '@adea-ai/app-framework/installer-layout'
import shellConfig from '../shell/electrobun.config'

export const PLATFORMS: readonly InstallerPlatform[] = ['macos-arm64', 'windows-x64', 'linux-x64']

/** The parsed release configuration, refused unless it names the shell's app. */
export async function releaseConfig(): Promise<{ appName: string; appId: string }> {
  const config = JSON.parse(await readFile('release-config.json', 'utf8')) as {
    appName?: unknown
    appId?: unknown
  }
  if (config.appName !== shellConfig.app.name || config.appId !== shellConfig.app.identifier)
    throw new Error('Release and application identities do not match')
  return config as { appName: string; appId: string }
}

/** The platform and staging directory a release script takes, with `RELEASE_TAG`. */
export function platformArguments(argv: readonly string[] = process.argv.slice(2)): {
  platform: InstallerPlatform
  directory: string
  tag: string
} {
  const [platform, directory, ...extra] = argv
  const tag = process.env.RELEASE_TAG
  if (!platform || !directory || extra.length || !tag || !PLATFORMS.includes(platform as never))
    throw new Error('Expected platform, staging directory and RELEASE_TAG')
  return { platform: platform as InstallerPlatform, directory, tag }
}
