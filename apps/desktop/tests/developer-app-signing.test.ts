// The developer app's stable signature (shell/scripts/developer-app-signing.ts): signed with a
// local identity so macOS privacy grants survive rebuilds, only for Adea (Dev) on macOS, and the
// build never fails when the identity is missing.
import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  bundleIdentifier,
  DEFAULT_DEV_CODESIGN_IDENTITY,
  developerBundleIn,
  listedIdentities,
  planDeveloperAppSigning,
} from '../shell/scripts/developer-app-signing'

const FIND_IDENTITY = `  1) 0123456789ABCDEF0123456789ABCDEF01234567 "adea-local-codesign"
  2) 89ABCDEF0123456789ABCDEF0123456789ABCDEF "Apple Development: Someone (TEAM123456)"
     2 valid identities found
`
const BUNDLE = '/build/dev-macos-arm64/Adea (Dev).app'
const base = {
  developerApp: true,
  platform: 'darwin' as const,
  env: {},
  bundle: BUNDLE,
  identifier: 'dev.adea.desktop.live',
  identities: listedIdentities(FIND_IDENTITY),
}

describe('developer app signing', () => {
  test('reads identity names from security find-identity', () => {
    expect(listedIdentities(FIND_IDENTITY)).toEqual([
      'adea-local-codesign',
      'Apple Development: Someone (TEAM123456)',
    ])
    expect(listedIdentities('     0 valid identities found\n')).toEqual([])
  })

  test('signs the developer bundle with the local identity and its own identifier', () => {
    expect(planDeveloperAppSigning(base)).toEqual({
      sign: true,
      identity: DEFAULT_DEV_CODESIGN_IDENTITY,
      bundle: BUNDLE,
      argv: [
        'codesign',
        '--force',
        '--deep',
        '--sign',
        'adea-local-codesign',
        '--identifier',
        'dev.adea.desktop.live',
        BUNDLE,
      ],
    })
  })

  test('ADEA_DEV_CODESIGN_IDENTITY picks another listed identity', () => {
    const plan = planDeveloperAppSigning({
      ...base,
      env: { ADEA_DEV_CODESIGN_IDENTITY: 'Apple Development: Someone (TEAM123456)' },
    })
    expect(plan.sign && plan.argv[4]).toBe('Apple Development: Someone (TEAM123456)')
  })

  test('a missing identity leaves the build ad-hoc and says why, without failing', () => {
    const plan = planDeveloperAppSigning({ ...base, identities: [] })
    expect(plan.sign).toBe(false)
    expect(!plan.sign && plan.reason).toBe('no_identity')
    expect(!plan.sign && plan.reason === 'no_identity' && plan.message).toContain(
      'ADEA_DEV_CODESIGN_IDENTITY'
    )
  })

  test('never signs a release build, another platform, or a missing bundle', () => {
    expect(planDeveloperAppSigning({ ...base, developerApp: false })).toEqual({
      sign: false,
      reason: 'not_developer_app',
    })
    expect(planDeveloperAppSigning({ ...base, platform: 'linux' })).toEqual({
      sign: false,
      reason: 'not_macos',
    })
    expect(planDeveloperAppSigning({ ...base, bundle: undefined })).toEqual({
      sign: false,
      reason: 'no_bundle',
    })
  })

  test('finds the real bundle beside its "-dev.app" symlink and reads its identifier', () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-dev-sign-'))
    try {
      const bundle = join(root, 'Adea (Dev).app')
      mkdirSync(join(bundle, 'Contents'), { recursive: true })
      writeFileSync(
        join(bundle, 'Contents', 'Info.plist'),
        '<plist><dict>\n\t<key>CFBundleIdentifier</key>\n\t<string>dev.adea.desktop.live</string>\n</dict></plist>'
      )
      symlinkSync('Adea (Dev).app', join(root, 'Adea (Dev)-dev.app'))
      expect(developerBundleIn(root)).toBe(bundle)
      expect(bundleIdentifier(bundle)).toBe('dev.adea.desktop.live')
      expect(developerBundleIn(join(root, 'missing'))).toBeUndefined()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
