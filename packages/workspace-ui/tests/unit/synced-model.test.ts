// What the Synced section says: who wrote an item, which machines it lists, the line above the
// list, and the meter, kept free of key, cipher and keyring words.
import { expect, test } from 'bun:test'
import type { RelayMachine } from '@adea-ai/api-client/relay-machines'
import type { SyncedItem, SyncedSnapshot } from '@adea-ai/api-client/synced-library'

import {
  syncedAgo,
  syncedAuthorLabel,
  syncedCounts,
  syncedDeviceRows,
  syncedDownloadName,
  syncedEmptyCopy,
  syncedItemsFor,
  syncedNotice,
  syncedStorage,
  syncedWhen,
} from '../../src/synced-model'

const machine = (
  deviceId: string,
  name: string,
  state: RelayMachine['state'],
  primary = false
): RelayMachine => ({
  runtimeNodeId: `node-${deviceId}`,
  deviceId,
  name,
  primary,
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
  object: { objectId: id, dataKey: {} as never, plaintextSha256: 'a'.repeat(64) },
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
    'Another device'
  )
  expect(syncedAuthorLabel(item('x', 'files', 'k-mac'), snapshot, [])).toBe('Another device')
})

test('the Devices card lists the main machine first, drops revoked ones and ends with this browser', () => {
  const rows = syncedDeviceRows(snapshot, machines)
  expect(rows.map((row) => [row.name, row.presence, row.main])).toEqual([
    ['MacBook Pro', 'online', true],
    ['Mac mini', 'offline', false],
    ['This browser', 'reading', false],
  ])
  expect(rows[0]?.lastWriteAt).toBe('2026-11-01T09:10:00.000Z')
  expect(rows[1]?.lastWriteAt).toBe('2026-10-31T09:00:00.000Z')
})

test('counts and tabs split items by kind', () => {
  expect(syncedCounts(snapshot)).toEqual({ files: 2, artifacts: 0, sessions: 1 })
  expect(syncedItemsFor(snapshot, 'sessions').map(({ id }) => id)).toEqual(['c'])
})

test('the notice says items still open when every machine is off, and when a key is missing', () => {
  expect(
    syncedNotice(snapshot, [machine('a', 'A', 'offline'), machine('b', 'B', 'offline')])
  ).toEqual(
    expect.objectContaining({ tone: 'info', body: expect.stringContaining('still opens here') })
  )
  expect(syncedNotice(snapshot, machines)).toBeNull()
  expect(syncedNotice(snapshot, [])).toBeNull()
  expect(syncedNotice({ waitingForKey: true }, machines)).toEqual(
    expect.objectContaining({ tone: 'warning', title: 'Waiting for a key from the main machine' })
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
