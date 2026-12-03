import { describe, expect, test } from 'bun:test'
import type { BetterAuthOptions } from 'better-auth'
import { hashPassword, verifyPassword } from 'better-auth/crypto'

import { readBetterAuthConfig } from '../../src/config'
import { createBetterAuthOptions, type PasswordHasher } from '../../src/better-auth-options'
import { createRecordingAuthDelivery } from '../../src/delivery'

const origin = 'https://auth.example.test'
const config = readBetterAuthConfig({
  AUTH_BASE_URL: origin,
  AUTH_DATABASE_URL: 'postgresql://app:app-only@127.0.0.1:5432/adea',
  AUTH_SECRET: 'unit-options-secret-at-least-thirty-two-characters',
  AUTH_TRUSTED_ORIGINS: origin,
})
const database = {} as NonNullable<BetterAuthOptions['database']>

describe('password hasher option', () => {
  test('without one, Better Auth keeps its in-process scrypt', () => {
    const options = createBetterAuthOptions({
      config,
      database,
      delivery: createRecordingAuthDelivery().delivery,
    })
    expect(options.emailAndPassword?.password).toBeUndefined()
  })

  test('a supplied hasher becomes the password pair Better Auth calls', async () => {
    const calls: string[] = []
    const passwordHasher: PasswordHasher = {
      hash: async (password) => {
        calls.push('hash')
        return hashPassword(password)
      },
      verify: async (input) => {
        calls.push('verify')
        return verifyPassword(input)
      },
    }
    const options = createBetterAuthOptions({
      config,
      database,
      delivery: createRecordingAuthDelivery().delivery,
      passwordHasher,
    })
    const pair = options.emailAndPassword?.password
    expect(pair).toBeDefined()
    const hash = await pair!.hash!('correct horse battery')
    // Better Auth's own `salt:key` format, so hashes made either way verify either way.
    expect(hash).toMatch(/^[0-9a-f]{32}:[0-9a-f]{128}$/u)
    expect(await verifyPassword({ hash, password: 'correct horse battery' })).toBe(true)
    expect(await pair!.verify!({ hash, password: 'correct horse battery' })).toBe(true)
    expect(await pair!.verify!({ hash, password: 'wrong' })).toBe(false)
    expect(calls).toEqual(['hash', 'verify', 'verify'])
  })
})
