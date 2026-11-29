import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  RENDERER_STORAGE_CARRIED_KEY,
  RENDERER_STORAGE_SNAPSHOT_FILE,
  parseRendererStorageEntries,
  rendererStorageCarryOverPreload,
  rendererStorageCarryOverWindowOptions,
  saveRendererStorageSnapshot,
  wantsRendererStorageSnapshot,
} from '../shell/src/renderer-storage-carryover'

const ORIGIN = 'http://127.0.0.1:4789'

function withStateDir(body: (stateDir: string) => void) {
  const stateDir = mkdtempSync(join(tmpdir(), 'adea-renderer-storage-'))
  try {
    body(stateDir)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
}

/** Runs a preload against a fake window and returns its store. */
function runPreload(
  preload: string,
  options: { origin?: string; top?: boolean; store?: Record<string, string> } = {}
) {
  const store = new Map(Object.entries(options.store ?? {}))
  const localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, String(value)),
  }
  const window: Record<string, unknown> = { localStorage }
  window.top = options.top === false ? {} : window
  // eslint-disable-next-line no-new-func -- the preload is a script the window runs as source
  new Function('window', 'location', preload)(window, { origin: options.origin ?? ORIGIN })
  return Object.fromEntries(store)
}

describe('renderer storage carry-over', () => {
  test('only a CEF window on macOS or Windows keeps snapshots', () => {
    expect(wantsRendererStorageSnapshot('darwin', 'cef')).toBe(true)
    expect(wantsRendererStorageSnapshot('win32', 'cef')).toBe(true)
    expect(wantsRendererStorageSnapshot('linux', 'cef')).toBe(false)
    expect(wantsRendererStorageSnapshot('darwin', 'native')).toBe(false)
  })

  test('entries must be a bounded string map without the carried marker', () => {
    expect(parseRendererStorageEntries({ a: '1' })).toEqual({ a: '1' })
    for (const bad of [null, [], 'x', { a: 1 }, { [RENDERER_STORAGE_CARRIED_KEY]: '1' }])
      expect(() => parseRendererStorageEntries(bad)).toThrow('invalid renderer storage')
    expect(() => parseRendererStorageEntries({ a: 'x'.repeat(5 * 1024 * 1024) })).toThrow(
      'invalid renderer storage'
    )
  })

  test('a system-webview shell answers that it does not want snapshots and writes nothing', () =>
    withStateDir((stateDir) => {
      expect(
        saveRendererStorageSnapshot({
          stateDir,
          platform: 'darwin',
          renderer: 'native',
          origin: ORIGIN,
          entries: { a: '1' },
        })
      ).toEqual({ wanted: false })
      expect(existsSync(join(stateDir, RENDERER_STORAGE_SNAPSHOT_FILE))).toBe(false)
    }))

  test('a CEF snapshot fills only missing keys in the system webview, once', () =>
    withStateDir((stateDir) => {
      expect(
        saveRendererStorageSnapshot({
          stateDir,
          platform: 'darwin',
          renderer: 'cef',
          origin: ORIGIN,
          entries: { rail: 'wide', theme: 'old', tricky: '</script><script>alert(1)</script>' },
        })
      ).toEqual({ wanted: true })
      expect(rendererStorageCarryOverPreload({ stateDir, renderer: 'cef' })).toBeNull()

      const preload = rendererStorageCarryOverPreload({ stateDir, renderer: 'native', now: 1000 })
      expect(preload).not.toBeNull()
      expect(preload).not.toContain('</script>')
      const carried = runPreload(preload ?? '', { store: { theme: 'new' } })
      expect(carried).toEqual({
        rail: 'wide',
        theme: 'new',
        tricky: '</script><script>alert(1)</script>',
        [RENDERER_STORAGE_CARRIED_KEY]: '1',
      })
      // The marker stops a second application, even after the person changed a carried key.
      expect(runPreload(preload ?? '', { store: { ...carried, rail: 'narrow' } }).rail).toBe(
        'narrow'
      )
    }))

  test('the preload applies nothing in a child frame or on another origin', () =>
    withStateDir((stateDir) => {
      saveRendererStorageSnapshot({
        stateDir,
        platform: 'darwin',
        renderer: 'cef',
        origin: ORIGIN,
        entries: { rail: 'wide' },
      })
      const preload = rendererStorageCarryOverPreload({ stateDir, renderer: 'native' }) ?? ''
      expect(runPreload(preload, { top: false })).toEqual({})
      expect(runPreload(preload, { origin: 'http://127.0.0.1:9999' })).toEqual({})
    }))

  test('the snapshot is removed a week after it was first applied', () =>
    withStateDir((stateDir) => {
      saveRendererStorageSnapshot({
        stateDir,
        platform: 'win32',
        renderer: 'cef',
        origin: ORIGIN,
        entries: { rail: 'wide' },
      })
      const path = join(stateDir, RENDERER_STORAGE_SNAPSHOT_FILE)
      expect(rendererStorageCarryOverPreload({ stateDir, renderer: 'native', now: 0 })).not.toBe(
        null
      )
      expect(JSON.parse(readFileSync(path, 'utf8')).appliedAt).toBe(0)
      const day = 24 * 60 * 60 * 1000
      expect(
        rendererStorageCarryOverPreload({ stateDir, renderer: 'native', now: 6 * day })
      ).not.toBeNull()
      expect(rendererStorageCarryOverPreload({ stateDir, renderer: 'native', now: 8 * day })).toBe(
        null
      )
      expect(existsSync(path)).toBe(false)
    }))

  test('a damaged snapshot opens the window without a preload', () =>
    withStateDir((stateDir) => {
      writeFileSync(join(stateDir, RENDERER_STORAGE_SNAPSHOT_FILE), '{"version":1')
      expect(rendererStorageCarryOverPreload({ stateDir, renderer: 'native' })).toBeNull()
      expect(rendererStorageCarryOverWindowOptions({ stateDir, renderer: 'native' })).toEqual({})
    }))

  test('the window options carry the preload only when there is one', () =>
    withStateDir((stateDir) => {
      saveRendererStorageSnapshot({
        stateDir,
        platform: 'darwin',
        renderer: 'cef',
        origin: ORIGIN,
        entries: { rail: 'wide' },
      })
      expect(rendererStorageCarryOverWindowOptions({ stateDir, renderer: 'cef' })).toEqual({})
      const options = rendererStorageCarryOverWindowOptions({ stateDir, renderer: 'native' })
      expect(typeof options.preload).toBe('string')
    }))
})
