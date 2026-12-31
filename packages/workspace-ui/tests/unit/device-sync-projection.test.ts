// Pure projection and cache rules behind Settings › Sync: equal status snapshots stay equal,
// formatting is reused within bounded caches, and every label matches the public copy helpers.
import { describe, expect, test } from 'bun:test'

import { formatSyncBytes, lastSyncedPhrase } from '../../src/device-sync-format'
import {
  createDeviceSyncFormat,
  deviceSyncBadge,
  deviceSyncUsageView,
  sameDeviceSyncApproval,
  sameDeviceSyncBadge,
  sameDeviceSyncKinds,
  sameDeviceSyncStatus,
  sameDeviceSyncUsage,
} from '../../src/device-sync-projection'
import type { DeviceSyncStatus } from '../../src/platform'

const GB = 1_000_000_000
const AT = '2026-12-31T09:55:00.000Z'
const BASE_MS = Date.parse(AT)

const fullStatus = (): DeviceSyncStatus => ({
  kinds: { chats: true, agents: false, artifacts: true },
  enabled: true,
  state: 'waiting_for_approval',
  lastSyncedAt: AT,
  refused: 2,
  approval: { fingerprint: 'ab12-cd34', expiresAt: '2027-01-01T00:00:00.000Z' },
  usage: { usedBytes: 2.4 * GB, quotaBytes: 10 * GB },
  copyDeleted: false,
})

describe('sameDeviceSyncStatus', () => {
  test('treats a fresh snapshot with equal fields as unchanged', () => {
    const previous = fullStatus()
    const next = fullStatus()
    expect(previous).not.toBe(next)
    expect(sameDeviceSyncStatus(previous, next)).toBe(true)
    expect(sameDeviceSyncStatus(previous, previous)).toBe(true)
  })

  test.each([
    ['enabled', { enabled: false }],
    ['state', { state: 'synced' as const }],
    ['lastSyncedAt', { lastSyncedAt: '2026-12-31T09:54:00.000Z' }],
    ['refused', { refused: 3 }],
    ['copyDeleted', { copyDeleted: true }],
    ['kinds.chats', { kinds: { chats: false, agents: false, artifacts: true } }],
    ['kinds.agents', { kinds: { chats: true, agents: true, artifacts: true } }],
    ['kinds.artifacts', { kinds: { chats: true, agents: false, artifacts: false } }],
    [
      'approval.fingerprint',
      { approval: { fingerprint: 'other', expiresAt: '2027-01-01T00:00:00.000Z' } },
    ],
    [
      'approval.expiresAt',
      { approval: { fingerprint: 'ab12-cd34', expiresAt: '2027-01-02T00:00:00.000Z' } },
    ],
    ['approval missing', { approval: undefined }],
    ['usage.usedBytes', { usage: { usedBytes: 3 * GB, quotaBytes: 10 * GB } }],
    ['usage.quotaBytes', { usage: { usedBytes: 2.4 * GB, quotaBytes: 11 * GB } }],
    ['usage missing', { usage: undefined }],
  ])('detects a changed %s', (_label, change) => {
    expect(sameDeviceSyncStatus(fullStatus(), { ...fullStatus(), ...change })).toBe(false)
  })

  test('treats absent optional records as equal', () => {
    const first = fullStatus()
    const previous: DeviceSyncStatus = {
      ...first,
      approval: undefined,
      usage: undefined,
      lastSyncedAt: undefined,
      refused: undefined,
      copyDeleted: undefined,
    }
    const next: DeviceSyncStatus = { ...previous, kinds: { ...previous.kinds } }
    expect(sameDeviceSyncStatus(previous, next)).toBe(true)
    expect(sameDeviceSyncApproval(undefined, undefined)).toBe(true)
    expect(sameDeviceSyncUsage(undefined, undefined)).toBe(true)
    expect(sameDeviceSyncUsage(previous.usage, next.usage)).toBe(true)
  })

  test('compares kinds and badges by value', () => {
    expect(
      sameDeviceSyncKinds(
        { chats: true, agents: false, artifacts: true },
        { chats: true, agents: false, artifacts: true }
      )
    ).toBe(true)
    expect(sameDeviceSyncKinds(undefined, undefined)).toBe(true)
    expect(
      sameDeviceSyncKinds(
        { chats: true, agents: false, artifacts: true },
        { chats: false, agents: false, artifacts: true }
      )
    ).toBe(false)
    expect(
      sameDeviceSyncBadge(
        { label: 'Up to date', variant: 'success' },
        { label: 'Up to date', variant: 'success' }
      )
    ).toBe(true)
    expect(
      sameDeviceSyncBadge(
        { label: 'Syncing', variant: 'info', busy: true },
        { label: 'Syncing', variant: 'info' }
      )
    ).toBe(false)
    expect(
      sameDeviceSyncBadge(
        { label: 'Syncing', variant: 'info', busy: true },
        { label: 'Syncing', variant: 'info', busy: true }
      )
    ).toBe(true)
  })
})

describe('deviceSync format caches', () => {
  test('formats each distinct byte count once and never drifts from formatSyncBytes', () => {
    let rawCalls = 0
    const format = createDeviceSyncFormat((bytes) => {
      rawCalls += 1
      return formatSyncBytes(bytes)
    })
    const values = [0, 512, 1_500_000, 2.4 * GB, 812.4 * GB, 999_600, 999_999_999]
    for (let round = 0; round < 40; round += 1) {
      for (const value of values) {
        expect(format.bytes(value)).toBe(formatSyncBytes(value))
      }
    }
    expect(rawCalls).toBe(values.length)
    // Mutating a fresh snapshot's nested usage still reuses the formatted value.
    const status = (): DeviceSyncStatus => ({
      ...fullStatus(),
      state: 'storage_full',
      usage: { usedBytes: 2.4 * GB, quotaBytes: 10 * GB },
    })
    const shared = createDeviceSyncFormat((bytes) => {
      rawCalls += 1
      return formatSyncBytes(bytes)
    })
    const before = rawCalls
    for (let round = 0; round < 20; round += 1) {
      expect(deviceSyncBadge(status(), shared).label).toBe('2.4 GB of 10 GB')
    }
    expect(rawCalls - before).toBe(2)
  })

  test('bounds the byte cache and keeps answers correct after clearing', () => {
    let rawCalls = 0
    const format = createDeviceSyncFormat((bytes) => {
      rawCalls += 1
      return formatSyncBytes(bytes)
    })
    for (let index = 0; index < 200; index += 1) {
      expect(format.bytes(index * 1000)).toBe(formatSyncBytes(index * 1000))
    }
    expect(rawCalls).toBe(200)
    // A value evicted by the bounded cache is formatted again rather than kept without bound.
    expect(format.bytes(0)).toBe(formatSyncBytes(0))
    expect(rawCalls).toBe(201)
  })

  test('parses a timestamp once and reuses labels until the phrase bucket changes', () => {
    let rawPhraseCalls = 0
    const format = createDeviceSyncFormat(formatSyncBytes, (iso, now) => {
      rawPhraseCalls += 1
      return lastSyncedPhrase(iso, now)
    })
    // Two hours after the sync: ten-second polls stay "2 hours ago" for 150 polls.
    for (let poll = 0; poll < 150; poll += 1) {
      expect(format.phrase(AT, BASE_MS + 2 * 3_600_000 + poll * 10_000)).toBe(
        lastSyncedPhrase(AT, BASE_MS + 2 * 3_600_000 + poll * 10_000)
      )
    }
    expect(rawPhraseCalls).toBe(1)
    // At 2h30m the rounding moves to 3 hours and a new label is computed once.
    for (let poll = 150; poll < 180; poll += 1) {
      expect(format.phrase(AT, BASE_MS + 2 * 3_600_000 + poll * 10_000)).toBe(
        lastSyncedPhrase(AT, BASE_MS + 2 * 3_600_000 + poll * 10_000)
      )
    }
    expect(rawPhraseCalls).toBe(2)
  })

  test('matches lastSyncedPhrase across every boundary and invalid input', () => {
    const format = createDeviceSyncFormat()
    expect(format.phrase(undefined, BASE_MS)).toBe('')
    expect(format.phrase('', BASE_MS)).toBe('')
    expect(format.phrase('not a date', BASE_MS)).toBe('')
    const offsets = [
      -3_600_000,
      -60_000,
      -1,
      0,
      500,
      29_499,
      29_500,
      59_499,
      59_500,
      60_000,
      89_499,
      89_500,
      3_569_999,
      3_570_000,
      3_600_000,
      89_999_999,
      90_000_000,
      Date.UTC(2026, 0, 1) - BASE_MS,
    ]
    for (const offset of offsets) {
      expect(format.phrase(AT, BASE_MS + offset)).toBe(lastSyncedPhrase(AT, BASE_MS + offset))
    }
    // Dense sweep over three days: every boundary agrees with the public helper.
    for (let offset = 0; offset <= 3 * 86_400_000; offset += 37_000) {
      const now = BASE_MS + offset
      expect(format.phrase(AT, now)).toBe(lastSyncedPhrase(AT, now))
    }
  })
})

describe('deviceSync projections', () => {
  test('keeps every badge label, variant and busy flag', () => {
    const cases: Array<
      [DeviceSyncStatus['state'], Partial<DeviceSyncStatus>, string, string, boolean | undefined]
    > = [
      ['off', {}, 'Off', 'secondary', undefined],
      ['unavailable', {}, 'Not running', 'secondary', undefined],
      ['starting', {}, 'Syncing', 'info', true],
      ['syncing', {}, 'Syncing', 'info', true],
      ['waiting_for_key', {}, 'Paused', 'warning', undefined],
      ['waiting_for_approval', {}, 'Needs approval', 'warning', undefined],
      ['storage_full', { usage: undefined }, 'Storage full', 'destructive', undefined],
      ['storage_full', {}, '2.4 GB of 10 GB', 'destructive', undefined],
      ['offline', {}, 'Offline', 'secondary', undefined],
      ['failed', {}, 'Not synced', 'destructive', undefined],
      ['synced', { refused: 0 }, 'Up to date', 'success', undefined],
      ['synced', { refused: 1 }, 'Not all synced', 'warning', undefined],
    ]
    for (const [state, extra, label, variant, busy] of cases) {
      const badge = deviceSyncBadge({ ...fullStatus(), state, ...extra })
      expect(badge).toEqual({ label, variant, ...(busy === undefined ? {} : { busy }) })
    }
    // Static badges are shared rather than rebuilt per poll.
    expect(deviceSyncBadge({ ...fullStatus(), state: 'synced' })).toBe(
      deviceSyncBadge({ ...fullStatus(), state: 'synced' })
    )
    expect(deviceSyncBadge({ ...fullStatus(), state: 'off' })).toBe(
      deviceSyncBadge({ ...fullStatus(), state: 'off' })
    )
  })

  test('clamps storage progress and formats labels once per usage', () => {
    expect(deviceSyncUsageView({ usedBytes: 812.4 * GB, quotaBytes: 1_000 * GB })).toEqual({
      progressValue: 812.4 * GB,
      progressMax: 1_000 * GB,
      valueLabel: '812 GB of 1 TB used',
    })
    expect(deviceSyncUsageView({ usedBytes: 5 * GB, quotaBytes: 2 * GB })).toEqual({
      progressValue: 2 * GB,
      progressMax: 2 * GB,
      valueLabel: '5 GB of 2 GB used',
    })
    expect(deviceSyncUsageView({ usedBytes: 0, quotaBytes: 0 })).toEqual({
      progressValue: 0,
      progressMax: 1,
      valueLabel: '0 bytes of 0 bytes used',
    })
    let rawCalls = 0
    const format = createDeviceSyncFormat((bytes) => {
      rawCalls += 1
      return formatSyncBytes(bytes)
    })
    for (let round = 0; round < 25; round += 1) {
      expect(
        deviceSyncUsageView({ usedBytes: 2.4 * GB, quotaBytes: 10 * GB }, format).valueLabel
      ).toBe('2.4 GB of 10 GB used')
    }
    expect(rawCalls).toBe(2)
  })
})
