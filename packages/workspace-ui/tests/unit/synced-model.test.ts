// What the Synced section says: who wrote an item, which machines it lists, the line above the
// list, and the meter, kept free of key, cipher and keyring words.
import { expect, test } from 'bun:test'
import type { RelayMachine } from '@adea-ai/api-client/relay-machines'
import type { SyncedItem, SyncedSnapshot } from '@adea-ai/api-client/synced-library'

import {
  syncedAgo,
  syncedAuthorLabel,
  syncedAuthorLabeler,
  syncedDeviceRows,
  syncedDownloadName,
  syncedEmptyCopy,
  syncedFailure,
  syncedFailureCopy,
  syncedIsStale,
  syncedSessionOwner,
  syncedItemsByKind,
  syncedNotice,
  syncedStorage,
  syncedWhen,
} from '../../src/synced-model'

const machine = (
  deviceId: string,
  name: string,
  state: RelayMachine['state'],
  manager = false
): RelayMachine => ({
  runtimeNodeId: `node-${deviceId}`,
  deviceId,
  name,
  manager,
  state,
  lastSeenAt: null,
})

const item = (id: string, kind: SyncedItem['kind'], authorKeyId: string): SyncedItem => ({
  id,
  kind,
  name: `${id}.md`,
  size: 10,
  modifiedAt: '2026-11-01T09:12:00.000Z',
  authorKeyId,
  conflict: false,
})

const snapshot: SyncedSnapshot = {
  items: [item('a', 'files', 'k-mac'), item('b', 'files', 'k-me'), item('c', 'sessions', 'k-mini')],
  waitingForKey: false,
  rejected: 0,
  lastWrite: {
    'k-mac': '2026-11-01T09:10:00.000Z',
    'k-mini': '2026-10-31T09:00:00.000Z',
    'k-me': '2026-11-01T09:11:00.000Z',
  },
  authors: {
    'k-mac': { kind: 'device', deviceId: 'rnr_mac' },
    'k-mini': { kind: 'device', deviceId: 'rnr_mini' },
    'k-me': { kind: 'session' },
    'k-other': { kind: 'session' },
  },
  selfKeyId: 'k-me',
}
const machines = [
  machine('rnr_mini', 'Mac mini', 'offline'),
  machine('rnr_mac', 'MacBook Pro', 'online', true),
  machine('rnr_gone', 'Old laptop', 'revoked'),
]

test('an item is from this browser, a named machine, or an honest other device', () => {
  expect(syncedAuthorLabel(item('x', 'files', 'k-me'), snapshot, machines)).toBe('This browser')
  expect(syncedAuthorLabel(item('x', 'files', 'k-mac'), snapshot, machines)).toBe('MacBook Pro')
  expect(syncedAuthorLabel(item('x', 'files', 'k-other'), snapshot, machines)).toBe(
    'Another browser'
  )
  // A key the keyring does not name, or a machine this list no longer has, is never given a name.
  expect(syncedAuthorLabel(item('x', 'files', 'k-unknown'), snapshot, machines)).toBe(
    'Another machine'
  )
  expect(syncedAuthorLabel(item('x', 'files', 'k-mac'), snapshot, [])).toBe('Another machine')
})

test('indexed author labels keep first-match and unknown-device behavior', () => {
  const resolve = syncedAuthorLabeler(snapshot, [
    machine('rnr_mac', 'First', 'online'),
    machine('rnr_mac', 'Second', 'online'),
  ])
  expect(resolve(item('a', 'files', 'k-mac'))).toBe('First')
  expect(resolve(item('b', 'files', 'k-me'))).toBe('This browser')
  expect(resolve(item('c', 'files', 'k-other'))).toBe('Another browser')
  expect(resolve(item('d', 'files', 'k-mini'))).toBe('Another machine')
})

test('the Devices card lists machines in order with their role, drops revoked ones and ends with this browser', () => {
  const rows = syncedDeviceRows(snapshot, machines)
  expect(rows.map((row) => [row.name, row.presence, row.manager])).toEqual([
    ['Mac mini', 'offline', false],
    ['MacBook Pro', 'online', true],
    ['This browser', 'reading', false],
  ])
  expect(rows[1]?.lastWriteAt).toBe('2026-11-01T09:10:00.000Z')
  expect(rows[0]?.lastWriteAt).toBe('2026-10-31T09:00:00.000Z')
})

test('device rows resolve the latest author write with one author pass', () => {
  let reads = 0
  const authors: SyncedSnapshot['authors'] = Object.fromEntries(
    Array.from({ length: 128 }, (_, index) => [
      `author-${index}`,
      {
        kind: 'device',
        get deviceId() {
          reads++
          return `device-${index % 64}`
        },
      },
    ])
  )
  const lastWrite = Object.fromEntries(
    Array.from({ length: 128 }, (_, index) => [
      `author-${index}`,
      new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
    ])
  )
  const devices = Array.from({ length: 64 }, (_, index) =>
    machine(`device-${index}`, `Device ${index}`, 'online', index === 1)
  )
  const rows = syncedDeviceRows({ ...snapshot, authors, lastWrite }, devices)
  expect(rows[1]?.id).toBe('device-1')
  expect(rows[1]?.manager).toBe(true)
  expect(rows[1]?.lastWriteAt).toBe(lastWrite['author-65'])
  expect(rows.find((row) => row.id === 'device-0')?.lastWriteAt).toBe(lastWrite['author-64'])
  expect(rows.at(-1)?.id).toBe('this-browser')
  expect(reads).toBeLessThanOrEqual(128)
})

test('device rows skip author inspection when there are no machines', () => {
  let reads = 0
  const authors = {
    one: {
      kind: 'device' as const,
      get deviceId() {
        reads++
        return 'device-1'
      },
    },
  }
  const rows = syncedDeviceRows({ ...snapshot, authors, lastWrite: { one: '2026-01-01' } }, [])
  expect(rows.map((row) => row.id)).toEqual(['this-browser'])
  expect(reads).toBe(0)
})

test('counts and tabs split items by kind', () => {
  const grouped = syncedItemsByKind(snapshot)
  expect(
    Object.fromEntries(Object.entries(grouped).map(([kind, items]) => [kind, items.length]))
  ).toEqual({ files: 2, artifacts: 0, sessions: 1 })
  expect(grouped.sessions.map(({ id }) => id)).toEqual(['c'])
})

test('the notice says items still open when every machine is off, and when a key is missing', () => {
  expect(
    syncedNotice(snapshot, [machine('a', 'A', 'offline'), machine('b', 'B', 'offline')])
  ).toEqual(
    expect.objectContaining({ tone: 'info', body: expect.stringContaining('Items still open') })
  )
  expect(syncedNotice(snapshot, machines)).toBeNull()
  expect(syncedNotice(snapshot, [])).toBeNull()
  expect(syncedNotice({ waitingForKey: true }, machines)).toEqual(
    expect.objectContaining({ tone: 'warning', title: 'Waiting for the newest key' })
  )
})

test('no copy names a key, cipher or keyring', () => {
  const copy = [
    ...(['files', 'artifacts', 'sessions'] as const).flatMap((kind) =>
      Object.values(syncedEmptyCopy(kind))
    ),
    syncedNotice({ waitingForKey: true }, [])?.body ?? '',
  ].join(' ')
  expect(copy).not.toMatch(/\b(cipher|keyring|ciphertext|signing)\b/i)
})

test('the storage meter reads as a share and a sentence, and is absent without usage', () => {
  expect(syncedStorage({ usedBytes: 2.4e9, quotaBytes: 10e9 })).toEqual({
    percent: 24,
    label: '2.4 GB of 10 GB used',
  })
  expect(syncedStorage({ usedBytes: 20e9, quotaBytes: 10e9 })?.percent).toBe(100)
  expect(syncedStorage(undefined)).toBeNull()
  expect(syncedStorage({ usedBytes: 1, quotaBytes: 0 })).toBeNull()
})

test('the time reads in the time zone the machine has now', async () => {
  const instant = '2026-11-01T12:00:00Z'
  const now = new Date(instant)
  const timeIn = (timeZone: string) =>
    `Today, ${new Intl.DateTimeFormat('en', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone }).format(new Date(instant))}`
  const realZone = new Intl.DateTimeFormat().resolvedOptions().timeZone
  expect(syncedWhen(instant, now)).toBe(timeIn(realZone))
  const original = Intl.DateTimeFormat.prototype.resolvedOptions
  Intl.DateTimeFormat.prototype.resolvedOptions = function resolvedOptions() {
    return { ...original.call(this), timeZone: 'Pacific/Auckland' }
  }
  try {
    // A zone change reaches the page between tasks: the next task reads the zone again.
    await Promise.resolve()
    expect(syncedWhen(instant, now)).toBe(timeIn('Pacific/Auckland'))
  } finally {
    Intl.DateTimeFormat.prototype.resolvedOptions = original
  }
})

test('times read as today, yesterday or a date', () => {
  const now = new Date(2026, 10, 1, 15, 0)
  expect(syncedWhen(new Date(2026, 10, 1, 9, 12).toISOString(), now)).toBe('Today, 09:12')
  expect(syncedWhen(new Date(2026, 9, 31, 23, 0).toISOString(), now)).toBe('Yesterday')
  expect(syncedWhen(new Date(2026, 9, 30, 8, 0).toISOString(), now)).toBe('Oct 30')
  expect(syncedWhen(new Date(2025, 11, 30, 8, 0).toISOString(), now)).toBe('Dec 30, 2025')
  expect(syncedWhen('nonsense', now)).toBe('')
  expect(syncedAgo(undefined)).toBe('Nothing synced yet')
  expect(syncedAgo(new Date(now.getTime() - 120_000).toISOString(), now.getTime())).toBe(
    'Last synced 2 minutes ago'
  )
})

test('a download is saved under a plain file name', () => {
  expect(syncedDownloadName('Q3 plan.md')).toBe('Q3 plan.md')
  expect(syncedDownloadName('../../etc/passwd')).toBe('.._.._etc_passwd')
  expect(syncedDownloadName('..')).toBe('download')
  expect(syncedDownloadName('')).toBe('download')
})

class RequestError extends Error {
  constructor(
    readonly code: string,
    readonly status: number
  ) {
    super(code)
  }
}

test('a failed read is told apart: offline, refused for good, needs approval, sign in, or retry', () => {
  expect(syncedFailure(new RequestError('SYNC_AUTHOR_REVOKED', 403))).toEqual({
    kind: 'unauthorized',
    why: 'revoked',
  })
  expect(syncedFailure(new RequestError('SYNC_AUTHOR_MISMATCH', 403))).toEqual({
    kind: 'unauthorized',
    why: 'revoked',
  })
  expect(syncedFailure(new RequestError('SYNC_SIGNATURE_INVALID', 401))).toEqual({
    kind: 'unauthorized',
    why: 'signin',
  })
  expect(syncedFailure(new RequestError('SYNC_UNAVAILABLE', 401))).toEqual({
    kind: 'unauthorized',
    why: 'signin',
  })
  // Across the desktop bridge only the message survives.
  expect(syncedFailure(new Error('device sync: SYNC_AUTHOR_UNKNOWN'))).toEqual({
    kind: 'unauthorized',
    why: 'approval',
  })
  // An expired object-store link is a retry, not a lost key.
  expect(syncedFailure(new RequestError('SYNC_STORAGE_FAILED', 403))).toEqual({ kind: 'error' })
  expect(syncedFailure(new TypeError('Failed to fetch'), false)).toEqual({ kind: 'offline' })
  expect(syncedFailure(new TypeError('Failed to fetch'), true)).toEqual({ kind: 'error' })
  expect(syncedFailure(undefined)).toEqual({ kind: 'error' })
})

test('the failure copy says how old the list is, and access copy never names a key', () => {
  const now = Date.parse('2026-11-07T12:00:00Z')
  const readAt = '2026-11-07T11:55:00Z'
  const offline = syncedFailureCopy({ kind: 'offline' }, readAt, now)
  expect(offline.title).toBe('You’re offline')
  expect(offline.body).toContain('a read 5 minutes ago')
  expect(syncedFailureCopy({ kind: 'error' }, undefined, now).body).not.toContain('list below')
  for (const why of ['revoked', 'approval', 'signin'] as const) {
    const copy = syncedFailureCopy({ kind: 'unauthorized', why }, readAt, now)
    expect(`${copy.title} ${copy.body}`).not.toMatch(/key|cipher|keyring/i)
    expect(copy.body).not.toContain('list below')
  }
  expect(syncedFailureCopy({ kind: 'unauthorized', why: 'revoked' }, readAt).title).toBe(
    'Access removed'
  )
})

test('a list is stale after a failed read or once it is older than the bound', () => {
  const now = Date.parse('2026-11-07T12:00:00Z')
  const fresh = { readAt: '2026-11-07T11:59:30Z', lastReadFailed: false }
  expect(syncedIsStale(fresh, 60_000, now)).toBe(false)
  expect(syncedIsStale({ ...fresh, lastReadFailed: true }, 60_000, now)).toBe(true)
  expect(
    syncedIsStale({ readAt: '2026-11-07T11:58:00Z', lastReadFailed: false }, 60_000, now)
  ).toBe(true)
  expect(syncedIsStale({ readAt: undefined, lastReadFailed: true }, 60_000, now)).toBe(false)
})

test("a synced session says whose it is: Octy's own, or a harness's history", () => {
  // Folders as apps/desktop/shell/src/pi-device/sync writes them (sessions.ts, harness-sessions.ts).
  expect(
    syncedSessionOwner({ kind: 'sessions', folder: 'Octy lead 2026-11-07 1403Z a1a1a1' })
  ).toEqual({ owner: 'octy', label: 'Octy lead', startedAt: '2026-11-07T14:03:00.000Z' })
  expect(
    syncedSessionOwner({ kind: 'sessions', folder: 'Octy child job 2026-11-07 1403Z b2b2b2' })
  ).toMatchObject({ owner: 'octy', label: 'Octy child job' })
  expect(
    syncedSessionOwner({ kind: 'sessions', folder: 'Claude Code 2026-11-06 0930Z c3c3c3' })
  ).toEqual({ owner: 'harness', label: 'Claude Code', startedAt: '2026-11-06T09:30:00.000Z' })
  // A harness run with no recorded start has no stamp.
  expect(syncedSessionOwner({ kind: 'sessions', folder: 'Codex d4d4d4' })).toEqual({
    owner: 'harness',
    label: 'Codex',
  })
  expect(syncedSessionOwner({ kind: 'files', folder: 'Claude Code 2026-11-06 0930Z c3c3c3' })).toBe(
    undefined
  )
  expect(syncedSessionOwner({ kind: 'sessions' })).toBeUndefined()
})
