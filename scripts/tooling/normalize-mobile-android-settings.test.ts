import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  normalizeAndroidSettings,
  normalizeMobileAndroidSettings,
  normalizeSwiftPackage,
} from './normalize-mobile-android-settings.ts'

const stable =
  "project(':capacitor-android').projectDir = new File('../node_modules/@capacitor/android/capacitor')"
const generated = (path: string) =>
  "// generated\ninclude ':capacitor-android'\nproject(':capacitor-android').projectDir = new File('" +
  path +
  "')\ninclude ':other-plugin'\n"

describe('portable Capacitor Android settings', () => {
  for (const path of [
    '../../../node_modules/.bun/@capacitor+android@8.5.0+hash/node_modules/@capacitor/android/capacitor',
    '../../../../Users/example user/.bun/install/cache/links/android/capacitor',
    '../node_modules/@capacitor/android/capacitor',
  ]) {
    test('normalizes ' + path, () => {
      const output = normalizeAndroidSettings(generated(path))
      expect(output).toContain(stable)
      expect(output).toContain("include ':other-plugin'")
      expect(output).not.toContain('.bun')
      expect(normalizeAndroidSettings(output)).toBe(output)
    })
  }
  test('keeps plugin projects and Swift packages at their dependency entries', () => {
    const cache = '../../../node_modules/.bun/@capacitor+app@9.0.2+hash/node_modules/@capacitor/app'
    const gradle = `${generated('x')}project(':capacitor-app').projectDir = new File('${cache}/android')\n`
    expect(normalizeAndroidSettings(gradle)).toContain(
      "project(':capacitor-app').projectDir = new File('../node_modules/@capacitor/app/android')"
    )
    const local = '.package(name: "capacitor-ios", path: "symlinks/capacitor-ios")'
    const swift = normalizeSwiftPackage(
      `${local},\n.package(name: "CapacitorApp", path: "../../${cache}")`
    )
    expect(swift).toBe(
      `${local},\n.package(name: "CapacitorApp", path: "../../../node_modules/@capacitor/app")`
    )
  })
  test('fails closed when generator format changes or duplicates the project', () => {
    expect(() => normalizeAndroidSettings("include ':capacitor-android'\n")).toThrow()
    expect(() => normalizeAndroidSettings(generated('one') + generated('two'))).toThrow()
  })
  test('both canonical sync and standalone update keep generated paths portable', () => {
    const manifest = JSON.parse(
      readFileSync(new URL('../../apps/mobile/package.json', import.meta.url), 'utf8')
    )
    const command = 'node ../../scripts/tooling/normalize-mobile-android-settings.ts'
    expect(manifest.scripts['capacitor:sync:after']).toBe(command)
    expect(manifest.scripts['capacitor:update:after']).toBe(command)
    expect(
      readFileSync(
        new URL('../../apps/mobile/android/capacitor.settings.gradle', import.meta.url),
        'utf8'
      )
    ).toContain(stable)
  })
})

// AGP 9 rejects the legacy no-optimization default even for debug builds.
test('Android uses the supported ProGuard default without enabling minification', () => {
  const build = readFileSync(
    new URL('../../apps/mobile/android/app/build.gradle', import.meta.url),
    'utf8'
  )
  expect(build).toContain("getDefaultProguardFile('proguard-android-optimize.txt')")
  expect(build).toContain('minifyEnabled false')
})

test('rewrites the settings file of a mobile package once and refuses a missing dependency', () => {
  const root = mkdtempSync(join(tmpdir(), 'android-settings-'))
  try {
    mkdirSync(join(root, 'android'), { recursive: true })
    const settings = join(root, 'android/capacitor.settings.gradle')
    writeFileSync(settings, generated('../../../node_modules/.bun/x/capacitor'))
    expect(() => normalizeMobileAndroidSettings(root)).toThrow('dependency is missing')
    mkdirSync(join(root, 'node_modules/@capacitor/android/capacitor'), { recursive: true })
    expect(normalizeMobileAndroidSettings(root)).toBe(true)
    expect(readFileSync(settings, 'utf8')).toContain(stable)
    expect(normalizeMobileAndroidSettings(root)).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
