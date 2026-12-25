import { expect, test } from 'bun:test'

import { repeatableToken } from '../src/server/repeatable-token'

const environment = { AUTH_SECRET: 'unit-repeatable-token-secret-of-enough-length' }
const key = 'k'.repeat(43)
const request = (idempotencyKey?: string) =>
  new Request(
    'https://app.example.test/api/invitations',
    idempotencyKey === undefined ? {} : { headers: { 'idempotency-key': idempotencyKey } }
  )

test('the same request key and content give the same secret, and anything else another one', () => {
  const secret = repeatableToken(request(key), 'fresh', ['workspace', 'member'], environment)
  expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(repeatableToken(request(key), 'later', ['workspace', 'member'], environment)).toBe(secret)
  expect(repeatableToken(request(key), 'fresh', ['workspace', 'admin'], environment)).not.toBe(
    secret
  )
  expect(
    repeatableToken(request('j'.repeat(43)), 'fresh', ['workspace', 'member'], environment)
  ).not.toBe(secret)
  expect(
    repeatableToken(request(key), 'fresh', ['workspace', 'member'], {
      AUTH_SECRET: `${environment.AUTH_SECRET}-rotated`,
    })
  ).not.toBe(secret)
})

test('without a key, or a server secret to key it with, the secret is a fresh one', () => {
  expect(repeatableToken(request(), 'fresh', [], environment)).toBe('fresh')
  expect(repeatableToken(request(key), 'fresh', [], {})).toBe('fresh')
  expect(repeatableToken(request(key), 'fresh', [], { AUTH_SECRET: 'short' })).toBe('fresh')
})

test('a malformed key is refused', () => {
  expect(repeatableToken(request('short'), 'fresh', [], environment)).toBeUndefined()
})
