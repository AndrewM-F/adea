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
  type RendererStorageAnswer,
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
  options: { origin?: string; top?: boolean; store?: Record<string, string>; quota?: number } = {}
) {
  const store = new Map(Object.entries(options.store ?? {}))
  const localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (value.length > (options.quota ?? Infinity)) throw new Error('QuotaExceededError')
      store.set(key, String(value))
    },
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
      ).toMatchObject({ wanted: true, delta: 1 })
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

  test('a value the new store has no room for does not hold back the others', () =>
    withStateDir((stateDir) => {
      saveRendererStorageSnapshot({
        stateDir,
        platform: 'darwin',
        renderer: 'cef',
        origin: ORIGIN,
        entries: { huge: 'x'.repeat(200), rail: 'wide', sound: '1' },
      })
      const preload = rendererStorageCarryOverPreload({ stateDir, renderer: 'native' })!
      // The next launch tries only the missing one again.
      const first = runPreload(preload, { quota: 150 })
      expect(first).toEqual({
        rail: 'wide',
        sound: '1',
        [RENDERER_STORAGE_CARRIED_KEY]: '["huge"]',
      })
      expect(runPreload(preload, { store: first })).toEqual({
        huge: 'x'.repeat(200),
        rail: 'wide',
        sound: '1',
        [RENDERER_STORAGE_CARRIED_KEY]: '1',
      })
    }))

  test("a signed-out account's keys never come back for the next account", () =>
    withStateDir((stateDir) => {
      const owner = 'adea:account-storage-owner:v1'
      saveRendererStorageSnapshot({
        stateDir,
        platform: 'darwin',
        renderer: 'cef',
        origin: ORIGIN,
        entries: { huge: 'x'.repeat(200), draft: "A's draft", rail: 'wide', [owner]: 'A' },
      })
      const preload = rendererStorageCarryOverPreload({ stateDir, renderer: 'native' })!
      const first = runPreload(preload, { quota: 200 })
      expect(first).toMatchObject({ draft: "A's draft", [owner]: 'A' })
      const { draft: _signedOut, ...rest } = first
      // The same account again: only the value that never fitted is tried.
      expect(runPreload(preload, { store: { ...rest } })).not.toHaveProperty('draft')
      const next = { ...rest, [owner]: 'B' }
      expect(runPreload(preload, { store: next })).toEqual({
        ...next,
        [RENDERER_STORAGE_CARRIED_KEY]: '1',
      })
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

  test('a snapshot whose first start ended before its page loaded is still there after a week', () =>
    withStateDir((stateDir) => {
      saveRendererStorageSnapshot({
        stateDir,
        platform: 'darwin',
        renderer: 'cef',
        origin: ORIGIN,
        entries: { rail: 'wide' },
      })
      const day = 24 * 60 * 60 * 1000
      // Killed here: the window never ran it.
      expect(
        rendererStorageCarryOverPreload({ stateDir, renderer: 'native', now: 0 })
      ).not.toBeNull()
      const later = rendererStorageCarryOverPreload({ stateDir, renderer: 'native', now: 8 * day })
      expect(runPreload(later ?? '')).toMatchObject({ rail: 'wide' })
      expect(rendererStorageCarryOverPreload({ stateDir, renderer: 'native', now: 9 * day })).toBe(
        null
      )
      expect(existsSync(join(stateDir, RENDERER_STORAGE_SNAPSHOT_FILE))).toBe(false)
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

  describe('per-key deltas', () => {
    const cef = { platform: 'darwin', renderer: 'cef', origin: ORIGIN } as const
    const revisionOf = (answer: RendererStorageAnswer): string => {
      if (!answer.wanted || !('revision' in answer)) throw new Error('no revision')
      return answer.revision
    }
    const carried = (stateDir: string) =>
      runPreload(rendererStorageCarryOverPreload({ stateDir, renderer: 'native' }) ?? '')

    test('a delta on the last revision sets and removes keys and names a new revision', () =>
      withStateDir((stateDir) => {
        const first = saveRendererStorageSnapshot({
          ...cef,
          stateDir,
          entries: { rail: 'wide', sound: '1', theme: 'dark' },
        })
        expect(first).toEqual({ wanted: true, revision: expect.any(String), delta: 1 })
        const second = saveRendererStorageSnapshot({
          ...cef,
          stateDir,
          delta: {
            version: 1,
            baseRevision: revisionOf(first),
            set: { rail: 'narrow', editor: 'wrap' },
            remove: ['sound', 'absent'],
          },
        })
        expect(revisionOf(second)).not.toBe(revisionOf(first))
        // A further delta builds on the new revision.
        saveRendererStorageSnapshot({
          ...cef,
          stateDir,
          delta: {
            version: 1,
            baseRevision: revisionOf(second),
            set: { theme: 'light' },
            remove: [],
          },
        })
        expect(carried(stateDir)).toEqual({
          rail: 'narrow',
          editor: 'wrap',
          theme: 'light',
          [RENDERER_STORAGE_CARRIED_KEY]: '1',
        })
      }))

    test('a delta on another revision, version or origin, or on no snapshot, asks for the whole store', () =>
      withStateDir((stateDir) => {
        const path = join(stateDir, RENDERER_STORAGE_SNAPSHOT_FILE)
        const delta = (overrides: Record<string, unknown> = {}) => ({
          version: 1,
          baseRevision: 'r0',
          set: { rail: 'narrow' },
          remove: [],
          ...overrides,
        })
        expect(saveRendererStorageSnapshot({ ...cef, stateDir, delta: delta() })).toEqual({
          wanted: true,
          resync: true,
        })
        const revision = revisionOf(
          saveRendererStorageSnapshot({ ...cef, stateDir, entries: { rail: 'wide' } })
        )
        const before = readFileSync(path, 'utf8')
        for (const answer of [
          saveRendererStorageSnapshot({ ...cef, stateDir, delta: delta() }),
          saveRendererStorageSnapshot({
            ...cef,
            stateDir,
            delta: delta({ baseRevision: revision, version: 2 }),
          }),
          saveRendererStorageSnapshot({
            ...cef,
            stateDir,
            origin: 'http://127.0.0.1:9999',
            delta: delta({ baseRevision: revision }),
          }),
        ])
          expect(answer).toEqual({ wanted: true, resync: true })
        expect(readFileSync(path, 'utf8')).toBe(before)

        // A file an older shell wrote names no revision: no delta applies to it.
        writeFileSync(
          path,
          JSON.stringify({ version: 1, origin: ORIGIN, entries: { rail: 'wide' } })
        )
        expect(
          saveRendererStorageSnapshot({
            ...cef,
            stateDir,
            delta: delta({ baseRevision: revision }),
          })
        ).toEqual({ wanted: true, resync: true })
      }))

    test('an empty delta keeps the file and its revision', () =>
      withStateDir((stateDir) => {
        const path = join(stateDir, RENDERER_STORAGE_SNAPSHOT_FILE)
        const revision = revisionOf(
          saveRendererStorageSnapshot({ ...cef, stateDir, entries: { rail: 'wide' } })
        )
        const before = readFileSync(path, 'utf8')
        expect(
          saveRendererStorageSnapshot({
            ...cef,
            stateDir,
            delta: { version: 1, baseRevision: revision, set: {}, remove: [] },
          })
        ).toEqual({ wanted: true, revision, delta: 1 })
        expect(readFileSync(path, 'utf8')).toBe(before)
      }))

    test('a malformed delta, or one that breaks the bounds once applied, is refused', () =>
      withStateDir((stateDir) => {
        const revision = revisionOf(
          saveRendererStorageSnapshot({
            ...cef,
            stateDir,
            entries: { a: 'x'.repeat(3 * 1024 * 1024) },
          })
        )
        for (const bad of [
          null,
          { version: 1, baseRevision: revision, set: { a: 1 }, remove: [] },
          { version: 1, baseRevision: revision, set: {}, remove: [1] },
          { version: 1, baseRevision: revision, set: {} },
          { version: '1', baseRevision: revision, set: {}, remove: [] },
          {
            version: 1,
            baseRevision: revision,
            set: { [RENDERER_STORAGE_CARRIED_KEY]: '1' },
            remove: [],
          },
          {
            version: 1,
            baseRevision: revision,
            set: { b: 'y'.repeat(3 * 1024 * 1024) },
            remove: [],
          },
        ])
          expect(() => saveRendererStorageSnapshot({ ...cef, stateDir, delta: bad })).toThrow(
            'invalid renderer storage'
          )
      }))

    test('a renderer that sends only whole stores keeps working, and its last store is kept', () =>
      withStateDir((stateDir) => {
        for (const rail of ['wide', 'narrow'])
          expect(
            saveRendererStorageSnapshot({ ...cef, stateDir, entries: { rail } })
          ).toMatchObject({ wanted: true })
        expect(carried(stateDir)).toEqual({ rail: 'narrow', [RENDERER_STORAGE_CARRIED_KEY]: '1' })
      }))
  })
})
