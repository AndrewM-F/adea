// release:stage-build: copy this platform's freshly built installer and app
// archive into the staging directory under their release asset names.
import { mkdir, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { parseReleaseConfig } from '@adea-ai/app-framework/release-config'
import { stagePlatformArtifacts } from '@adea-ai/app-framework/release-staging'
import { platformArguments, releaseConfig } from './release-identity'

const { platform, directory, tag } = platformArguments()
const config = await releaseConfig()
const artifacts = join('shell', 'artifacts')
// What Electrobun (and, for macOS, build-release.ts's disk image) leaves in
// shell/artifacts for a stable build.
const sources: Record<string, [RegExp, RegExp]> = {
  'macos-arm64': [/^macos-arm64-Adea\.dmg$/, /^stable-macos-arm64-Adea\.app\.tar\.zst$/],
  'windows-x64': [/^win-x64-Adea-Setup\.zip$/, /^stable-win-x64-Adea\.tar\.zst$/],
  'linux-x64': [/^linux-x64-Adea-Setup\.tar\.gz$/, /^stable-linux-x64-Adea\.tar\.zst$/],
}
const names = await readdir(artifacts)
const pick = (pattern: RegExp) => {
  const found = names.filter((name) => pattern.test(name))
  if (found.length !== 1) throw new Error(`Expected one build artifact matching ${pattern}`)
  return join(artifacts, found[0]!)
}
const assets = parseReleaseConfig(config).requirements(tag).platforms[platform]
if (!assets || assets.length !== 2) throw new Error('Expected one installer and one archive')
const [installer, archive] = sources[platform]!
await mkdir(directory, { recursive: true })
const staged = await stagePlatformArtifacts({
  config,
  tag,
  platform,
  directory,
  sources: { [assets[0]!]: pick(installer), [assets[1]!]: pick(archive) },
})
console.log(JSON.stringify(staged))
