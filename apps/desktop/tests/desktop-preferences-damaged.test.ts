import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createDesktopPreferencesStore } from '../shell/src/desktop-preferences-store'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function saved() {
  const stateDir = mkdtempSync(join(tmpdir(), 'preferences-damaged-'))
  roots.push(stateDir)
  const store = createDesktopPreferencesStore(stateDir)
  const { revision } = store.snapshot()
  store.compareSave(revision, { theme: 'dark' })
  return stateDir
}

const kept = (stateDir: string, name: string) =>
  readdirSync(stateDir).filter((entry) => entry.startsWith(`${name}.corrupt-`))

for (const [name, survives] of [
  ['preferences.json', false],
  ['preferences-revision.json', true],
  ['preferences-coordination.sqlite', true],
] as const)
  for (const damage of ['', '{"cut', 'not a database, and long enough to have a header'])
    test(`settings save again after ${name} holds ${JSON.stringify(damage)}`, () => {
      const stateDir = saved()
      const path = join(stateDir, name)
      writeFileSync(path, damage)
      const store = createDesktopPreferencesStore(stateDir)
      const current = store.snapshot()
      expect(current.preferences).toEqual(survives ? { theme: 'dark' } : null)
      expect(store.compareSave(current.revision, { theme: 'light' }).updated).toBe(true)
      expect(store.snapshot().preferences).toEqual({ theme: 'light' })
      // An empty database is a new one to SQLite; every other damaged file is kept.
      const copies = kept(stateDir, name)
      if (name === 'preferences-coordination.sqlite' && damage === '') return
      expect(copies).toHaveLength(1)
      expect(readFileSync(join(stateDir, copies[0]!), 'utf8')).toBe(damage)
    })

test('a lost token file refuses older tokens and shells that save without one', () => {
  const stateDir = saved()
  const old = createDesktopPreferencesStore(stateDir).snapshot().revision
  rmSync(join(stateDir, 'preferences-revision.json'))
  const store = createDesktopPreferencesStore(stateDir)
  expect(() => store.saveLegacy({ theme: 'old' })).toThrow('versioned_required')
  expect(store.compareSave(old, { theme: 'old' }).updated).toBe(false)
  expect(store.snapshot().preferences).toEqual({ theme: 'dark' })
})

test('settings load and save after damage past the first bytes of the lock file', () => {
  const stateDir = saved()
  const path = join(stateDir, 'preferences-coordination.sqlite')
  const lock = readFileSync(path)
  // SQLite opens such a file: the damage shows only once its table is read.
  writeFileSync(path, lock.fill(0, 4096))
  const store = createDesktopPreferencesStore(stateDir)
  const current = store.snapshot()
  expect(current.preferences).toEqual({ theme: 'dark' })
  expect(store.compareSave(current.revision, { theme: 'light' }).updated).toBe(true)
  expect(createDesktopPreferencesStore(stateDir).snapshot().preferences).toEqual({ theme: 'light' })
  expect(kept(stateDir, 'preferences-coordination.sqlite')).toHaveLength(1)
})
