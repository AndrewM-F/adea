// Adea's release configuration for the framework release workflows: the
// identity the shell is built with, the installer names install.sh/install.ps1
// look up, and the offline-launch evidence installer qualification checks
// against the real client. The configuration schema is the framework's to test.
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseReleaseConfig } from '@adea-ai/app-framework/release-config'
import releaseConfig from '../release-config.json'
import shellConfig from '../shell/electrobun.config'
import { MANAGED_PI_PINNED_ARCHIVE_URL } from '../shell/src/dev-runtime/harness/managed-pi-driver'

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

test('builds the CEF renderer the release workflow qualifies on every platform', () => {
  // Installer qualification rejects a package whose build.json default
  // renderer is not the workflow's `renderer: cef`.
  const assets = readFileSync(resolve(root, '.github/workflows/desktop-release-assets.yml'), 'utf8')
  expect(assets).toContain('renderer: cef')
  for (const platform of [shellConfig.build.mac, shellConfig.build.linux, shellConfig.build.win]) {
    expect(platform.bundleCEF).toBe(true)
    expect(platform.defaultRenderer).toBe('cef')
  }
})

test('grants the framework assets workflow every permission its jobs request', () => {
  // GitHub refuses to start a caller that grants a reusable workflow less than
  // any of its jobs request, skipped jobs included (the framework's finalize job
  // asks for actions: write).
  const assets = readFileSync(resolve(root, '.github/workflows/desktop-release-assets.yml'), 'utf8')
  expect(assets).toContain('    permissions:\n      contents: write\n      actions: write\n')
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
  expect(entry).toContain(releaseConfig.offlinePolicy.marker)
  const client = readFileSync(resolve(root, 'packages/api-client/src/index.ts'), 'utf8')
  expect(client).toContain("options.baseUrl ?? '/api'")
  expect(client).toContain("'/workspaces/bootstrap', { method: 'POST' }")
  expect(releaseConfig.offlinePolicy.path).toBe('/api/workspaces/bootstrap')
})

test('offline launch may read only the update check and the pinned managed agent archive', () => {
  expect(releaseConfig.offlineExpectedReads).toEqual([
    'https://api.github.com/repos/adea-ai/adea/releases/latest',
    MANAGED_PI_PINNED_ARCHIVE_URL,
  ])
})
