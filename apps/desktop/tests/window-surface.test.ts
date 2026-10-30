// The glass setting's native half: the persisted preference decides whether
// the desktop window is created see-through. Nothing touches a real
// filesystem — the reader is scripted with throwaway directories.
import { describe, expect, test } from 'bun:test'
import { createWindowOptions } from '@adea-ai/app-framework/window-options'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { windowTransparentFor } from '../shell/src/window-surface'
import {
  nativeProfileMode,
  nativeWindowProfileOptions,
} from '../shell/src/native-profile-isolation'

function preferencesDir(body: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'adea-window-surface-'))
  mkdirSync(join(dir, 'desktop-state'))
  writeFileSync(join(dir, 'desktop-state', 'preferences.json'), JSON.stringify(body))
  return dir
}

describe('native window transparency preference', () => {
  test('shared window options preserve the native acceptance profile and chrome', () => {
    const dir = preferencesDir({ windowSurface: 'frosted' })
    try {
      const mode = nativeProfileMode({
        environment: {
          ADEA_INSTALLED_ACCEPTANCE_PROFILE_ID: '123e4567-e89b-42d3-a456-426614174000',
        },
        platform: 'darwin',
        darwinRelease: '23.0.0',
      })
      const options = {
        ...createWindowOptions({
          title: 'Adea',
          url: 'http://127.0.0.1:4789/',
          platform: 'darwin',
          transparent: windowTransparentFor(dir, 'darwin'),
        }),
        ...nativeWindowProfileOptions(mode),
      }
      expect(options).toMatchObject({
        title: 'Adea',
        url: 'http://127.0.0.1:4789/',
        renderer: 'native',
        transparent: true,
        titleBarStyle: 'hiddenInset',
        trafficLightOffset: { x: 0, y: 8 },
        frame: { width: 1280, height: 840, x: 120, y: 90 },
      })
      expect(mode?.partition).toContain('persist:adea-acceptance-')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  test('only the frosted surface on darwin creates a see-through window', () => {
    expect(windowTransparentFor(preferencesDir({ windowSurface: 'frosted' }), 'darwin')).toBe(true)
    expect(windowTransparentFor(preferencesDir({ windowSurface: 'theme' }), 'darwin')).toBe(false)
    expect(windowTransparentFor(preferencesDir({ windowSurface: 'opaque' }), 'darwin')).toBe(false)
    expect(windowTransparentFor(preferencesDir({ windowSurface: 'frosted' }), 'linux')).toBe(false)
  })

  test('a missing or unreadable preferences file stays opaque', () => {
    expect(
      windowTransparentFor(mkdtempSync(join(tmpdir(), 'adea-window-surface-')), 'darwin')
    ).toBe(false)
    expect(windowTransparentFor(join(tmpdir(), 'adea-window-surface-absent'), 'darwin')).toBe(false)
  })

  test('hostile JSON content never throws', () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-window-surface-'))
    mkdirSync(join(dir, 'desktop-state'))
    writeFileSync(join(dir, 'desktop-state', 'preferences.json'), 'not json at all')
    expect(windowTransparentFor(dir, 'darwin')).toBe(false)
    rmSync(dir, { recursive: true, force: true })
  })
})
