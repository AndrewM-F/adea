// Materialize the GitHub desktop-v2 profile explicitly. The existing release-config.json is
// the desktop-v1 production profile; it is never rewritten by this script.
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const hostedDesktopPlatforms = Object.freeze([
  'macos-arm64',
  'macos-x64',
  'windows-x64',
  'linux-x64',
  'linux-arm64',
])

export const previewReleasePolicy = 'github-unsigned-preview'
export const previewExpiresAt = '2026-12-08T14:00:00Z'

// This proof must already be bound to an exact protected GitLab tag/job/commit by the caller.
// It is not a workflow input or an environment-variable waiver, and expires without mutation.
export function assertPreviewAuthorization(proof, now = Date.now()) {
  if (
    proof?.releasePolicy !== previewReleasePolicy ||
    proof?.previewExpiresAt !== previewExpiresAt ||
    !Number.isFinite(now) ||
    now >= Date.parse(previewExpiresAt)
  )
    throw new Error('Exact GitHub unsigned preview authorization is absent or expired')
}

export function githubReleaseConfig(legacy) {
  const desktop = 'Adea-{tag}'
  if (
    legacy.appId !== 'dev.adea.desktop' ||
    legacy.dailyReleaseProfile !== 'desktop-v1' ||
    legacy.platforms?.['windows-x64']?.[0] !== desktop + '-windows-x64-Setup.zip' ||
    legacy.commandArtifacts?.cli?.appId !== 'dev.adea.cli'
  )
    throw new Error('Unexpected Adea desktop-v1 base release contract')

  const config = structuredClone(legacy)
  // No legacy executable source workflows and no change to feed, soak, stable promotion
  // platforms, or release verification keys. GitLab still owns qualification and publishing.
  delete config.releaseWorkflows
  delete config.dailyRequiredDownloadAssets
  config.dailyReleaseProfile = 'desktop-v2'
  config.platforms = Object.fromEntries(
    hostedDesktopPlatforms.map((platform) => {
      const mac = platform.startsWith('macos-')
      const installer = mac ? '.dmg' : platform === 'windows-x64' ? '-Setup.exe' : '-Setup.tar.gz'
      const archive = mac ? '.app.tar.zst' : '.tar.zst'
      return [platform, [desktop + '-' + platform + installer, desktop + '-' + platform + archive]]
    })
  )
  config.commandArtifacts.cli.platforms = Object.fromEntries(
    hostedDesktopPlatforms.map((platform) => [platform, 'adea-cli-{tag}-' + platform + '.tar.gz'])
  )
  for (const platform of ['macos-x64', 'linux-arm64']) {
    for (const channel of ['daily', 'stable']) {
      const [os, arch] = platform === 'macos-x64' ? ['darwin', 'x64'] : ['linux', 'arm64']
      for (const [prefix, allowedPayloads] of [
        ['', [config.platforms[platform][1]]],
        ['cli-', [config.commandArtifacts.cli.platforms[platform]]],
      ]) {
        const name = prefix + channel + '-' + platform + '.json'
        config.releaseAssets.push(name)
        config[channel + 'DiscoveryAssets'].push(name)
        config.descriptors[name] = { channel, platform: os, arch, allowedPayloads }
      }
    }
  }
  return config
}

// Electrobun produces an intermediate Setup ZIP. This shape is used ONLY for staging and
// read-only inspection, never for final GitHub asset selection or Stable promotion.
export function githubPreviewStageConfig(legacy, proof, now) {
  assertPreviewAuthorization(proof, now)
  const config = githubReleaseConfig(legacy)
  config.dailyReleaseProfile = 'desktop-v1'
  const windows = config.platforms['windows-x64']
  config.dailyRequiredDownloadAssets = [windows[0]]
  windows[0] = windows[0].replace(/\.exe$/, '.zip')
  return config
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 2) throw new Error('Usage: bun scripts/github-release-config.mjs')
  const legacy = JSON.parse(
    await readFile(new URL('../release-config.json', import.meta.url), 'utf8')
  )
  console.log(JSON.stringify(githubReleaseConfig(legacy), null, 2))
}
