import { expect, test } from 'bun:test'

import { createKeptRequestKeys } from '../../src/kept-request-keys'

function memoryStorage(refuse = false) {
  const values = new Map<string, string>()
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (refuse) throw new Error('QuotaExceededError')
      values.set(key, value)
    },
  } as unknown as Storage & { values: Map<string, string> }
}

test('the same create tried again after a restart sends the same key, until it is made', () => {
  const storage = memoryStorage()
  const key = createKeptRequestKeys(storage).key('agent', { name: 'Private name' })
  const restarted = createKeptRequestKeys(storage)
  expect(restarted.key('agent', { name: 'Private name' })).toBe(key)
  expect(restarted.key('agent', { name: 'Other' })).not.toBe(key)
  expect(restarted.key('workspace', { name: 'Private name' })).not.toBe(key)
  expect([...storage.values.values()].join()).not.toContain('Private name')

  restarted.done('agent', { name: 'Private name' })
  expect(createKeptRequestKeys(storage).key('agent', { name: 'Private name' })).not.toBe(key)
})

test('a day later the same words are a new create', () => {
  const storage = memoryStorage()
  const key = createKeptRequestKeys(storage, () => 0).key('agent', 'A')
  expect(createKeptRequestKeys(storage, () => 25 * 60 * 60_000).key('agent', 'A')).not.toBe(key)
})

test('a window whose storage refuses the write still repeats its key', () => {
  const keys = createKeptRequestKeys(memoryStorage(true))
  expect(keys.key('agent', 'A')).toBe(keys.key('agent', 'A'))
})
