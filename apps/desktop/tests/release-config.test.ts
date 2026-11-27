// Adea's release configuration for the framework release workflows: the
// identity the shell is built with, the installer names install.sh/install.ps1
// look up, and the offline-launch evidence installer qualification checks
// against the real client. The configuration schema is the framework's to test.
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { discoveryPolicies, parseReleaseConfig } from '@adea-ai/app-framework/release-config'
import { desktopWorkspaceFailureMessage } from '../../web/src/lib/desktop-workspace-session'
import desktopPackage from '../package.json'
import releaseConfig from '../release-config.json'
import shellConfig from '../shell/electrobun.config'

const root = resolve(import.meta.dir, '..', '..', '..')

test('parses under the framework schema and names the app the shell builds', () => {
  expect(() => parseReleaseConfig(releaseConfig)).not.toThrow()
  expect(releaseConfig.appName).toBe(shellConfig.app.name)
  expect(releaseConfig.appId).toBe(shellConfig.app.identifier)
  expect(releaseConfig.versionSource).toEqual({
    kind: 'source-manifest',
    path: 'apps/desktop/package.json',
  })
})

test('promotes stable only after a 96-hour soak, from releases built for every platform (#1657)', () => {
  // The release policy: one daily, promoted to stable about every four days.
  expect(releaseConfig.soakHours).toBe(96)
  // Stable takes only a daily that carries the macOS and Linux apps and CLIs, so stable.json never
  // lists linux-x64 under missingPlatforms (adea#17). Windows has no release runner yet.
  expect(releaseConfig.stablePlatforms).toEqual(['macos-arm64', 'linux-x64'])
  // Every channel discovers all three desktop platforms and the CLI on each, so
  // a promotion can never select a release missing a platform's signed
  // descriptor, and stable discovery can never name a daily one. There is no dev
  // channel: development uses the Adea (Dev) developer app.
  const platforms = ['macos-arm64', 'windows-x64', 'linux-x64']
  expect(Object.keys(releaseConfig.platforms)).toEqual(platforms)
  expect('devDiscoveryAssets' in releaseConfig).toBeFalse()
  expect(
    Object.values(releaseConfig.descriptors).some((descriptor) => descriptor.channel === 'dev')
  ).toBeFalse()
  for (const channel of ['daily', 'stable'] as const) {
    const names = releaseConfig[`${channel}DiscoveryAssets`]
    expect(names.toSorted()).toEqual(
      platforms.flatMap((p) => [`${channel}-${p}.json`, `cli-${channel}-${p}.json`]).toSorted()
    )
    for (const name of names)
      expect(
        releaseConfig.descriptors[name as keyof typeof releaseConfig.descriptors].channel
      ).toBe(channel)
  }
})

test('builds the CEF renderer installer qualification expects on every platform', () => {
  // Installer qualification rejects a package whose build.json default
  // renderer is not CEF.
  for (const platform of [shellConfig.build.mac, shellConfig.build.linux, shellConfig.build.win]) {
    expect(platform.bundleCEF).toBe(true)
    expect(platform.defaultRenderer).toBe('cef')
  }
})

test('runs the framework build hook that ships main-frame-only CEF helpers (#1834)', () => {
  // Stock Electrobun 2.0.5 CEF helpers install the native bridges in every
  // frame, including the cross-origin hosted Agent Sim iframe. The framework's
  // desktop-build-hook swaps them for the main-frame-only build before signing
  // (framework >= 0.23.0); release:inspect then refuses stock Linux and Windows
  // helpers (scripts/verify-release-payload.mjs).
  expect(shellConfig.scripts.postBuild).toBe('scripts/secure-windows-build.ts')
  const hook = readFileSync(
    resolve(root, 'apps/desktop/shell/scripts/secure-windows-build.ts'),
    'utf8'
  )
  expect(hook).toContain(
    "import secureDesktopBuild from '@adea-ai/app-framework/desktop-build-hook'"
  )
  expect(hook).toContain('await secureDesktopBuild()')
  const [major, minor] = desktopPackage.dependencies['@adea-ai/app-framework']
    .split('.')
    .map(Number)
  expect(major! > 0 || minor! >= 23).toBeTrue()
})

test('keeps the installer asset names the install scripts download', () => {
  const installers = Object.values(releaseConfig.platforms).map((assets) => assets[0])
  expect(installers).toEqual([
    'Adea-{tag}-macos-arm64.dmg',
    'Adea-{tag}-windows-x64-Setup.zip',
    'Adea-{tag}-linux-x64-Setup.tar.gz',
  ])
  const sh = readFileSync(resolve(root, 'scripts/install.sh'), 'utf8')
  const ps1 = readFileSync(resolve(root, 'scripts/install.ps1'), 'utf8')
  expect(sh).toContain('build="macos-arm64.dmg"')
  expect(sh).toContain('build="linux-x64-Setup.tar.gz"')
  expect(ps1).toContain('$build = "windows-x64-Setup.zip"')
})

test('the offline marker and bootstrap path are the ones the client really uses', () => {
  const entry = readFileSync(
    resolve(root, 'apps/web/src/components/desktop-workspace-entry.tsx'),
    'utf8'
  )
  expect(entry).toContain('setMessage(desktopWorkspaceFailureMessage(error))')
  expect(desktopWorkspaceFailureMessage(new Error('offline'))).toContain(
    releaseConfig.offlinePolicy.marker
  )
  const client = readFileSync(resolve(root, 'packages/api-client/src/client/client.ts'), 'utf8')
  expect(client).toContain("options.baseUrl ?? '/api'")
  expect(client).toContain("'/workspaces/bootstrap', { method: 'POST' }")
  expect(releaseConfig.offlinePolicy.path).toBe('/api/workspaces/bootstrap')
})

test('offline launch may read only the update check', () => {
  // No harness is bundled or fetched at launch: the person installs one from the dev view.
  expect(releaseConfig.offlineExpectedReads).toEqual([
    'https://adea.dev/releases/adea/channels/stable.json',
  ])
})

test('publishes the adea CLI under the names install.sh and install.ps1 download', () => {
  const cli = releaseConfig.commandArtifacts.cli
  expect(cli.executable).toBe('adea')
  expect(cli.platforms).toEqual({
    'macos-arm64': 'adea-cli-{tag}-macos-arm64.tar.gz',
    'windows-x64': 'adea-cli-{tag}-windows-x64.tar.gz',
    'linux-x64': 'adea-cli-{tag}-linux-x64.tar.gz',
  })
  const sh = readFileSync(resolve(root, 'scripts/install.sh'), 'utf8')
  const ps1 = readFileSync(resolve(root, 'scripts/install.ps1'), 'utf8')
  expect(sh).toContain('root="adea-cli-${tag}-${platform}"')
  expect(ps1).toContain('$root = "adea-cli-$tag-windows-x64"')
  // build:release leaves the CLI where the framework packs it from.
  const build = readFileSync(resolve(import.meta.dir, '../scripts/build-release.ts'), 'utf8')
  expect(cli.build).toBe('dist-cli/release')
  expect(build).toContain("join(cliOut, 'release')")
})

test('qualifies the CLI headless: file secret store, status, sessions, and serve stopped by SIGTERM', () => {
  // A hosted runner has no unlocked keychain or Secret Service.
  expect(releaseConfig.commandArtifacts.cli.qualification).toEqual({
    env: { ADEA_SECRET_STORE: 'file' },
    probes: [['status'], ['sessions']],
    service: ['serve'],
  })
})

test('signs separate CLI descriptors per channel and platform under the CLI identity', () => {
  expect(releaseConfig.commandArtifacts.cli.appId).toBe('dev.adea.cli')
  for (const tag of ['v1.2.3']) {
    const cli = discoveryPolicies(releaseConfig, tag).filter(
      (policy) => policy.appId === 'dev.adea.cli'
    )
    expect(cli.map((policy) => policy.name).toSorted()).toEqual(
      ['daily', 'stable']
        .flatMap((channel) =>
          ['linux-x64', 'macos-arm64', 'windows-x64'].map((p) => `cli-${channel}-${p}.json`)
        )
        .toSorted()
    )
    for (const policy of cli)
      expect(policy.payload).toBe(`adea-cli-${tag}-${policy.platform}.tar.gz`)
  }
})

// A second Linux launch is handed to the running app by Chromium's process singleton; without
// this switch the running app opened a stray "New Tab" Chrome window for it. The CEF security
// flags the framework's profile turns off stay off.
test('the Linux CEF build opens no window for a handed-over launch and keeps the security flags off', () => {
  const flags = shellConfig.build.linux.chromiumFlags as Record<string, unknown>
  expect(flags['no-startup-window']).toBe(true)
  for (const flag of [
    'disable-web-security',
    'remote-allow-origins',
    'allow-insecure-localhost',
    'remote-debugging-port',
  ])
    expect(flags[flag]).toBe(false)
  expect(shellConfig.build.linux.bundleCEF).toBe(true)
  expect(shellConfig.build.linux.defaultRenderer).toBe('cef')
})
