import { Effect } from 'effect'
import { readFileSync, writeFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { hostSync, runHostSync } from './host-effect.ts'

// Capacitor resolves Bun's symlinks into versioned or machine-local cache paths.
// Keep Gradle and Swift packages pointing at the mobile package's stable dependency entries instead.
export function normalizeAndroidSettings(source: string): string {
  const pattern = /^project\(':capacitor-android'\)\.projectDir = new File\('[^'\r\n]*'\)\r?$/gm
  const matches = [...source.matchAll(pattern)]
  if (matches.length !== 1) throw new Error('Expected one Capacitor Android project directory')
  return source
    .replace(
      pattern,
      "project(':capacitor-android').projectDir = new File('../node_modules/@capacitor/android/capacitor')"
    )
    .replace(
      /^(project\(':[^']+'\)\.projectDir = new File\(')[^'\r\n]*\/node_modules\/(@capacitor\/[^'\r\n]+'\))\r?$/gm,
      '$1../node_modules/$2'
    )
}

/** The generated Swift package manifest, with each plugin at its stable dependency entry. */
export function normalizeSwiftPackage(source: string): string {
  return source.replace(
    /(\.package\(name: "[^"]+", path: ")[^"]*\/node_modules\/(@capacitor\/[^"]+"\))/g,
    '$1../../../node_modules/$2'
  )
}

/** Rewrite the generated Gradle settings of the mobile package at `root` in place when needed. */
export const normalizeMobileAndroidSettingsEffect = (root: string) =>
  Effect.gen(function* () {
    const dependency = resolve(root, 'node_modules/@capacitor/android/capacitor')
    const found = yield* hostSync(() => statSync(dependency, { throwIfNoEntry: false }))
    if (!found?.isDirectory())
      return yield* Effect.fail(new Error('Capacitor Android dependency is missing'))
    const settings = resolve(root, 'android/capacitor.settings.gradle')
    const source = yield* hostSync(() => readFileSync(settings, 'utf8'))
    const normalized = yield* hostSync(() => normalizeAndroidSettings(source))
    if (source !== normalized) yield* hostSync(() => writeFileSync(settings, normalized))
    return source !== normalized
  })

/** Rewrite the generated Gradle settings of the mobile package at `root` in place when needed. */
export function normalizeMobileAndroidSettings(root: string): boolean {
  return runHostSync(normalizeMobileAndroidSettingsEffect(root))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = resolve(import.meta.dirname, '../../apps/mobile')
  if (process.env.CAPACITOR_PLATFORM_NAME === 'android') normalizeMobileAndroidSettings(root)
  if (process.env.CAPACITOR_PLATFORM_NAME === 'ios') {
    const manifest = resolve(root, 'ios/App/CapApp-SPM/Package.swift')
    writeFileSync(manifest, normalizeSwiftPackage(readFileSync(manifest, 'utf8')))
  }
}
