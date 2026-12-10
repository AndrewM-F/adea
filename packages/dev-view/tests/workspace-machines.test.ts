// Settings › Workspaces › Machines: a workspace turns machines off; every other workspace, and
// This computer, keep them. The record lives on this device and survives a damaged entry.
import { describe, expect, test } from 'bun:test'

import {
  createWorkspaceMachines,
  normalizeWorkspaceMachines,
  sidebarMachineIds,
  workspaceMachinesStorageKey,
} from '../src/machines/workspace-machines'

function memoryStorage(): Storage {
  const values = new Map<string, string>()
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

describe('workspace machines', () => {
  test('every machine is on until a workspace turns it off, and only there', () => {
    const storage = memoryStorage()
    const store = createWorkspaceMachines(storage)
    expect(store.uses('studio', 'ssh:devbox')).toBe(true)
    store.set('studio', ['direct:abc', 'ssh:devbox'], false)
    expect(store.uses('studio', 'ssh:devbox')).toBe(false)
    expect(store.uses('studio', ['direct:abc'])).toBe(false)
    expect(store.uses('lab', 'ssh:devbox')).toBe(true)
    expect(store.uses(undefined, 'ssh:devbox')).toBe(true)
    store.set('studio', ['ssh:devbox', 'direct:abc'], true)
    expect(store.uses('studio', 'ssh:devbox')).toBe(true)
    expect(JSON.parse(storage.getItem(workspaceMachinesStorageKey)!)).toEqual({})
  })

  test('This computer cannot be turned off', () => {
    const store = createWorkspaceMachines(memoryStorage())
    store.set('studio', 'local', false)
    expect(store.uses('studio', 'local')).toBe(true)
    expect(store.off('studio')).toEqual([])
  })

  test('a stored choice is read back, and a damaged one is dropped', () => {
    const storage = memoryStorage()
    storage.setItem(
      workspaceMachinesStorageKey,
      JSON.stringify({ studio: ['ssh:devbox', 7, 'ssh:devbox', 'local'], lab: 'x' })
    )
    const store = createWorkspaceMachines(storage)
    expect(store.off('studio')).toEqual(['ssh:devbox'])
    expect(store.off('lab')).toEqual([])
    expect(normalizeWorkspaceMachines([1, 2])).toEqual({})
    storage.setItem(workspaceMachinesStorageKey, '{not json')
    expect(createWorkspaceMachines(storage).off('studio')).toEqual([])
  })

  test('a sidebar machine is matched by every id the directory gives it', () => {
    expect(sidebarMachineIds({ ssh: 'devbox' })).toEqual(['ssh:devbox'])
    expect(sidebarMachineIds({ peer: 'account:node-1' })).toEqual([
      'account:node-1',
      'device:node-1',
    ])
    expect(sidebarMachineIds({ peer: 'abc' })).toContain('direct:abc')
  })
})
