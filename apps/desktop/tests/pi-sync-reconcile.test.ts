import { afterEach, expect, jest, test } from 'bun:test'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createSyncReconciler,
  createSyncTrigger,
  scanSyncMetadata,
  type MetadataSnapshot,
} from '../shell/src/pi-device/sync/reconcile'

const roots: string[] = []
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })))
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pi-reconcile-')))
  roots.push(root)
  return { root, identity: lstatSync(root, { bigint: true }) }
}
/** Polls `done` every 5 ms and fails, naming `what`, if it is still false after 2 s. */
async function until(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2_000
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(5)
  }
}

/**
 * A quiet period for a negative check: the assertion after it is that no further scan started.
 * Each window spans several of the reconciler's 1-5 ms intervals, and nothing signals "no scan".
 */
const quietPeriod = (ms: number) => Bun.sleep(ms)

test('metadata notices nested edits, same-size restored-mtime replacement, renames and deletes', async () => {
  const f = fixture()
  mkdirSync(join(f.root, 'nested'))
  const file = join(f.root, 'nested/file.txt')
  writeFileSync(file, 'one')
  const scan = () => scanSyncMetadata(f.root, f.identity, () => false)
  const first = (await scan())!
  expect(first.size).toBe(1)
  expect(await scan()).toEqual(first)
  const original = lstatSync(file)
  const replacement = join(f.root, 'replacement.tmp')
  writeFileSync(replacement, 'two')
  utimesSync(replacement, original.atime, original.mtime)
  renameSync(replacement, file)
  expect((await scan())!.get('nested/file.txt')).not.toBe(first.get('nested/file.txt'))
  renameSync(file, join(f.root, 'renamed.txt'))
  expect([...(await scan())!.keys()]).toEqual(['renamed.txt'])
  rmSync(join(f.root, 'renamed.txt'))
  expect((await scan())!.size).toBe(0)
})

test('ignored names and symlink targets never enter a snapshot', async () => {
  const f = fixture()
  const outside = fixture()
  writeFileSync(join(outside.root, 'secret.txt'), 'outside')
  symlinkSync(outside.root, join(f.root, 'link'))
  mkdirSync(join(f.root, '.adea-sync-hidden'))
  writeFileSync(join(f.root, '.adea-sync-hidden/hidden.txt'), 'ignored')
  writeFileSync(join(f.root, 'scratch.tmp'), 'ignored')
  expect((await scanSyncMetadata(f.root, f.identity, () => false))!.size).toBe(0)
})

test('entry limit, missing roots and replaced root identities never produce empty snapshots', async () => {
  const f = fixture()
  writeFileSync(join(f.root, 'a.tmp'), 'ignored but budgeted')
  writeFileSync(join(f.root, 'b.tmp'), 'ignored but budgeted')
  await expect(
    scanSyncMetadata(f.root, f.identity, () => false, { entriesPerSlice: 1, maxEntries: 1 })
  ).rejects.toThrow('SYNC_RECONCILE_LIMIT')
  // Replace the root while preserving the old directory for cleanup.
  const original = `${f.root}-original`
  renameSync(f.root, original)
  roots.push(original)
  mkdirSync(f.root)
  await expect(scanSyncMetadata(f.root, f.identity, () => false)).rejects.toThrow(
    'SYNC_RECONCILE_ROOT_CHANGED'
  )
  rmSync(f.root, { recursive: true })
  await expect(scanSyncMetadata(f.root, f.identity, () => false)).rejects.toThrow()
})

test('cancellation between slices discards a partial snapshot', async () => {
  const f = fixture()
  for (let i = 0; i < 10; i++) writeFileSync(join(f.root, `${i}.txt`), 'data')
  let checks = 0
  expect(
    await scanSyncMetadata(f.root, f.identity, () => ++checks > 5, {
      entriesPerSlice: 1,
      maxEntries: 100,
    })
  ).toBeUndefined()
})

test('one scan at a time; stop suppresses a late result and further scheduling', async () => {
  const f = fixture()
  let scans = 0
  let complete!: (value: MetadataSnapshot) => void
  let changes = 0
  const reconciler = createSyncReconciler({
    ...f,
    intervalMs: 5,
    errorRetryMs: 5,
    onChange: () => changes++,
    onError: () => {},
    scan: async () => {
      scans++
      return new Promise((resolve) => {
        complete = resolve
      })
    },
  })
  reconciler.start()
  reconciler.start()
  await quietPeriod(30)
  expect(scans).toBe(1)
  reconciler.stop()
  complete(new Map([['late', 'value']]))
  await quietPeriod(30)
  expect(scans).toBe(1)
  expect(changes).toBe(0)
})

test('incomplete scans keep the last complete baseline; unchanged trees and repeated errors are quiet', async () => {
  const f = fixture()
  let scans = 0
  let changes = 0
  const errors: string[] = []
  const snapshots = [
    new Map([['a', '1']]),
    new Map([['a', '1']]),
    undefined,
    undefined,
    new Map([['a', '1']]),
    new Map<string, string>(),
  ]
  const reconciler = createSyncReconciler({
    ...f,
    intervalMs: 5,
    errorRetryMs: 5,
    onChange: () => changes++,
    onError: (code) => errors.push(code),
    scan: async () => {
      const value = snapshots[Math.min(scans++, snapshots.length - 1)]
      if (!value) throw new Error('private path must never be logged')
      return value
    },
  })
  try {
    reconciler.start()
    await until(() => scans >= 6, 'six scans')
    expect(changes).toBe(2)
    expect(errors).toEqual(['SYNC_RECONCILE_UNAVAILABLE'])
  } finally {
    reconciler.stop()
  }
})

test('a sustained event burst cannot postpone sync and stop cancels a pending window', () => {
  jest.useFakeTimers()
  let runs = 0
  const trigger = createSyncTrigger(() => runs++, 20)
  const events = setInterval(() => trigger.notify(), 2)
  try {
    // A resettable debounce would never fire under a 2 ms burst; a leading-edge window fires
    // once per 20 ms whatever the burst does.
    jest.advanceTimersByTime(19)
    expect(runs).toBe(0)
    jest.advanceTimersByTime(4)
    expect(runs).toBe(1)
    // At 46 ms the second window has fired and the burst has armed a third.
    jest.advanceTimersByTime(23)
    expect(runs).toBe(2)
    // Stop cancels that pending window.
    trigger.stop()
    jest.advanceTimersByTime(200)
    expect(runs).toBe(2)
  } finally {
    clearInterval(events)
    trigger.stop()
    jest.useRealTimers()
  }
})

test('unavailable scans back off instead of repeatedly traversing an oversized tree', async () => {
  const f = fixture()
  let scans = 0
  const codes: string[] = []
  const reconciler = createSyncReconciler({
    ...f,
    intervalMs: 1,
    onChange: () => {
      throw new Error('must not publish')
    },
    onError: (code) => codes.push(code),
    scan: async () => {
      scans++
      throw new Error('unavailable')
    },
  })
  try {
    reconciler.start()
    await quietPeriod(50)
    expect(scans).toBe(1)
    expect(codes).toEqual(['SYNC_RECONCILE_UNAVAILABLE'])
  } finally {
    reconciler.stop()
  }
})

test('a hint arriving during a scan survives for its successor without overlapping scans', async () => {
  const f = fixture()
  let scans = 0
  let changes = 0
  const pending: Array<{ resolve(value: MetadataSnapshot): void; reject(error: Error): void }> = []
  const reconciler = createSyncReconciler({
    ...f,
    intervalMs: 5,
    onChange: () => changes++,
    onError: () => {},
    scan: async () => {
      scans++
      return new Promise((resolve, reject) => pending.push({ resolve, reject }))
    },
  })
  try {
    reconciler.start()
    pending.shift()!.resolve(new Map([['file', 'same']]))
    await until(() => scans === 2, 'the second scan')
    for (let i = 0; i < 100; i++) reconciler.notifyNativeEvent()
    await quietPeriod(20)
    expect(scans).toBe(2)
    pending.shift()!.resolve(new Map([['file', 'same']]))
    await until(() => scans === 3, 'the third scan')
    expect(changes).toBe(1)
    // The hint arrived after scan two began, so an unavailable scan three
    // cannot silently erase it. The engine coalesces this fallback request.
    pending.shift()!.reject(new Error('unavailable'))
    await until(() => changes === 2, 'the fallback change')
    reconciler.stop()
    reconciler.notifyNativeEvent()
    expect(changes).toBe(2)
  } finally {
    reconciler.stop()
  }
})

test('native hints preserve fallback for capped trees without bypassing scan backoff', async () => {
  const f = fixture()
  writeFileSync(join(f.root, 'one.txt'), 'one')
  writeFileSync(join(f.root, 'two.txt'), 'two')
  let scans = 0
  let changes = 0
  const errors: string[] = []
  const reconciler = createSyncReconciler({
    ...f,
    intervalMs: 1,
    onChange: () => changes++,
    onError: (code) => errors.push(code),
    scan: async (root, identity, stopped) => {
      scans++
      return scanSyncMetadata(root, identity, stopped, { entriesPerSlice: 1, maxEntries: 1 })
    },
  })
  try {
    reconciler.start()
    reconciler.notifyNativeEvent()
    await until(() => errors.length === 1, 'the limit error')
    expect(errors).toEqual(['SYNC_RECONCILE_LIMIT'])
    expect(changes).toBe(1)
    reconciler.notifyNativeEvent()
    expect(changes).toBe(2)
    await quietPeriod(30)
    expect(scans).toBe(1)
    reconciler.stop()
    reconciler.notifyNativeEvent()
    expect(changes).toBe(2)
  } finally {
    reconciler.stop()
  }
})
