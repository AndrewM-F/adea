import { expect, test } from 'bun:test'
import { lastSyncedPhrase } from '../../src/device-sync-format'

test('sync labels alternate units without carrying a previous count or date forward', () => {
  const now = Date.UTC(2026, 0, 1)
  const label = (seconds: number) =>
    lastSyncedPhrase(new Date(now - seconds * 1000).toISOString(), now)
  expect(label(86_400)).toBe('Last synced yesterday.')
  expect(label(60)).toBe('Last synced 1 minute ago.')
  expect(label(3570)).toBe('Last synced 1 hour ago.')
  expect(label(59)).toBe('Last synced just now.')
  expect(label(-60)).toBe('Last synced just now.')
  expect(label(172_800)).toBe('Last synced 2 days ago.')
  expect(lastSyncedPhrase('invalid', now)).toBe('')
})
