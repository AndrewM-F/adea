import { expect, test } from 'bun:test'
import { planDailyReleaseMatrix } from '@adea-ai/app-framework-release-tools'
import {
  assertPreviewAuthorization,
  githubPreviewStageConfig,
  githubReleaseConfig,
  hostedDesktopPlatforms,
  previewExpiresAt,
  previewReleasePolicy,
} from '../scripts/github-release-config.mjs'
import legacy from '../release-config.json'

test('GitHub desktop-v2 plans exactly the native platform cohort and its signed installers', () => {
  const config = githubReleaseConfig(legacy)
  const plan = planDailyReleaseMatrix(config, 'v1.2.3')
  expect(plan.profile).toBe('desktop-v2')
  expect(plan.installerSigning).toBe(true)
  expect([...new Set(plan.checks.map((check) => check.platform))]).toEqual([
    ...hostedDesktopPlatforms,
  ])
  expect(
    plan.checks.filter((check) => check.format === 'windows-setup').map((check) => check.name)
  ).toEqual(['installer-windows-x64-win10', 'installer-windows-x64-win11'])
  expect(plan.assets).toContain('Adea-v1.2.3-windows-x64-Setup.exe')
  expect(plan.assets).not.toContain('Adea-v1.2.3-windows-x64-Setup.zip')
  expect(plan.assets).toContain('Adea-v1.2.3-linux-arm64.deb')
  expect(plan.assets).toContain('Adea-v1.2.3-linux-arm64.AppImage')
  expect(plan.assets).toContain('Adea-v1.2.3-macos-x64.dmg')
  expect(plan.checks.filter((check) => check.format === 'command')).toHaveLength(5)
  expect(config.dailyDiscoveryAssets).toHaveLength(10)
  expect(config.stableDiscoveryAssets).toHaveLength(10)
  expect(config.releaseAssets).toHaveLength(20)
})

test('the explicit cutover does not mutate or select the existing production profile', () => {
  const before = JSON.stringify(legacy)
  const candidate = githubReleaseConfig(legacy)
  const current = planDailyReleaseMatrix(legacy, 'v1.2.3')
  expect(JSON.stringify(legacy)).toBe(before)
  expect(current.profile).toBe('desktop-v1')
  expect(current.assets).toContain('Adea-v1.2.3-windows-x64-Setup.zip')
  expect(current.assets).not.toContain('Adea-v1.2.3-windows-x64-Setup.exe')
  expect(candidate).not.toHaveProperty('releaseWorkflows')
  expect(candidate.stablePlatforms).toEqual(legacy.stablePlatforms)
  expect(candidate.releaseSigningKeys).toEqual(legacy.releaseSigningKeys)
  expect(candidate.releaseFeed).toEqual(legacy.releaseFeed)
  expect(() => githubReleaseConfig(candidate)).toThrow('Unexpected Adea desktop-v1')
})

test('only the exact preview policy and cutoff permit private ZIP staging', () => {
  const proof = { releasePolicy: previewReleasePolicy, previewExpiresAt }
  const during = Date.parse('2026-12-08T09:00:00Z')
  const config = githubPreviewStageConfig(legacy, proof, during)
  expect(Object.keys(config.platforms)).toEqual([...hostedDesktopPlatforms])
  expect(config.platforms['windows-x64'][0]).toEndWith('-Setup.zip')
  expect(config.dailyRequiredDownloadAssets).toEqual(['Adea-{tag}-windows-x64-Setup.exe'])
  expect(githubReleaseConfig(legacy).platforms['windows-x64'][0]).toEndWith('-Setup.exe')
  expect(() => assertPreviewAuthorization(proof, Date.parse(previewExpiresAt))).toThrow('expired')
  expect(() =>
    assertPreviewAuthorization({ ...proof, previewExpiresAt: '2026-12-09T14:00:00Z' }, during)
  ).toThrow('expired')
  expect(() => assertPreviewAuthorization({ ...proof, releasePolicy: 'stable' }, during)).toThrow(
    'expired'
  )
})
