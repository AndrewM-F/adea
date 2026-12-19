import { describe, expect, test } from 'bun:test'

import { HARNESS_FAMILY_ORDER } from '@adea-ai/types/harness-catalog'
import { flush } from 'solid-js'
import {
  createHarnessOrder,
  harnessFamilyOrder,
  harnessOrderStorageKey,
  normalizeHarnessOrder,
  sortByHarnessOrder,
} from '../../src/harness-order'

function memoryStorage(initial?: string): Storage {
  const data = new Map<string, string>()
  if (initial !== undefined) data.set(harnessOrderStorageKey, initial)
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
    clear: () => data.clear(),
    key: () => null,
    get length() {
      return data.size
    },
  }
}

/** The harnesses after the first five, which these cases never move. */
const rest = harnessFamilyOrder.slice(5)

describe('harness order', () => {
  test('starts from the order the desktop shell launches automation steps in', () => {
    // The step worker (apps/desktop automation-step-worker.ts) cannot read this store, so it picks a
    // harness by the shared default: the two lists must stay the same.
    expect([...harnessFamilyOrder]).toEqual([...HARNESS_FAMILY_ORDER])
  })

  test('starts as Adea prefers: managed Pi first', () => {
    expect(createHarnessOrder(memoryStorage()).order()).toEqual([...harnessFamilyOrder])
  })

  test('a damaged record never hides a harness or names one twice', () => {
    expect(normalizeHarnessOrder(['codex', 'codex', 'nope', 7, 'pi'])).toEqual([
      'codex',
      'pi',
      'claude-code',
      'antigravity',
      'opencode',
      ...rest,
    ])
    expect(normalizeHarnessOrder('garbage')).toEqual([...harnessFamilyOrder])
    expect(createHarnessOrder(memoryStorage('{not json')).order()).toEqual([...harnessFamilyOrder])
  })

  test('make default, move and nudge keep a complete order and persist it', () => {
    const storage = memoryStorage()
    const store = createHarnessOrder(storage)
    store.makeDefault('codex')
    flush()
    expect(store.order()).toEqual([
      'codex',
      'pi',
      'claude-code',
      'antigravity',
      'opencode',
      ...rest,
    ])
    store.move('opencode', 'pi')
    flush()
    expect(store.order()).toEqual([
      'codex',
      'opencode',
      'pi',
      'claude-code',
      'antigravity',
      ...rest,
    ])
    store.move('codex')
    flush()
    expect(store.order()).toEqual([
      'opencode',
      'pi',
      'claude-code',
      'antigravity',
      ...rest,
      'codex',
    ])
    store.nudge('claude-code', -1)
    flush()
    expect(store.order()).toEqual([
      'opencode',
      'claude-code',
      'pi',
      'antigravity',
      ...rest,
      'codex',
    ])
    store.nudge('opencode', -1)
    flush()
    expect(store.order()[0]).toBe('opencode')
    expect(JSON.parse(storage.getItem(harnessOrderStorageKey)!)).toEqual(store.order())
    // A second device session reads what this one saved.
    expect(createHarnessOrder(storage).order()).toEqual(store.order())
  })

  test('a refused write leaves the order as it was', () => {
    const storage = memoryStorage()
    storage.setItem = () => {
      throw new Error('quota')
    }
    const store = createHarnessOrder(storage)
    expect(() => store.makeDefault('codex')).toThrow()
    expect(store.order()[0]).toBe('pi')
  })

  test('a launch reads the default another copy of the store saved after this one loaded', () => {
    const storage = memoryStorage()
    const launcher = createHarnessOrder(storage)
    const settings = createHarnessOrder(storage)
    settings.makeDefault('claude-code')
    flush()
    // The launcher's own signal was read before the save; what it launches is what was saved.
    expect(launcher.current()[0]).toBe('claude-code')
    expect(settings.current()).toEqual(settings.order())
  })

  test('without storage the current order is the one this store holds', () => {
    const store = createHarnessOrder(undefined)
    store.makeDefault('codex')
    flush()
    expect(store.current()[0]).toBe('codex')
  })

  test('sorting puts unknown ids after the known ones, keeping their own order', () => {
    const items = [{ id: 'x' }, { id: 'codex' }, { id: 'pi' }, { id: 'y' }]
    expect(sortByHarnessOrder(items, (item) => item.id, ['codex', 'pi']).map((i) => i.id)).toEqual([
      'codex',
      'pi',
      'x',
      'y',
    ])
  })
})
