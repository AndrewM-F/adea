import { readFileSync, writeFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// Capacitor resolves Bun's symlinks into versioned or machine-local cache paths.
// Keep Gradle pointing at the mobile package's stable dependency entry instead.
export function normalizeAndroidSettings(source) {
  const pattern = /^project\(':capacitor-android'\)\.projectDir = new File\('[^'\r\n]*'\)\r?$/gm
  const matches = [...source.matchAll(pattern)]
  if (matches.length !== 1) throw new Error('Expected one Capacitor Android project directory')
  return source.replace(
    pattern,
    "project(':capacitor-android').projectDir = new File('../node_modules/@capacitor/android/capacitor')"
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.env.CAPACITOR_PLATFORM_NAME === 'android') {
    const root = resolve(import.meta.dirname, '../apps/mobile')
    const dependency = resolve(root, 'node_modules/@capacitor/android/capacitor')
    if (!statSync(dependency).isDirectory())
      throw new Error('Capacitor Android dependency is missing')
    const settings = resolve(root, 'android/capacitor.settings.gradle')
    const source = readFileSync(settings, 'utf8')
    const normalized = normalizeAndroidSettings(source)
    if (source !== normalized) writeFileSync(settings, normalized)
  }
}
