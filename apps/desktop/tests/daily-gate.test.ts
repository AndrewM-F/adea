import { describe, expect, test } from 'bun:test'
import { planDailyReleaseMatrix } from '@adea-ai/app-framework-release-tools'
import releaseConfig from '../release-config.json'
import {
  NOT_BUILT,
  PENDING,
  SIGNING_PENDING,
  dailyGate,
  downloadsMarkdown,
} from '../scripts/daily-gate.ts'

const tag = 'v1.2.3'
const plan = planDailyReleaseMatrix(releaseConfig, tag)
const asset = (name: string) => ({ name, size: 1048576, sha256: 'a'.repeat(64) })

/** A release.json carrying every planned file except the pending checks' own files. */
function release(drop: string[] = []) {
  const pendingFiles = new Set(
    plan.checks.filter((check) => check.name in PENDING).flatMap((check) => check.assets)
  )
  return {
    tag,
    channel: 'daily',
    assets: plan.assets
      .filter((name) => !pendingFiles.has(name) && !drop.includes(name))
      .filter((name) => !name.includes('windows-x64'))
      .map(asset),
  }
}

function evidence(files: Record<string, unknown> = {}) {
  const all: Record<string, unknown> = {
    'qualified-linux-x64.json': { tag, passed: true },
    'qualified-linux-x64-deb.json': { tag, passed: true },
    'qualified-linux-x64-appimage.json': { tag, passed: true },
    'qualified-linux-x64-cli.json': { tag, passed: true },
    'signing-macos-arm64.json': { signed: false },
    'signing-linux-x64.json': { signed: false },
    ...files,
  }
  return Object.fromEntries(Object.entries(all).filter(([, value]) => value !== undefined))
}

describe('Daily gate (adea#290)', () => {
  test('Adea uses the shared Framework profile with all four desktop installers', () => {
    expect(releaseConfig.dailyReleaseProfile).toBe('desktop-v1')
    const installers = plan.checks.filter((c) => c.format !== 'command').map((c) => c.name)
    expect(installers).toEqual([
      'installer-macos-arm64',
      'installer-windows-x64',
      'installer-linux-x64',
      'deb-linux-x64',
      'appimage-linux-x64',
    ])
    expect(plan.assets).toContain(`Adea-${tag}-macos-arm64.dmg`)
    expect(plan.assets).toContain(`Adea-${tag}-windows-x64-Setup.zip`)
    expect(plan.assets).toContain(`Adea-${tag}-linux-x64.deb`)
    expect(plan.assets).toContain(`Adea-${tag}-linux-x64.AppImage`)
  })

  test('every pending entry names a real check and says why', () => {
    const names = plan.checks.map((check) => check.name)
    for (const [check, reason] of Object.entries(PENDING)) {
      expect(names).toContain(check)
      expect(reason.length).toBeGreaterThan(10)
    }
    // macOS and all three Linux formats are never pending: they ship today.
    for (const shipped of [
      'installer-macos-arm64',
      'installer-linux-x64',
      'deb-linux-x64',
      'appimage-linux-x64',
    ])
      expect(Object.keys(PENDING)).not.toContain(shipped)
    expect(Object.keys(SIGNING_PENDING).toSorted()).toEqual(['macos-arm64', 'windows-x64'])
  })

  test('a release with every required file and the Linux qualification advances', () => {
    const gate = dailyGate(releaseConfig, tag, release(), evidence())
    expect(gate.missing).toEqual([])
    expect(gate.advance).toBeTrue()
    expect(gate.required).toContain('installer-macos-arm64')
    expect(gate.pending.map((p: { check: string }) => p.check)).toEqual(Object.keys(PENDING))
  })

  test('a release missing the macOS DMG keeps the previous Daily', () => {
    const gate = dailyGate(releaseConfig, tag, release([`Adea-${tag}-macos-arm64.dmg`]), evidence())
    expect(gate.advance).toBeFalse()
    expect(gate.missing).toContainEqual({
      check: 'installer-macos-arm64',
      file: `Adea-${tag}-macos-arm64.dmg`,
    })
  })

  test('a release missing a platform descriptor keeps the previous Daily', () => {
    const gate = dailyGate(releaseConfig, tag, release(['daily-linux-x64.json']), evidence())
    expect(gate.advance).toBeFalse()
    expect(gate.missing).toContainEqual({
      check: 'installer-linux-x64',
      file: 'daily-linux-x64.json',
    })
  })

  test('Linux without its installer qualification, or for another tag, keeps the previous Daily', () => {
    for (const qualified of [undefined, { tag: 'v1.2.2', passed: true }, { tag, passed: false }]) {
      const gate = dailyGate(
        releaseConfig,
        tag,
        release(),
        evidence({ 'qualified-linux-x64.json': qualified })
      )
      expect(gate.advance).toBeFalse()
      expect(gate.missing).toContainEqual({
        check: 'qualify-linux-x64',
        file: 'qualified-linux-x64.json',
      })
    }
  })

  test('a release.json for another tag is refused', () => {
    expect(() =>
      dailyGate(releaseConfig, tag, { ...release(), tag: 'v9.9.9' }, evidence())
    ).toThrow('does not describe v1.2.3')
  })

  test('the .deb, AppImage and CLI each need their own qualification receipt for the tag', () => {
    for (const [file, check] of [
      ['qualified-linux-x64-deb.json', 'qualify-deb-linux-x64'],
      ['qualified-linux-x64-appimage.json', 'qualify-appimage-linux-x64'],
      ['qualified-linux-x64-cli.json', 'qualify-command-cli-linux-x64'],
    ]) {
      for (const receipt of [undefined, { tag: 'v1.2.2', passed: true }, { tag, passed: false }]) {
        const gate = dailyGate(releaseConfig, tag, release(), evidence({ [file]: receipt }))
        expect(gate.advance).toBeFalse()
        expect(gate.missing).toContainEqual({ check, file })
      }
    }
  })

  test('the release page lists every published installer, both Linux formats included', () => {
    const gate = dailyGate(releaseConfig, tag, release(), evidence())
    const page = downloadsMarkdown(gate, 'https://adea.dev/releases/adea/')
    expect(page).toContain('## Downloads')
    expect(page).toContain(
      `[macOS (Apple silicon)](https://adea.dev/releases/adea/${tag}/Adea-${tag}-macos-arm64.dmg)`
    )
    expect(page).toContain(`[Linux x64 Debian and Ubuntu (.deb)]`)
    expect(page).toContain(`[Linux x64 AppImage]`)
    expect(page).toContain('Linux x64 portable (.tar.gz)')
    expect(page).toContain('Unsigned in this release:')
    // House style for adea.dev text: no em dashes.
    expect(page).not.toContain('—')
  })

  test('reports raw and trusted status per platform separately, without changing the decision', () => {
    const gate = dailyGate(releaseConfig, tag, release(), evidence())
    expect(gate.advance).toBeTrue()
    const byPlatform = Object.fromEntries(
      gate.platforms.map((p: { platform: string }) => [p.platform, p])
    )
    expect(Object.keys(byPlatform).toSorted()).toEqual([
      'linux-arm64',
      'linux-x64',
      'macos-arm64',
      'macos-x64',
      'windows-x64',
    ])
    // Published but unsigned: raw, never trusted.
    expect(byPlatform['macos-arm64']).toMatchObject({
      raw: 'published',
      trusted: 'unsigned',
      trustPending: SIGNING_PENDING['macos-arm64'],
      qualified: null,
    })
    // No Windows files on the tag (a skipped or failed Windows job) is not evidence of anything.
    expect(byPlatform['windows-x64'].raw).toBe('missing')
    expect(byPlatform['windows-x64'].trusted).toBe('unsigned')
    expect(byPlatform['linux-x64']).toMatchObject({
      raw: 'published',
      trusted: 'not-applicable',
      qualified: true,
    })
    expect(byPlatform['linux-x64'].formats.map((f: { check: string }) => f.check)).toEqual([
      'installer-linux-x64',
      'command-cli-linux-x64',
      'deb-linux-x64',
      'appimage-linux-x64',
    ])
    for (const platform of Object.keys(NOT_BUILT))
      expect(byPlatform[platform]).toMatchObject({ raw: 'not-built', reason: NOT_BUILT[platform] })
  })

  test('a signing record counts as trusted only for its own tag', () => {
    const signedFor = (signingTag: string) =>
      dailyGate(
        releaseConfig,
        tag,
        release(),
        evidence({ 'signing-macos-arm64.json': { tag: signingTag, signed: true } })
      ).platforms.find((p: { platform: string }) => p.platform === 'macos-arm64').trusted
    expect(signedFor(tag)).toBe('signed')
    expect(signedFor('v1.2.2')).toBe('unsigned')
  })

  test('the release page names the platforms no lane builds yet', () => {
    const page = downloadsMarkdown(
      dailyGate(releaseConfig, tag, release(), evidence()),
      'https://adea.dev/releases/adea/'
    )
    expect(page).toContain('Not built yet:')
    expect(page).toContain('- macos-x64: ')
    expect(page).toContain('- linux-arm64: ')
  })

  test('a published but pending Windows build is listed as unsigned, not trusted or missing', () => {
    const windows = plan.checks
      .filter((check) => check.platform === 'windows-x64')
      .flatMap((check) => check.assets)
    const withWindows = {
      ...release(),
      assets: [
        ...release().assets,
        ...[...windows, 'daily-windows-x64.json', 'stable-windows-x64.json'].map(asset),
      ],
    }
    const gate = dailyGate(releaseConfig, tag, withWindows, evidence())
    expect(gate.advance).toBeTrue()
    const win = gate.platforms.find((p: { platform: string }) => p.platform === 'windows-x64')
    expect(win).toMatchObject({ raw: 'published', trusted: 'unsigned' })
    const page = downloadsMarkdown(gate, 'https://adea.dev/releases/adea/')
    expect(page).toContain(`[Windows x64 installer]`)
    expect(page).toContain('- windows-x64: Windows builds are unsigned')
    expect(page).not.toContain('- installer-windows-x64:')
  })
})
