import { describe, expect, test } from 'bun:test'

import {
  durablePasswordHasher,
  PASSWORD_HASHER_SHARDS,
  type PasswordHasherNamespace,
} from '../src/server/password-hasher'

function namespace() {
  const names: string[] = []
  const calls: unknown[][] = []
  const value: PasswordHasherNamespace = {
    idFromName: (name) => {
      names.push(name)
      return { name }
    },
    get: () => ({
      hash: async (password) => {
        calls.push(['hash', password])
        return 'salt:key'
      },
      verify: async (hash, password) => {
        calls.push(['verify', hash, password])
        return password === 'right'
      },
    }),
  }
  return { value, names, calls }
}

describe('Durable Object password hasher', () => {
  test('without the binding, auth keeps its in-process default', () => {
    expect(durablePasswordHasher(undefined)).toBeUndefined()
  })

  test('hash and verify run on the object, with arguments passed through', async () => {
    const ns = namespace()
    const hasher = durablePasswordHasher(ns.value, () => 0)!
    expect(await hasher.hash('pw')).toBe('salt:key')
    expect(await hasher.verify({ hash: 'salt:key', password: 'right' })).toBe(true)
    expect(await hasher.verify({ hash: 'salt:key', password: 'wrong' })).toBe(false)
    expect(ns.calls).toEqual([
      ['hash', 'pw'],
      ['verify', 'salt:key', 'right'],
      ['verify', 'salt:key', 'wrong'],
    ])
  })

  test('calls spread over a fixed set of named objects', async () => {
    const ns = namespace()
    for (const pick of [0, 0.5, 0.999999, 1]) {
      await durablePasswordHasher(ns.value, () => pick)!.hash('pw')
    }
    expect(ns.names).toEqual([
      'password-hasher-0',
      `password-hasher-${PASSWORD_HASHER_SHARDS / 2}`,
      `password-hasher-${PASSWORD_HASHER_SHARDS - 1}`,
      `password-hasher-${PASSWORD_HASHER_SHARDS - 1}`,
    ])
  })
})
