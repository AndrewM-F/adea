// Adea's identity on the framework desktop updater: which descriptor each
// channel reads and the trust root. The updater itself is tested by the
// framework.
import { expect, test } from 'bun:test'
import { discoveryNames, updateTrust } from '@adea-ai/app-framework/desktop-updater'
import releaseConfig from '../release-config.json'
import { ADEA_REPOSITORY } from '../shell/src/commands'

const trustFor = (platform: Parameters<typeof updateTrust>[0]) =>
  updateTrust(platform, {
    appId: releaseConfig.appId,
    repository: ADEA_REPOSITORY,
    keys: releaseConfig.releaseSigningKeys,
  })!

test('every channel reads a configured, separately signed descriptor for its platform', () => {
  // Adea publishes only daily and stable: the framework's dev channel has no descriptor.
  const release = { stable: 'stable', 'pre-release': 'daily' } as const
  for (const platform of ['macos-arm64', 'windows-x64', 'linux-x64'] as const) {
    const trust = trustFor(platform)
    for (const [channel, name] of Object.entries(discoveryNames(platform))) {
      if (!(channel in release)) {
        expect(name in releaseConfig.descriptors).toBeFalse()
        continue
      }
      const descriptor = releaseConfig.descriptors[name as keyof typeof releaseConfig.descriptors]
      expect(descriptor).toMatchObject({
        channel: release[channel as keyof typeof release],
        platform: trust.platform,
        arch: trust.arch,
      })
      expect(releaseConfig.releaseAssets).toContain(name)
    }
  }
})

test('trusts only Adea releases signed by the configured key', () => {
  const trust = trustFor('macos-arm64')
  expect(trust).toMatchObject({ appId: 'dev.adea.desktop', repository: 'adea-ai/adea' })
  expect([...trust.keys]).toEqual([
    ['adea-desktop-2026b', '9L8aIq9s9/VBAVD9ZJ1or+EGur68NbCcAV/JS0ZoDyU='],
  ])
})
