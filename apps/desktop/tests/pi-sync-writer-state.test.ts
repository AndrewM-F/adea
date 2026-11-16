// The publisher's and the rewrapper's state files (publish.ts, rewrap.ts) are written off the main
// thread through the same writer as the folder state. The publisher records a batch's artifact item
// ids in one save that is on disk before the first put, so a crash after any put sends that artifact
// again under the same item id; an idle round writes nothing. The rewrapper's view is written once
// per rewrap call, and a write lost to a crash costs nothing: the view reads the log forward from
// the cursor on disk, its own rewrap entries included.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import * as fsp from 'node:fs/promises'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { OpenedSyncEntry } from '@adea-ai/api-client/device-sync'
import { createPiSyncPublisher } from '../shell/src/pi-device/sync/publish'
import { createPiSyncRewrapper, type PiSyncRewrapClient } from '../shell/src/pi-device/sync/rewrap'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function scratch() {
  const base = mkdtempSync(join(tmpdir(), 'pi-sync-writers-'))
  directories.push(base)
  return base
}

type PublishState = {
  artifacts: Record<string, { itemId: string; done?: true }>
  files: Record<string, { metadata: string; sha256: string }>
}

const onDisk = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as PublishState

function artifacts(count: number) {
  const base = scratch()
  const root = join(base, 'Artifacts')
  mkdirSync(root)
  for (let index = 0; index < count; index += 1)
    writeFileSync(join(root, `report-${index}.md`), `report ${index}`)
  return { root, statePath: join(base, 'published.json') }
}

/** Counts the renames that land the given file, passing every rename through. */
function renamesOnto(path: string) {
  const real = fsp.rename
  const landed: string[] = []
  const spy = spyOn(fsp, 'rename').mockImplementation((async (from, to) => {
    if (String(to) === path) landed.push(String(to))
    return real(from, to)
  }) as typeof fsp.rename)
  return { landed, restore: () => spy.mockRestore() }
}

describe('sync publisher state', () => {
  test("a batch's item ids are on disk, in one write, before its first put", async () => {
    const { root, statePath } = artifacts(5)
    const publisher = createPiSyncPublisher({ statePath, artifactsRoot: root, log: () => {} })
    const renames = renamesOnto(statePath)
    const writesBeforePut: number[] = []
    const sent: { itemId: string; path: string }[] = []
    try {
      await publisher.publish({
        putObject: async (_namespace, itemId, _bytes, put) => {
          writesBeforePut.push(renames.landed.length)
          const recorded = Object.values(onDisk(statePath).artifacts).map((record) => record.itemId)
          expect(recorded).toContain(itemId)
          sent.push({ itemId, path: put.path })
          return { entryId: `sen_${sent.length}` }
        },
      })
    } finally {
      renames.restore()
    }
    expect(sent).toHaveLength(5)
    // One write held all five ids before the first put went out.
    expect(writesBeforePut[0]).toBe(1)
    // The round reports only once its last save, every artifact done, is on disk.
    const state = onDisk(statePath)
    expect(Object.values(state.artifacts).every((record) => record.done)).toBe(true)
  })

  test('a crash after the puts, before they were recorded, sends the same item ids again', async () => {
    const { root, statePath } = artifacts(3)
    const first: Record<string, string> = {}
    // The writes after the batch's first one never land: as if the machine died after the puts.
    const real = fsp.rename
    let landed = 0
    const rename = spyOn(fsp, 'rename').mockImplementation((async (from, to) => {
      if (String(to) === statePath && (landed += 1) > 1)
        throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' })
      return real(from, to)
    }) as typeof fsp.rename)
    const codes: string[] = []
    try {
      await createPiSyncPublisher({
        statePath,
        artifactsRoot: root,
        log: (code) => codes.push(code),
      }).publish({
        putObject: async (_namespace, itemId, _bytes, put) => {
          first[put.path] = itemId
          return { entryId: 'sen_1' }
        },
      })
    } finally {
      rename.mockRestore()
    }
    expect(Object.keys(first)).toHaveLength(3)
    expect(codes).toContain('SYNC_FS_EIO')
    // On disk: the ids, none marked done.
    expect(Object.values(onDisk(statePath).artifacts).some((record) => record.done)).toBe(false)
    const again: Record<string, string> = {}
    await createPiSyncPublisher({ statePath, artifactsRoot: root, log: () => {} }).publish({
      putObject: async (_namespace, itemId, _bytes, put) => {
        again[put.path] = itemId
        return { entryId: 'sen_2' }
      },
    })
    expect(again).toEqual(first)
  })

  test('a state write that fails before the puts sends nothing, and the next round sends', async () => {
    const { root, statePath } = artifacts(2)
    const codes: string[] = []
    const publisher = createPiSyncPublisher({
      statePath,
      artifactsRoot: root,
      log: (code) => codes.push(code),
    })
    const rename = spyOn(fsp, 'rename').mockImplementationOnce((async () => {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
    }) as typeof fsp.rename)
    const sent: string[] = []
    const client = {
      putObject: async (_namespace: string, itemId: string) => {
        sent.push(itemId)
        return { entryId: 'sen_1' }
      },
    }
    try {
      expect(await publisher.publish(client)).toBe(false)
    } finally {
      rename.mockRestore()
    }
    expect(sent).toEqual([])
    expect(codes).toContain('SYNC_FS_ENOSPC')
    expect(await publisher.publish(client)).toBe(true)
    expect(sent).toHaveLength(2)
    expect(Object.values(onDisk(statePath).artifacts).every((record) => record.done)).toBe(true)
  })

  test('a round with nothing new writes nothing, and observe resolves once its mark is on disk', async () => {
    const { root, statePath } = artifacts(1)
    const publisher = createPiSyncPublisher({ statePath, artifactsRoot: root, log: () => {} })
    let itemId = ''
    await publisher.publish({
      putObject: async (_namespace, id) => {
        itemId = id
        return { entryId: 'sen_1' }
      },
    })
    const before = statSync(statePath)
    expect(await publisher.publish({ putObject: async () => ({ entryId: 'sen_x' }) })).toBe(false)
    const after = statSync(statePath)
    // Not rewritten: the same file, untouched.
    expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs])

    // A crashed publisher left its write pending; the entry coming back marks it done on disk.
    const state = onDisk(statePath)
    const [sha] = Object.keys(state.artifacts)
    state.artifacts[sha!] = { itemId }
    writeFileSync(statePath, JSON.stringify(state))
    const restarted = createPiSyncPublisher({ statePath, artifactsRoot: root, log: () => {} })
    await restarted.observe([
      { namespace: 'artifacts', kind: 'put', itemId } as unknown as OpenedSyncEntry,
    ])
    expect(onDisk(statePath).artifacts[sha!]).toEqual({ itemId, done: true })
  })
})

/** A log in memory: puts at ck 1, and the rewrap entries the client appends. */
function rewrapLog(items: number) {
  const entries: OpenedSyncEntry[] = []
  for (let index = 0; index < items; index += 1)
    entries.push({
      namespace: 'files',
      kind: 'put',
      itemId: `itm_${index}`,
      entryId: `sen_${index}`,
      parents: [],
      objectId: `obj_${index}`,
      dataKey: { ckv: 1, nonce: 'n', ciphertext: 'c' },
    } as unknown as OpenedSyncEntry)
  let rewraps = 0
  const client: PiSyncRewrapClient = {
    pull: (async (after: number) => ({
      entries: entries.slice(after),
      cursor: entries.length,
      waitingForKey: false,
    })) as unknown as PiSyncRewrapClient['pull'],
    contentKeyVersion: async () => 2,
    rewrap: (async (namespace: string, itemId: string, head: { objectId: string }) => {
      rewraps += 1
      const entry = {
        namespace,
        kind: 'rewrap',
        itemId,
        entryId: `rwp_${rewraps}`,
        objectId: head.objectId,
        dataKey: { ckv: 2, nonce: 'n2', ciphertext: 'c2' },
        hlc: { wallMs: rewraps, counter: 0, node: 'a' },
      }
      entries.push(entry as unknown as OpenedSyncEntry)
      return { dataKey: entry.dataKey, hlc: entry.hlc }
    }) as unknown as PiSyncRewrapClient['rewrap'],
  }
  return { entries, client, rewraps: () => rewraps }
}

describe('sync rewrapper view', () => {
  test('a pull only marks the view; a rewrap call writes it once, off the main thread', async () => {
    const statePath = join(scratch(), 'heads.json')
    const log = rewrapLog(6)
    const rewrapper = createPiSyncRewrapper({ statePath, log: () => {} })
    const renames = renamesOnto(statePath)
    try {
      rewrapper.observe(log.entries.slice(0, 3), 0, 3)
      rewrapper.observe(log.entries.slice(3, 6), 3, 6)
      expect(() => statSync(statePath)).toThrow()
      expect(await rewrapper.rewrap(log.client)).toBe(true)
    } finally {
      renames.restore()
    }
    expect(log.rewraps()).toBe(6)
    expect(renames.landed).toHaveLength(1)
    const view = JSON.parse(readFileSync(statePath, 'utf8')) as {
      cursor: number
      items: Record<string, { heads: { dataKey: { ckv: number } }[] }>
    }
    expect(view.cursor).toBe(6)
    expect(Object.values(view.items).map((item) => item.heads[0]!.dataKey.ckv)).toEqual([
      2, 2, 2, 2, 2, 2,
    ])
  })

  test('a view write lost to a crash costs nothing: the next start reads its rewraps back from the log', async () => {
    const statePath = join(scratch(), 'heads.json')
    const log = rewrapLog(4)
    const crashed = createPiSyncRewrapper({ statePath, log: () => {} })
    crashed.observe(log.entries.slice(0, 4), 0, 4)
    // A first call with nothing to rewrap yet writes the view at cursor 4.
    const quiet = { ...log.client, contentKeyVersion: async () => undefined }
    expect(await crashed.rewrap(quiet)).toBe(false)
    const rename = spyOn(fsp, 'rename').mockImplementation((async () => {
      throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' })
    }) as typeof fsp.rename)
    try {
      await expect(crashed.rewrap(log.client)).rejects.toMatchObject({ code: 'EIO' })
    } finally {
      rename.mockRestore()
    }
    expect(log.rewraps()).toBe(4)
    expect((JSON.parse(readFileSync(statePath, 'utf8')) as { cursor: number }).cursor).toBe(4)

    const restarted = createPiSyncRewrapper({ statePath, log: () => {} })
    expect(await restarted.rewrap(log.client)).toBe(false)
    expect(log.rewraps()).toBe(4)
    const view = JSON.parse(readFileSync(statePath, 'utf8')) as { cursor: number }
    expect(view.cursor).toBe(log.entries.length)
  })
})
