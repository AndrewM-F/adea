// The Dock icon colourway's native half: the persisted pick decides which
// icon the shell asks for, and a shell with no native setter says so instead
// of claiming the icon changed.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import {
  APP_ICON_VARIANTS,
  appIconFile,
  dockIconFile,
  appIconFor,
  appIconToApplyAtStart,
  createAppIconApplier,
  isAppIconVariant,
} from '../shell/src/app-icon'

const created: string[] = []

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { force: true, recursive: true })
})

function preferencesDir(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'adea-app-icon-'))
  created.push(dir)
  mkdirSync(join(dir, 'desktop-state'))
  writeFileSync(join(dir, 'desktop-state', 'preferences.json'), body)
  return dir
}

describe('app icon preference', () => {
  test('applies a pick at start only when it differs from the packaged icon', () => {
    expect(appIconToApplyAtStart(preferencesDir(JSON.stringify({ appIcon: 'violet' })))).toBe(
      'violet'
    )
    expect(
      appIconToApplyAtStart(preferencesDir(JSON.stringify({ appIcon: 'white' })))
    ).toBeUndefined()
    expect(appIconToApplyAtStart(preferencesDir('{}'))).toBeUndefined()
  })

  test('reads the three colourways and defaults everything else to white', () => {
    for (const variant of APP_ICON_VARIANTS)
      expect(appIconFor(preferencesDir(JSON.stringify({ appIcon: variant })))).toBe(variant)
    expect(appIconFor(preferencesDir(JSON.stringify({ appIcon: 'green' })))).toBe('white')
    expect(appIconFor(preferencesDir(JSON.stringify({})))).toBe('white')
    expect(appIconFor(preferencesDir('not json at all'))).toBe('white')
    expect(appIconFor(join(preferencesDir('{}'), 'absent'))).toBe('white')
  })

  test('ships a Dock copy of every colourway, inset on the icon grid', () => {
    const iconsDir = join(import.meta.dir, '../shell/resources/app-icons')
    for (const variant of APP_ICON_VARIANTS) {
      // PNG IHDR: width and height are big-endian at bytes 16 and 20.
      const png = readFileSync(dockIconFile(iconsDir, variant))
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([512, 512])
      expect(existsSync(appIconFile(iconsDir, variant))).toBe(true)
    }
  })

  test('accepts only the known colourways', () => {
    expect(isAppIconVariant('violet')).toBe(true)
    for (const value of ['', 'Violet', '../white', 7, null, undefined])
      expect(isAppIconVariant(value)).toBe(false)
  })
})

describe('app icon applier', () => {
  test('asks the native port for the picked colourway on macOS', async () => {
    const files: string[] = []
    const apply = createAppIconApplier({
      iconsDir: '/app/app-icons',
      platform: 'darwin',
      native: (file) => void files.push(file),
    })
    expect(await apply('black')).toBe(true)
    // The Dock gets the inset copy, which sits on the icon grid like every other Dock icon.
    expect(files).toEqual([dockIconFile('/app/app-icons', 'black')])
    expect(files[0]).toBe('/app/app-icons/dock-black.png')
  })

  test('reports not applied without a native port, off macOS, or when the port fails', async () => {
    expect(await createAppIconApplier({ iconsDir: '/x', platform: 'darwin' })('white')).toBe(false)
    expect(
      await createAppIconApplier({ iconsDir: '/x', platform: 'linux', native: () => undefined })(
        'white'
      )
    ).toBe(false)
    expect(
      await createAppIconApplier({
        iconsDir: '/x',
        platform: 'darwin',
        native: () => {
          throw new Error('no dock')
        },
      })('white')
    ).toBe(false)
  })
})
