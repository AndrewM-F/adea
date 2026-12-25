import { afterEach, expect, test } from 'bun:test'

import { createDevicePreference } from '../src/persisted-storage'

const KEY = 'adea:test-preference:v1'
const original = Object.getOwnPropertyDescriptor(globalThis, 'window')

afterEach(() => {
  if (original) Object.defineProperty(globalThis, 'window', original)
  else delete (globalThis as { window?: unknown }).window
})

function installStorage(storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>) {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { localStorage: storage },
  })
}

function memoryStorage(entries: Map<string, string>) {
  return {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => void entries.set(key, value),
    removeItem: (key: string) => void entries.delete(key),
  }
}

function refuse(): never {
  throw new Error('blocked')
}

const onOff = (shared = Symbol('preference')) =>
  createDevicePreference<'on' | 'off'>({
    key: KEY,
    shared,
    parse: (saved) => (saved === 'on' ? 'on' : 'off'),
    serialize: (value) => (value === 'off' ? undefined : value),
  })

test('reads the saved value, saves a choice, and removes the key for the default', () => {
  const entries = new Map([[KEY, 'on']])
  installStorage(memoryStorage(entries))
  const preference = onOff()
  expect(preference.get()).toBe('on')
  preference.set('off')
  expect(entries.has(KEY)).toBe(false)
  preference.set('on')
  expect(entries.get(KEY)).toBe('on')
})

test('two copies of one preference share a value and its listeners', () => {
  installStorage(memoryStorage(new Map()))
  const shared = Symbol('shared')
  const first = onOff(shared)
  const second = onOff(shared)
  const seen: string[] = []
  const stop = second.subscribe(() => seen.push(second.get()))
  first.set('on')
  stop()
  first.set('off')
  expect(seen).toEqual(['on'])
})

test('storage that refuses keeps the choice for this session', () => {
  installStorage({ getItem: refuse, setItem: refuse, removeItem: refuse })
  const preference = onOff()
  expect(preference.get()).toBe('off')
  preference.set('on')
  expect(preference.get()).toBe('on')
})
