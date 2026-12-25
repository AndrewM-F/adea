// The sync engine writes a step's downloaded files without a flush each, then makes the whole
// batch durable at once (folder.ts createFolderWrites): every file is fsynced before it is renamed
// into place, and nothing that records a file is saved until the batch is flushed. A flush that
// fails or a step cut short saves none of its files, and the next round writes them again.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import {
  mkdirSync,
  mkdtempSync,
  openSync,
  closeSync,
  readdirSync,
  realpathSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createPiSyncEngine,
  PI_SYNC_FLUSH_FILES,
  type PiSyncClient,
} from '../shell/src/pi-device/sync/engine'
import { SYNC_TEMP_PREFIX } from '../shell/src/pi-device/sync/paths'
import {
  SYNC_FOLDER_MARK,
  createFolderWrites,
  scanFolder,
} from '../shell/src/pi-device/sync/folder'
import { readPiSyncState } from '../shell/src/pi-device/sync/state'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const sha = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`

test('a conditional removal keeps a file edited before the batch flushes', async () => {
  const { root } = device()
  writeFileSync(join(root, 'file.txt'), 'old')
  const writes = createFolderWrites(root)
  const metadata = writes.stat('file.txt')!.metadata
  writes.remove('file.txt', metadata)
  writeFileSync(join(root, 'file.txt'), 'new local edit')
  await writes.flush()
  expect(readFileSync(join(root, 'file.txt'), 'utf8')).toBe('new local edit')
  expect(writes.skippedRemovals.has('file.txt')).toBe(true)
})

test('checkpoint removal retains recoverable bytes when an external writer races the final check', async () => {
  const { root } = device()
  const path = join(root, 'file.txt')
  writeFileSync(path, 'old')
  const writes = createFolderWrites(root)
  writes.remove('file.txt', writes.stat('file.txt')!.metadata)
  const originalRename = fs.renameSync
  const hook = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    const child = spawnSync(process.execPath, [
      '-e',
      'require("node:fs").writeFileSync(process.argv[1], "new external edit")',
      path,
    ])
    expect(child.status).toBe(0)
    return originalRename(from, to)
  })
  try {
    await writes.flush()
  } finally {
    hook.mockRestore()
  }
  const recovery = join(root, '.adea-sync-recovery')
  const entries = readdirSync(recovery)
  expect(entries).toHaveLength(1)
  expect(readFileSync(join(recovery, entries[0]!, 'content', 'file.txt'), 'utf8')).toBe(
    'new external edit'
  )
  expect(readFileSync(path, 'utf8')).toBe('new external edit')
  expect(writes.skippedRemovals.has('file.txt')).toBe(true)
  expect(readFileSync(join(recovery, entries[0]!, 'original-path.json'), 'utf8')).toBe(
    JSON.stringify({ path: 'file.txt' })
  )
})

test('recovery retains writes through a descriptor opened before removal', async () => {
  const { root } = device()
  const path = join(root, 'file.txt')
  writeFileSync(path, 'old')
  const fd = openSync(path, 'r+')
  try {
    const writes = createFolderWrites(root)
    writes.remove('file.txt', writes.stat('file.txt')!.metadata)
    await writes.flush()
    writeSync(fd, Buffer.from('new'), 0, 3, 0)
    const recovery = join(root, '.adea-sync-recovery')
    const [entry] = readdirSync(recovery)
    expect(readFileSync(join(recovery, entry!, 'content', 'file.txt'), 'utf8')).toBe('new')
    expect((await scanFolder(root)).size).toBe(0)
  } finally {
    closeSync(fd)
  }
})

test('checkpoint recovery refuses a symlinked recovery directory without removing the file', async () => {
  const { root } = device()
  const path = join(root, 'file.txt')
  writeFileSync(path, 'original')
  symlinkSync(root, join(root, '.adea-sync-recovery'))
  const writes = createFolderWrites(root)
  writes.remove('file.txt', writes.stat('file.txt')!.metadata)
  await expect(writes.flush()).rejects.toThrow('Invalid sync recovery directory')
  expect(readFileSync(path, 'utf8')).toBe('original')
})

test('a crash after moving a checkpoint deletion leaves its recovery entry readable', async () => {
  const { root } = device()
  const path = join(root, 'file.txt')
  writeFileSync(path, 'original')
  const writes = createFolderWrites(root)
  writes.remove('file.txt', writes.stat('file.txt')!.metadata)
  const originalRename = fs.renameSync
  const hook = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    originalRename(from, to)
    throw new Error('simulated crash')
  })
  try {
    await expect(writes.flush()).rejects.toThrow('simulated crash')
  } finally {
    hook.mockRestore()
  }
  const recovery = join(root, '.adea-sync-recovery')
  const [entry] = readdirSync(recovery)
  expect(readFileSync(join(recovery, entry!, 'content', 'file.txt'), 'utf8')).toBe('original')
  expect(JSON.parse(readFileSync(join(recovery, entry!, 'original-path.json'), 'utf8'))).toEqual({
    path: 'file.txt',
  })
})

/** An in-memory sync log and object store, with what another device already wrote into it. */
function remoteLog(files: Record<string, string>) {
  const objects = new Map<string, Uint8Array>()
  const entries: Record<string, unknown>[] = []
  let gets = 0
  let puts = 0
  function put(itemId: string, path: string, text: string, parents: string[] = []) {
    const bytes = new TextEncoder().encode(text)
    const seq = entries.length + 1
    const entryId = `entry-${seq}`
    objects.set(`object-${seq}`, bytes)
    entries.push({
      namespace: 'files',
      kind: 'put',
      itemId,
      entryId,
      objectId: `object-${seq}`,
      path,
      parents,
      plaintextSha256: sha(bytes),
      dataKey: 'key',
      authorKeyId: 'key-a',
      mtimeMs: 1_700_000_000_000,
      size: bytes.length,
      hlc: String(seq).padStart(12, '0'),
    })
    return entryId
  }
  const heads = new Map<string, string>()
  for (const [path, text] of Object.entries(files)) heads.set(path, put(`item-${path}`, path, text))
  const client = {
    clock: () => undefined,
    putObject: async () => {
      puts += 1
      throw new Error('this device writes nothing in these tests')
    },
    deleteItem: async () => {
      puts += 1
      throw new Error('this device writes nothing in these tests')
    },
    pull: async (cursor: number) => ({
      entries: entries.slice(cursor),
      rejected: [],
      cursor: entries.length,
      waitingForKey: false,
    }),
    getObject: async (version: { objectId: string }) => {
      gets += 1
      return objects.get(version.objectId)!
    },
    release: async () => undefined,
    rewrap: async () => undefined,
    contentKeyVersion: async () => 1,
  } as unknown as PiSyncClient
  return {
    client,
    gets: () => gets,
    puts: () => puts,
    /** Another device edits a file. */
    edit(path: string, text: string) {
      heads.set(path, put(`item-${path}`, path, text, [heads.get(path)!]))
    },
  }
}

function device() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'pi-sync-flush-')))
  directories.push(base)
  const root = join(base, 'folder')
  mkdirSync(root)
  return { root, statePath: join(base, 'state.json') }
}

function engineFor(where: ReturnType<typeof device>, client: PiSyncClient, log?: string[]) {
  return createPiSyncEngine({
    ...where,
    keyId: 'key-b',
    client: () => client,
    watch: false,
    reconcile: false,
    log: (code) => log?.push(code),
  })
}

function temporaries(root: string): string[] {
  const found: string[] = []
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === SYNC_FOLDER_MARK) continue
      if (entry.isDirectory()) walk(join(directory, entry.name))
      else if (entry.name.startsWith(SYNC_TEMP_PREFIX)) found.push(join(directory, entry.name))
    }
  }
  walk(root)
  return found
}

const files = Object.fromEntries(
  Array.from({ length: 30 }, (_, index) => [`d${index % 3}/f${index}.txt`, `content ${index}`])
)

describe('batched flush of downloaded files', () => {
  test('a download is flushed once at the end of the step, never one file at a time', async () => {
    const where = device()
    const remote = remoteLog(files)
    const fsync = spyOn(fs, 'fsyncSync')
    const opened: string[] = []
    const real = fsp.open
    const open = spyOn(fsp, 'open').mockImplementation(((
      path: string,
      flags: string,
      mode?: number
    ) => {
      // The state file is written with the same calls; only the synced folder counts here.
      if (String(path).startsWith(where.root)) opened.push(flags)
      return real(path, flags, mode)
    }) as typeof fsp.open)
    try {
      expect((await engineFor(where, remote.client).syncOnce()).status).toBe('synced')
    } finally {
      open.mockRestore()
      fsync.mockRestore()
    }
    // Nothing is fsynced on the main thread: not a synced file, and not the state file either.
    expect(fsync).not.toHaveBeenCalled()
    // Each file is made once ('wx') and flushed once ('r+'), asynchronously.
    expect(opened.filter((flags) => flags === 'wx')).toHaveLength(30)
    expect(opened.filter((flags) => flags === 'r+')).toHaveLength(30)
    for (const [path, text] of Object.entries(files))
      expect(readFileSync(join(where.root, path), 'utf8')).toBe(text)
    expect(temporaries(where.root)).toEqual([])
    // What the state recorded is the renamed file, so the next round finds nothing changed.
    const state = readPiSyncState(where.statePath)
    for (const item of Object.values(state.items)) {
      const stat = statSync(join(where.root, item.path!), { bigint: true })
      expect(item.metadata).toBe(
        `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
      )
    }
    const gets = remote.gets()
    expect((await engineFor(where, remote.client).syncOnce()).status).toBe('synced')
    expect(remote.gets()).toBe(gets)
    expect(remote.puts()).toBe(0)
  })

  test('a failed flush saves none of the step’s files, and the next round writes them again', async () => {
    const where = device()
    const remote = remoteLog(files)
    const log: string[] = []
    const engine = engineFor(where, remote.client, log)
    const real = fsp.open
    let failures = 0
    const open = spyOn(fsp, 'open').mockImplementation((async (
      path: string,
      flags: string,
      mode?: number
    ) => {
      const handle = await real(path, flags, mode)
      // The flush opens each temporary file 'r+' to fsync it: the disk refuses one.
      if (flags === 'r+' && failures === 0) {
        failures += 1
        return Object.assign(Object.create(handle), {
          sync: async () => {
            await handle.close()
            throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' })
          },
          close: async () => undefined,
        })
      }
      return handle
    }) as typeof fsp.open)
    let result
    try {
      result = await engine.syncOnce()
    } finally {
      open.mockRestore()
    }
    expect(result).toEqual({ status: 'failed', code: 'SYNC_FS_EIO' })
    expect(failures).toBe(1)
    // Nothing was renamed into place and no temporary file is left.
    for (const path of Object.keys(files)) expect(fs.existsSync(join(where.root, path))).toBe(false)
    expect(temporaries(where.root)).toEqual([])
    // The saved state has the folded log, but no item records a file.
    const saved = readPiSyncState(where.statePath)
    expect(saved.cursor).toBe(30)
    expect(Object.values(saved.items)).toHaveLength(30)
    for (const item of Object.values(saved.items)) {
      expect(item.path).toBeUndefined()
      expect(item.sha256).toBeUndefined()
      expect(item.entryId).toBeUndefined()
    }
    expect(remote.gets()).toBe(30)

    // The next round fetches and writes every file again, and records them.
    expect((await engine.syncOnce()).status).toBe('synced')
    expect(remote.gets()).toBe(60)
    for (const [path, text] of Object.entries(files))
      expect(readFileSync(join(where.root, path), 'utf8')).toBe(text)
    const recovered = readPiSyncState(where.statePath)
    expect(Object.values(recovered.items).every((item) => item.sha256 && item.entryId)).toBe(true)
    expect(remote.puts()).toBe(0)
  })

  test('a step cut short between renames leaves old or whole files, and a restart adopts or rewrites them', async () => {
    const where = device()
    const remote = remoteLog(files)
    expect((await engineFor(where, remote.client).syncOnce()).status).toBe('synced')
    // Another device edits every file; this device's step dies after a third of its renames.
    for (const [path, text] of Object.entries(files)) remote.edit(path, `${text} edited`)
    const real = fsp.rename
    const rename = spyOn(fsp, 'rename')
    let renamed = 0
    rename.mockImplementation((async (from: string, to: string) => {
      if (!to.startsWith(where.root)) return real(from, to)
      if (renamed >= 10) throw Object.assign(new Error('killed'), { code: 'EINTR' })
      renamed += 1
      await real(from, to)
    }) as typeof fsp.rename)
    try {
      expect((await engineFor(where, remote.client).syncOnce()).status).toBe('failed')
    } finally {
      rename.mockRestore()
    }
    // Every path holds a whole file: the new version where the rename ran, the old one elsewhere.
    let edited = 0
    for (const [path, text] of Object.entries(files)) {
      const now = readFileSync(join(where.root, path), 'utf8')
      expect([text, `${text} edited`]).toContain(now)
      if (now !== text) edited += 1
    }
    expect(edited).toBe(10)
    // A crash would have left the unrenamed temporaries; a step that failed removes them.
    expect(temporaries(where.root)).toEqual([])

    // A restart: the files renamed into place are the versions that landed, not local edits.
    const restarted = engineFor(where, remote.client)
    const gets = remote.gets()
    expect((await restarted.syncOnce()).status).toBe('synced')
    expect(remote.puts()).toBe(0)
    expect(remote.gets() - gets).toBe(20)
    for (const [path, text] of Object.entries(files))
      expect(readFileSync(join(where.root, path), 'utf8')).toBe(`${text} edited`)
    const state = readPiSyncState(where.statePath)
    expect(
      Object.values(state.items).every(
        (item) => item.sha256 === sha(readFileSync(join(where.root, item.path!)))
      )
    ).toBe(true)
  })

  test('a long download is flushed in batches as it goes, so its files appear before it ends', async () => {
    const where = device()
    const many = Object.fromEntries(
      Array.from({ length: PI_SYNC_FLUSH_FILES + 200 }, (_, index) => [
        `d${index % 10}/f${index}.txt`,
        `content ${index}`,
      ])
    )
    const remote = remoteLog(many)
    const real = fsp.rename
    const getsAtRename: number[] = []
    const rename = spyOn(fsp, 'rename').mockImplementation((async (from: string, to: string) => {
      if (to.startsWith(where.root)) getsAtRename.push(remote.gets())
      await real(from, to)
    }) as typeof fsp.rename)
    try {
      expect((await engineFor(where, remote.client).syncOnce()).status).toBe('synced')
    } finally {
      rename.mockRestore()
    }
    expect(getsAtRename).toHaveLength(PI_SYNC_FLUSH_FILES + 200)
    // The first thousand were in place while the rest were still being fetched.
    expect(getsAtRename[0]).toBe(PI_SYNC_FLUSH_FILES)
    expect(getsAtRename.at(-1)).toBe(PI_SYNC_FLUSH_FILES + 200)
    expect(temporaries(where.root)).toEqual([])
  })

  test('temporary files a crashed step left behind are removed once they are stale', async () => {
    const where = device()
    const remote = remoteLog(files)
    expect((await engineFor(where, remote.client).syncOnce()).status).toBe('synced')
    mkdirSync(join(where.root, 'd1'), { recursive: true })
    const stale = join(where.root, 'd1', `${SYNC_TEMP_PREFIX}0123456789abcdef`)
    const fresh = join(where.root, 'd1', `${SYNC_TEMP_PREFIX}fedcba9876543210`)
    writeFileSync(stale, 'half a download')
    writeFileSync(fresh, 'a write in flight')
    const old = new Date(Date.now() - 5 * 60_000)
    utimesSync(stale, old, old)
    expect((await engineFor(where, remote.client).syncOnce()).status).toBe('synced')
    expect(fs.existsSync(stale)).toBe(false)
    expect(fs.existsSync(fresh)).toBe(true)
    expect(remote.puts()).toBe(0)
  })
})
