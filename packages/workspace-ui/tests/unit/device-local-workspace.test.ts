import { describe, expect, test } from 'bun:test'
import type { WorkspaceSummary } from '@adea-ai/types'

import {
  createDeviceLocalIdentity,
  deviceLocalWorkspaceStorageKey,
} from '../../src/device-local-workspace'

function memoryStorage(initial?: string): Storage {
  const values = new Map<string, string>()
  if (initial !== undefined) values.set(deviceLocalWorkspaceStorageKey, initial)
  return {
    get length() {
      return values.size
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => void values.delete(key),
    setItem: (key, value) => void values.set(key, value),
  }
}

const home = {
  accent: null,
  canArchive: false,
  canDelete: false,
  id: 'home-1',
  isPersonal: true,
  logo: { kind: 'home' },
  name: 'Home',
  scene: 'home',
  sortOrder: 0,
  updatedAt: '2026-11-03T00:00:00.000Z',
  version: 1,
} as WorkspaceSummary

describe('device-local workspace identity', () => {
  test('saves the look on the device and applies it to that workspace only', async () => {
    const storage = memoryStorage()
    const identity = createDeviceLocalIdentity(storage)
    await identity.update('home-1', { name: ' My Mac ', logo: { kind: 'icon', value: 'rocket' } })
    expect(identity.apply(home)).toMatchObject({ name: 'My Mac', logo: { value: 'rocket' } })
    expect(identity.apply({ ...home, id: 'other' }).name).toBe('Home')
    // A new session reads it back.
    expect(createDeviceLocalIdentity(storage).apply(home).name).toBe('My Mac')
  })

  test('drops damaged fields and refuses a change with nothing valid in it', async () => {
    const stored = JSON.stringify({ 'home-1': { name: 7, accent: 'not-a-color', scene: 'work' } })
    const identity = createDeviceLocalIdentity(memoryStorage(stored))
    expect(identity.apply(home)).toMatchObject({ name: 'Home', accent: null, scene: 'work' })
    await expect(identity.update('home-1', { name: '   ' })).rejects.toThrow()
    expect(createDeviceLocalIdentity(memoryStorage('{not json')).apply(home).name).toBe('Home')
  })

  test('Home draws the house when an older default (box or monogram) was saved', () => {
    for (const kind of ['box', 'monogram'] as const) {
      const stored = JSON.stringify({ 'home-1': { logo: { kind } } })
      const identity = createDeviceLocalIdentity(memoryStorage(stored))
      expect(identity.apply(home).logo).toEqual({ kind: 'home' })
      expect(identity.apply({ ...home, logo: { kind } }).logo).toEqual({ kind: 'home' })
      // Another workspace keeps its box.
      expect(
        identity.apply({ ...home, id: 'other', isPersonal: false, logo: { kind } }).logo
      ).toEqual({ kind })
    }
    // A box picked in Settings is an icon, and stays.
    const picked = JSON.stringify({ 'home-1': { logo: { kind: 'icon', value: 'box' } } })
    expect(createDeviceLocalIdentity(memoryStorage(picked)).apply(home).logo).toEqual({
      kind: 'icon',
      value: 'box',
    })
  })
})
