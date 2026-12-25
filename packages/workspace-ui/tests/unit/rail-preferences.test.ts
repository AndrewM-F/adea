import { describe, expect, test } from 'bun:test'

import {
  defaultRailPreferences,
  markNewRailApp,
  RAIL_NEW_APPS_STORAGE_KEY,
  onRailChangedElsewhere,
  RAIL_PREFERENCES_STORAGE_KEY,
  readNewRailApps,
  writeNewRailApps,
  normalizeRailPreferences,
  railMoveAnnouncement,
  readRailPreferences,
  reorderRailItems,
  reorderRailItemsRelativeTo,
  resolveRailItems,
  setRailItemHidden,
  writeRailPreferences,
  type RailItem,
} from '../../src/rail-preferences'

// The rail's views, as the shell lists them from the app registry.
const views: readonly RailItem[] = [
  { id: 'virtual', label: 'Virtual view', kind: 'optional-app' },
  { id: 'agent', label: 'Agent view', kind: 'core-view' },
  { id: 'dev', label: 'Dev view', kind: 'core-view' },
]

const items: readonly RailItem[] = [
  ...views,
  { id: 'app:roadmap', label: 'Roadmap', kind: 'optional-app' },
]

function memoryStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial))
  return {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => void store.set(key, value),
  }
}

describe('rail preferences', () => {
  test('defaults keep the canonical core-view order and hide nothing', () => {
    expect(defaultRailPreferences).toEqual({
      version: 1,
      order: ['agent', 'dev'],
      hidden: [],
    })
    expect(resolveRailItems(defaultRailPreferences, items).map((item) => item.id)).toEqual([
      'agent',
      'dev',
      'virtual',
      'app:roadmap',
    ])
  })

  test('ordering follows the stored order with unrecorded items appended', () => {
    const resolved = resolveRailItems(
      { version: 1, order: ['dev', 'agent', 'virtual'], hidden: [] },
      items
    )
    expect(resolved.map((item) => item.id)).toEqual(['dev', 'agent', 'virtual', 'app:roadmap'])
  })

  test('unknown contributions preserved in the record keep their position', () => {
    const resolved = resolveRailItems(
      { version: 1, order: ['agent', 'app:future', 'dev'], hidden: [] },
      views
    )
    expect(resolved.map((item) => item.id)).toEqual(['agent', 'dev', 'virtual'])
  })

  test('hidden items drop out, but the active view never disappears', () => {
    const hidden = setRailItemHidden(defaultRailPreferences, 'agent', true)
    expect(resolveRailItems(hidden, items, 'dev').map((item) => item.id)).toEqual([
      'dev',
      'virtual',
      'app:roadmap',
    ])
    // Agent is active: it stays visible despite being hidden.
    expect(resolveRailItems(hidden, items, 'agent').map((item) => item.id)).toContain('agent')
  })

  test('reorder swaps neighbors and preserves unknown trailing ids', () => {
    const preferences = {
      version: 1 as const,
      order: ['virtual', 'agent', 'dev', 'app:future'],
      hidden: [] as readonly string[],
    }
    expect(reorderRailItems(preferences, 'dev', 'up').order).toEqual([
      'virtual',
      'dev',
      'agent',
      'app:future',
    ])
    expect(reorderRailItems(preferences, 'virtual', 'up')).toBe(preferences)
    expect(reorderRailItems(preferences, 'missing', 'up')).toBe(preferences)
  })

  test('reorder crosses disabled and unknown entries while preserving their slots', () => {
    const preferences = {
      version: 1 as const,
      order: ['virtual', 'agent', 'app:future', 'dev'],
      hidden: ['agent'],
    }
    const enabledIds = ['virtual', 'dev']
    const moved = reorderRailItems(preferences, 'dev', 'up', enabledIds)
    expect(moved.order).toEqual(['dev', 'agent', 'app:future', 'virtual'])
    expect(moved.hidden).toBe(preferences.hidden)
    expect(reorderRailItems(moved, 'dev', 'up', ['dev', 'virtual'])).toBe(moved)
    expect(reorderRailItems(moved, 'virtual', 'down', ['dev', 'virtual'])).toBe(moved)
    expect(reorderRailItems(preferences, 'agent', 'up', enabledIds)).toBe(preferences)
    expect(reorderRailItems(moved, 'dev', 'down', ['dev', 'virtual']).order).toEqual(
      preferences.order
    )
  })

  test('a drop places the view directly before or after its target', () => {
    const preferences = {
      version: 1 as const,
      order: ['virtual', 'agent', 'dev'],
      hidden: [] as readonly string[],
    }
    expect(reorderRailItemsRelativeTo(preferences, 'dev', 'virtual').order).toEqual([
      'dev',
      'virtual',
      'agent',
    ])
    expect(reorderRailItemsRelativeTo(preferences, 'virtual', 'dev', 'after').order).toEqual([
      'agent',
      'dev',
      'virtual',
    ])
    // A drop on itself, an unknown target, or an unrecorded id changes nothing.
    expect(reorderRailItemsRelativeTo(preferences, 'agent', 'agent')).toBe(preferences)
    expect(reorderRailItemsRelativeTo(preferences, 'agent', 'missing')).toBe(preferences)
    expect(reorderRailItemsRelativeTo(preferences, 'missing', 'agent')).toBe(preferences)
  })

  test('a drop preserves hidden and unknown entries around the moved slot', () => {
    const preferences = {
      version: 1 as const,
      order: ['virtual', 'agent', 'app:future', 'dev'],
      hidden: ['agent'] as readonly string[],
    }
    const moved = reorderRailItemsRelativeTo(preferences, 'dev', 'virtual', 'after')
    expect(moved.order).toEqual(['virtual', 'dev', 'agent', 'app:future'])
    expect(moved.hidden).toBe(preferences.hidden)
  })

  test('rail move announcements describe the landing position or the no-op', () => {
    expect(railMoveAnnouncement('Agent view', 2, 3, true)).toBe(
      'Agent view moved to position 2 of 3'
    )
    expect(railMoveAnnouncement('Agent view', 1, 3, false)).toBe(
      'Agent view is already at position 1 of 3'
    )
  })

  test('hide toggles are idempotent and reversible', () => {
    const hidden = setRailItemHidden(defaultRailPreferences, 'dev', true)
    expect(setRailItemHidden(hidden, 'dev', true).hidden).toEqual(['dev'])
    expect(setRailItemHidden(hidden, 'dev', false)).toEqual(defaultRailPreferences)
  })

  test('malformed records fall back to the defaults and retain the raw value', () => {
    for (const raw of [undefined, null, 'json', { version: 2 }, { version: 1, order: 'x' }]) {
      const normalized = normalizeRailPreferences(raw)
      expect(normalized.value).toEqual(defaultRailPreferences)
      if (raw !== undefined && raw !== null) expect(normalized.retainedRaw).toEqual(raw)
    }
  })

  test('a record missing a core id is completed, never truncated', () => {
    const normalized = normalizeRailPreferences({ version: 1, order: ['dev'], hidden: [] })
    expect(normalized.value.order).toEqual(['dev', 'agent'])
  })

  test('storage round-trips and a blocked or corrupt store degrades to defaults', () => {
    const storage = memoryStorage()
    writeRailPreferences(storage, setRailItemHidden(defaultRailPreferences, 'dev', true))
    expect(readRailPreferences(storage).hidden).toEqual(['dev'])
    const corruptStorage = memoryStorage({ 'adea:rail-preferences:v1': '{oops' })
    expect(readRailPreferences(corruptStorage)).toEqual(defaultRailPreferences)
    expect(corruptStorage.getItem('adea:rail-preferences:quarantine:v1')).toBe('{oops')
    // The quarantined unread original survives a later valid write.
    writeRailPreferences(corruptStorage, defaultRailPreferences)
    expect(corruptStorage.getItem('adea:rail-preferences:quarantine:v1')).toBe('{oops')
    expect(readRailPreferences(corruptStorage)).toEqual(defaultRailPreferences)
    expect(corruptStorage.getItem('adea:rail-preferences:quarantine:v1')).toBe('{oops')
    const futureStorage = memoryStorage({
      'adea:rail-preferences:v1': JSON.stringify({ version: 99, order: ['dev'], hidden: [] }),
    })
    expect(readRailPreferences(futureStorage)).toEqual(defaultRailPreferences)
    expect(futureStorage.getItem('adea:rail-preferences:quarantine:v1')).toContain('99')
    const blocked = {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('blocked')
      },
    }
    expect(readRailPreferences(blocked)).toEqual(defaultRailPreferences)
    expect(() => writeRailPreferences(blocked, defaultRailPreferences)).not.toThrow()
  })
})

const memory = () => {
  const values = new Map<string, string>()
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  }
}

describe('new rail apps', () => {
  test('an added app is marked new until it is opened, and the marks persist', () => {
    const storage = memory()
    let ids = markNewRailApp(readNewRailApps(storage), 'kanban', true)
    ids = markNewRailApp(ids, 'usage', true)
    expect(markNewRailApp(ids, 'usage', true)).toBe(ids)
    writeNewRailApps(storage, ids)
    expect(readNewRailApps(storage)).toEqual(['kanban', 'usage'])
    ids = markNewRailApp(ids, 'kanban', false)
    writeNewRailApps(storage, ids)
    expect(readNewRailApps(storage)).toEqual(['usage'])
    writeNewRailApps(storage, markNewRailApp(ids, 'usage', false))
    expect(readNewRailApps(storage)).toEqual([])
  })

  test('unreadable marks read as none', () => {
    const storage = memory()
    storage.setItem(RAIL_NEW_APPS_STORAGE_KEY, '{nope')
    expect(readNewRailApps(storage)).toEqual([])
    storage.setItem(RAIL_NEW_APPS_STORAGE_KEY, JSON.stringify(['dev', 3, 'dev']))
    expect(readNewRailApps(storage)).toEqual(['dev'])
    expect(readNewRailApps(undefined)).toEqual([])
  })
})

test('two windows changing the rail keep both changes', () => {
  const kept = new Map<string, string>()
  const windows: EventTarget[] = []
  const storageKeys = { getItem: (key: string) => kept.get(key) ?? null }
  // A browser tells every other window of a write, never the one that wrote.
  const open = () => {
    const self = new EventTarget()
    windows.push(self)
    const storage = {
      ...storageKeys,
      setItem: (key: string, value: string) => {
        kept.set(key, value)
        for (const other of windows)
          if (other !== self) other.dispatchEvent(Object.assign(new Event('storage'), { key }))
      },
    }
    let rail = readRailPreferences(storage)
    const stop = onRailChangedElsewhere(self as unknown as Window, () => {
      rail = readRailPreferences(storage)
    })
    return {
      hide: (id: string) => {
        rail = setRailItemHidden(rail, id, true)
        writeRailPreferences(storage, rail)
      },
      hidden: () => rail.hidden,
      stop,
    }
  }
  const first = open()
  const second = open()
  first.hide('dev')
  expect(second.hidden()).toEqual(['dev'])
  second.hide('app:roadmap')
  expect(first.hidden()).toEqual(['dev', 'app:roadmap'])
  expect(JSON.parse(kept.get(RAIL_PREFERENCES_STORAGE_KEY)!).hidden).toEqual(['dev', 'app:roadmap'])
  first.stop()
  second.hide('agent')
  expect(first.hidden()).toEqual(['dev', 'app:roadmap'])
})
