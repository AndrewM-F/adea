import { expect, test } from 'bun:test'

import { parsePeerDevRequest } from '../src/peer-dev'
import {
  PEER_USAGE_MAX_ACCOUNTS,
  PEER_USAGE_MAX_WINDOWS,
  parsePeerUsageSnapshot,
} from '../src/peer-usage-limits'

const KEY = '0123456789abcdef0123456789abcdef'
const account = (overrides: Record<string, unknown> = {}) => ({
  provider: 'claude',
  kind: 'subscription',
  family: 'anthropic',
  label: 'Claude',
  state: 'ok',
  windows: [{ id: '5h', label: '5-hour', usedPercent: 30 }],
  identity: 'verified',
  accountKey: KEY,
  ...overrides,
})
const snapshot = (accounts: unknown[]) => ({
  v: 1,
  observedAt: '2026-12-18T10:00:00.000Z',
  accounts,
})

test('a paired machine may be asked for its usage limits', () => {
  expect(parsePeerDevRequest({ v: 1, operation: 'peer.usage.limits', body: {} })).toEqual({
    v: 1,
    operation: 'peer.usage.limits',
    body: {},
  })
})

test('an answer is read strictly: a bad answer is nothing, a bad account is left out', () => {
  expect(parsePeerUsageSnapshot(null)).toBeUndefined()
  expect(parsePeerUsageSnapshot({ ...snapshot([]), v: 2 })).toBeUndefined()
  expect(parsePeerUsageSnapshot({ ...snapshot([]), observedAt: 'yesterday' })).toBeUndefined()
  const parsed = parsePeerUsageSnapshot(
    snapshot([
      account(),
      account({ provider: 'someone-else' }),
      account({ state: 'off' }),
      account({ label: 'Claude\u0000' }),
    ])
  )
  expect(parsed?.accounts).toHaveLength(1)
  expect(parsed?.accounts[0]).toEqual({
    provider: 'claude',
    kind: 'subscription',
    family: 'anthropic',
    label: 'Claude',
    state: 'ok',
    windows: [{ id: '5h', label: '5-hour', usedPercent: 30 }],
    identity: 'verified',
    accountKey: KEY,
  })
})

test('only a verified identity with a well-formed key can carry a key', () => {
  const [unverified, malformed] =
    parsePeerUsageSnapshot(
      snapshot([
        account({ identity: 'unverified' }),
        account({ accountKey: 'someone@example.com' }),
      ])
    )?.accounts ?? []
  expect(unverified).toMatchObject({ identity: 'unverified' })
  expect(unverified?.accountKey).toBeUndefined()
  expect(malformed).toMatchObject({ identity: 'unverified' })
  expect(malformed?.accountKey).toBeUndefined()
})

test('an answer is bounded in accounts, windows and values', () => {
  const windows = Array.from({ length: 40 }, (_, index) => ({
    id: `w${index}`,
    label: `Window ${index}`,
    usedPercent: 250,
  }))
  const parsed = parsePeerUsageSnapshot(
    snapshot(Array.from({ length: 100 }, () => account({ windows })))
  )
  expect(parsed?.accounts).toHaveLength(PEER_USAGE_MAX_ACCOUNTS)
  expect(parsed?.accounts[0]?.windows).toHaveLength(PEER_USAGE_MAX_WINDOWS)
  expect(parsed?.accounts[0]?.windows[0]?.usedPercent).toBe(100)
  expect(
    parsePeerUsageSnapshot(snapshot([account({ plan: 'x'.repeat(200) })]))?.accounts[0]?.plan
  ).toBeUndefined()
})
