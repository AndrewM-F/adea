// What makes ADEA's own process the one macOS asks about: the usage descriptions in the main
// bundle's Info.plist (TCC refuses an ask without them, so ADEA never appeared under Privacy &
// Security › Microphone), the hardened-runtime entitlement for audio input, and the relaunch
// that applies a new Screen Recording grant.
import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createAppRelaunch, relaunchArgv } from '../shell/src/app-relaunch'
import {
  addPrivacyUsageDescriptions,
  PRIVACY_USAGE_DESCRIPTIONS,
  withPrivacyUsageDescriptions,
} from '../shell/scripts/privacy-usage-descriptions'

const PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>CFBundleIdentifier</key>
\t<string>dev.adea.desktop</string>
</dict>
</plist>
`

describe('privacy usage descriptions', () => {
  test('adds the microphone, speech and Apple Events descriptions inside the top-level dict', () => {
    const plist = withPrivacyUsageDescriptions(PLIST)
    for (const [key, value] of Object.entries(PRIVACY_USAGE_DESCRIPTIONS)) {
      expect(plist).toContain(`<key>${key}</key>\n\t<string>${value}</string>`)
    }
    expect(plist.indexOf('NSMicrophoneUsageDescription')).toBeLessThan(plist.lastIndexOf('</dict>'))
    expect(plist.trimEnd().endsWith('</plist>')).toBe(true)
    // Idempotent, and an existing description is kept.
    expect(withPrivacyUsageDescriptions(plist)).toBe(plist)
    const own = PLIST.replace(
      '</dict>',
      '\t<key>NSMicrophoneUsageDescription</key>\n\t<string>Mine.</string>\n</dict>'
    )
    const merged = withPrivacyUsageDescriptions(own)
    expect(merged.match(/NSMicrophoneUsageDescription/g)?.length).toBe(1)
    expect(merged).toContain('<string>Mine.</string>')
  })

  test('escapes copy and refuses a plist it cannot edit as text', () => {
    expect(withPrivacyUsageDescriptions(PLIST, { NSTest: 'a & <b>' })).toContain(
      '<string>a &amp; &lt;b&gt;</string>'
    )
    expect(() => withPrivacyUsageDescriptions('bplist00binary')).toThrow('not an XML plist')
  })

  test('edits the main app bundle only, not nested helper apps', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-privacy-plist-'))
    try {
      const app = join(root, 'stable', 'Adea.app', 'Contents')
      const helper = join(app, 'Frameworks', 'bun Helper.app', 'Contents')
      mkdirSync(helper, { recursive: true })
      writeFileSync(join(app, 'Info.plist'), PLIST)
      writeFileSync(join(helper, 'Info.plist'), PLIST)
      expect(await addPrivacyUsageDescriptions(root)).toEqual([join(app, 'Info.plist')])
      expect(readFileSync(join(app, 'Info.plist'), 'utf8')).toContain(
        'NSMicrophoneUsageDescription'
      )
      expect(readFileSync(join(helper, 'Info.plist'), 'utf8')).toBe(PLIST)
      expect(await addPrivacyUsageDescriptions(root)).toEqual([])
    } finally {
      rmSync(root, { force: true, recursive: true })
    }
  })

  test('the build config carries the audio-input entitlement and runs the plist step', () => {
    const config = readFileSync(join(import.meta.dir, '../shell/electrobun.config.ts'), 'utf8')
    expect(config).toContain("'com.apple.security.device.audio-input': true")
    const hook = readFileSync(
      join(import.meta.dir, '../shell/scripts/secure-windows-build.ts'),
      'utf8'
    )
    expect(hook).toContain('addPrivacyUsageDescriptions(root)')
  })
})

describe('relaunch', () => {
  test('waits for this process, then reopens the same bundle, with no interpolation', () => {
    const spawned: (readonly string[])[] = []
    let quits = 0
    const relaunch = createAppRelaunch({
      platform: 'darwin',
      execPath: '/Applications/Adea.app/Contents/MacOS/bun',
      pid: 4242,
      spawn: (argv) => spawned.push(argv),
      quit: () => {
        quits += 1
      },
    })
    expect(relaunch).toBeDefined()
    relaunch!()
    expect(spawned).toEqual([relaunchArgv(4242, '/Applications/Adea.app')])
    expect(spawned[0]?.slice(3)).toEqual(['adea-relaunch', '4242', '/Applications/Adea.app'])
    expect(quits).toBe(1)
  })

  test('the developer app asks its runner for a new shell instead of reopening its bundle', () => {
    const spawned: (readonly string[])[] = []
    let quits = 0
    let restarts = 0
    const relaunch = createAppRelaunch({
      platform: 'darwin',
      execPath: '/x/build.noindex/dev-macos-arm64/Adea (Dev).app/Contents/MacOS/bun',
      pid: 4242,
      spawn: (argv) => spawned.push(argv),
      quit: () => {
        quits += 1
      },
      restartShell: () => {
        restarts += 1
      },
    })
    relaunch!()
    // Reopening the bundle alone would start it without the dev server it needs.
    expect(spawned).toEqual([])
    expect(quits).toBe(0)
    expect(restarts).toBe(1)
    expect(
      createAppRelaunch({ platform: 'linux', quit: () => undefined, restartShell: () => undefined })
    ).toBeUndefined()
  })

  test('is unavailable off macOS and for a shell run from source', () => {
    const quit = () => undefined
    expect(
      createAppRelaunch({ platform: 'linux', execPath: '/x/Adea.app/Contents/MacOS/bun', quit })
    ).toBeUndefined()
    expect(
      createAppRelaunch({ platform: 'darwin', execPath: '/usr/local/bin/bun', quit })
    ).toBeUndefined()
  })
})
