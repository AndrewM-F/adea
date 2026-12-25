// Adea's release configuration for the framework release workflows: the
// identity the shell is built with, the installer names install.sh/install.ps1
// look up, and the offline-launch evidence installer qualification checks
// against the real client. The configuration schema is the framework's to test.
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { discoveryPolicies, parseReleaseConfig } from '@adea-ai/app-framework/release-config'
import {
  desktopWorkspaceFailureMessage,
  deviceLocalWorkspace,
} from '../../web/src/lib/desktop-workspace-session'
import desktopPackage from '../package.json'
import releaseConfig from '../release-config.json'
import shellConfig from '../shell/electrobun.config'
import { DESKTOP_RENDERERS, desktopRendererFor } from '../shell/src/desktop-renderer'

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

test('builds each platform with the renderer installer qualification expects', () => {
  // Installer qualification rejects a package whose build.json default renderer is not the
  // platform's: the system webview on macOS and Windows (no CEF bundled), CEF on Linux.
  expect(DESKTOP_RENDERERS).toEqual({ mac: 'native', win: 'native', linux: 'cef' })
  expect(shellConfig.build.mac.bundleCEF).toBe(false)
  expect(shellConfig.build.mac.defaultRenderer).toBe('native')
  expect('chromiumFlags' in shellConfig.build.mac).toBeFalse()
  expect(shellConfig.build.win.bundleCEF).toBe(false)
  expect(shellConfig.build.win.defaultRenderer).toBe('native')
  expect('chromiumFlags' in shellConfig.build.win).toBeFalse()
  expect(shellConfig.build.linux).toEqual({
    bundleCEF: true,
    defaultRenderer: 'cef',
    icon: 'resources/app-icons/white.png',
    chromiumFlags: {
      'disable-web-security': false,
      'remote-allow-origins': false,
      'allow-insecure-localhost': false,
      'remote-debugging-port': false,
      'no-startup-window': true,
      'disable-gpu': false,
      'disable-features':
        'AutofillActorMode,GlicActorUi,KillOnInvalidNavigationHeaders,LensOverlay,SpareRendererForSitePerProcess',
    },
  })
  expect(shellConfig.build.linux.chromiumFlags).not.toHaveProperty('disable-component-update')
  // Software WebGL would run page shaders in a less protected process.
  expect(shellConfig.build.linux.chromiumFlags).not.toHaveProperty('enable-unsafe-swiftshader')
  // The window, the pop-out windows (adea#404), its storage carry-over and the updater use the
  // running platform's renderer, never a fixed one.
  expect(desktopRendererFor('darwin')).toBe('native')
  expect(desktopRendererFor('win32')).toBe('native')
  expect(desktopRendererFor('linux')).toBe('cef')
  expect(() => desktopRendererFor('freebsd')).toThrow('Unsupported desktop platform')
  const shell = readFileSync(resolve(root, 'apps/desktop/shell/src/bun/index.ts'), 'utf8')
  expect(shell).not.toContain("renderer: 'cef'")
  expect(shell.match(/renderer: desktopRendererFor\(process\.platform\)/g)).toHaveLength(4)
  // The release script qualifies each platform with the renderer it builds.
  const release = readFileSync(resolve(root, 'scripts/release/desktop-release.sh'), 'utf8')
  expect(release).toContain('macos-arm64) renderer=native')
  expect(release).toContain('linux-x64) renderer=cef')
  expect(release).toContain('windows-x64) renderer=native')
})

test('gives the Setup installer a Linux icon and the Windows executables an Adea icon', () => {
  // The .deb and AppImage lanes add `Icon=` and a hicolor SVG themselves (the framework's
  // Linux format producer); the Setup installer only writes the entry Electrobun generates,
  // and that entry carried no `Icon=` line until the build named a source here.
  expect(shellConfig.build.linux.icon).toBe('resources/app-icons/white.png')
  const png = readFileSync(resolve(root, 'apps/desktop/shell/resources/app-icons/white.png'))
  expect(png.subarray(1, 4).toString()).toBe('PNG')
  // Electrobun recommends a 256 x 256 or larger source; the IHDR carries both dimensions.
  expect(Math.min(png.readUInt32BE(16), png.readUInt32BE(20))).toBeGreaterThanOrEqual(256)
  // Windows: Electrobun's PNG-to-ICO step refuses a PNG over 256 px, which fails the whole build.
  expect(shellConfig.build.win.icon).toBe('resources/windows-icon.png')
  const windowsPng = readFileSync(resolve(root, 'apps/desktop/shell/resources/windows-icon.png'))
  expect(windowsPng.subarray(1, 4).toString()).toBe('PNG')
  expect([windowsPng.readUInt32BE(16), windowsPng.readUInt32BE(20)]).toEqual([256, 256])
})

test('runs the framework build hook that ships main-frame-only bridges (#1834)', () => {
  // Stock Electrobun 2.0.5 CEF helpers and its WKWebView wrapper expose the native bridges
  // to every frame, including the cross-origin hosted Agent Sim iframe. The framework's
  // desktop-build-hook swaps the CEF helpers (framework >= 0.23.0) and, from the release
  // that carries it, the macOS and Windows native wrappers for main-frame-only builds before
  // signing; release:inspect refuses stock Linux helpers and a stock macOS or Windows wrapper
  // (scripts/desktop/verify-release-payload.ts).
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

test('offline qualification expects the standalone device-local Home', () => {
  const local = deviceLocalWorkspace({ workspaceId: 'offline-qualification' }, null)
  expect(local.deviceLocal).toBeTrue()
  expect(local.workspace.scene).toBe('home')
  expect(releaseConfig.offlinePolicy).toEqual({ kind: 'standalone', marker: local.workspace.name })
  const entry = readFileSync(
    resolve(root, 'apps/web/src/components/desktop-workspace-entry.tsx'),
    'utf8'
  )
  expect(entry).toContain('openDesktopWorkspaceForStartup({')
  expect(entry).toContain(
    'openDeviceLocalWorkspace(undefined, temporaryCredential, startupIsCurrent, true)'
  )
})

test('workspace bootstrap keeps the API path and safe failure message', () => {
  const entry = readFileSync(
    resolve(root, 'apps/web/src/components/desktop-workspace-entry.tsx'),
    'utf8'
  )
  expect(entry).toContain('setMessage(desktopWorkspaceFailureMessage(error))')
  expect(desktopWorkspaceFailureMessage(new Error('offline'))).toBe(
    'Couldn’t reach ADEA. Your local data is safe.'
  )
  const client = readFileSync(resolve(root, 'packages/api-client/src/client/client.ts'), 'utf8')
  expect(client).toContain("options.baseUrl ?? '/api'")
  expect(client).toContain("'/workspaces/bootstrap', { method: 'POST' }")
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

test('only desktop:live turns on the WebKit inspector', () => {
  const variable = 'ELECTROBUN_WEBKIT_DEVELOPER_EXTRAS'
  const sources = [
    'apps/desktop/scripts/live.ts',
    'apps/desktop/scripts/shell.ts',
    'apps/desktop/scripts/build-release.ts',
    'apps/desktop/shell/electrobun.config.ts',
    'apps/desktop/shell/src/bun/index.ts',
    'scripts/release/desktop-release.sh',
  ]
  const setters = sources.filter((path) =>
    readFileSync(resolve(root, path), 'utf8').includes(`${variable}: '1'`)
  )
  expect(setters).toEqual(['apps/desktop/scripts/live.ts'])
  for (const path of sources.slice(1))
    expect(readFileSync(resolve(root, path), 'utf8')).not.toContain(variable)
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
