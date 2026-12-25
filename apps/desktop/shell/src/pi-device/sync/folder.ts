// The synced folder on disk: listing its files, and writing or removing them in flushed batches
// without a reader ever seeing half a file. Links are never followed in either direction, so neither a local link nor a
// remote path can make the engine read or write anything outside the folder.
import { createHash, randomBytes } from 'node:crypto'
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  type BigIntStats,
} from 'node:fs'
import {
  lstat,
  open,
  readdir,
  readFile as readFileAsync,
  rename,
  rm,
  utimes,
} from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

import { writeFileDurably } from '../../durable-file'
import { isIgnoredName, resolveInRoot, syncPathSegments, SYNC_TEMP_PREFIX } from './paths'

export type LocalFile = Readonly<{ path: string; size: number; mtimeMs: number; metadata: string }>

/** Local-only identity/change facts; never included in the sync wire payload. */
export function syncFileMetadata(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
}

function localFile(path: string, stat: BigIntStats): LocalFile {
  return {
    path,
    size: Number(stat.size),
    mtimeMs: Number(stat.mtimeNs) / 1_000_000,
    metadata: syncFileMetadata(stat),
  }
}

/** How many entries are listed or stat'ed between yields to the event loop. */
const SCAN_BATCH = 64

/**
 * Every regular file under `root`, by relative POSIX path. Links and ignored names are skipped.
 * The walk uses the asynchronous filesystem calls, a batch of stats at a time, so a large folder
 * never blocks the desktop's main thread for the length of the walk.
 */
export async function scanFolder(
  root: string,
  /** Collects the absolute paths of the engine's own temporary files the walk passes. */
  temporaries?: string[]
): Promise<Map<string, LocalFile>> {
  const files = new Map<string, LocalFile>()
  const directories: Array<readonly [string, string]> = [[root, '']]
  while (directories.length > 0) {
    const [directory, prefix] = directories.pop()!
    // Missing/unreadable directories are not empty: abort the complete scan before
    // pushLocal can publish any puts/deletes based on an incomplete listing.
    const entries = await readdir(directory, { withFileTypes: true })
    const candidates: Array<readonly [string, string]> = []
    for (const entry of entries) {
      if (temporaries && entry.isFile() && entry.name.startsWith(SYNC_TEMP_PREFIX))
        temporaries.push(join(directory, entry.name))
      if (isIgnoredName(entry.name) || entry.isSymbolicLink()) continue
      const absolute = join(directory, entry.name)
      const path = prefix ? `${prefix}/${entry.name}` : entry.name
      // A name another device could not take as it is (a drive letter, say) stays local.
      if (!syncPathSegments(path)) continue
      if (entry.isDirectory()) directories.push([absolute, path])
      else if (entry.isFile()) candidates.push([absolute, path])
    }
    for (let start = 0; start < candidates.length; start += SCAN_BATCH) {
      const batch = candidates.slice(start, start + SCAN_BATCH)
      const stats = await Promise.all(batch.map(([absolute]) => lstat(absolute, { bigint: true })))
      stats.forEach((stat, index) => {
        const path = batch[index]![1]
        if (stat.isFile()) files.set(path, localFile(path, stat))
      })
    }
  }
  return files
}

/**
 * The folder's own mark: a random id inside a directory no scan enters (nor an older version's, nor
 * a folder bundle's). It says that this is the synced folder and not the empty place a drive that is
 * not connected leaves behind, or a network drive that lists nothing.
 */
export const SYNC_FOLDER_MARK = '.adea-sync-folder'
const markPath = (root: string) => join(root, SYNC_FOLDER_MARK, `${SYNC_TEMP_PREFIX}id`)

/** The id of the folder's mark, or undefined when it has none. */
export function readFolderMark(root: string): string | undefined {
  try {
    return readFileSync(markPath(root), 'utf8').trim() || undefined
  } catch {
    return undefined
  }
}

/** Marks the folder and answers the id; undefined when it cannot be written there. */
export function writeFolderMark(root: string): string | undefined {
  const id = randomBytes(16).toString('hex')
  try {
    mkdirSync(join(root, SYNC_FOLDER_MARK), { recursive: true })
    writeFileDurably(markPath(root), id)
    return id
  } catch {
    return undefined
  }
}

/** The device number of `path`, or of the nearest directory above it that exists. */
export function deviceOf(path: string): string {
  for (let at = path; ; at = dirname(at)) {
    try {
      return String(statSync(at, { bigint: true }).dev)
    } catch (error) {
      if (dirname(at) === at) throw error
    }
  }
}

/** The file's size and modification time, or undefined when no regular file is there. */
export function statFile(root: string, path: string): LocalFile | undefined {
  try {
    const stat = lstatSync(resolveInRoot(root, path), { bigint: true })
    return stat.isFile() ? localFile(path, stat) : undefined
  } catch {
    return undefined
  }
}

export function sha256Hex(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`
}

/** Up to this size a file is read and hashed in one go; a larger one never holds the loop. */
export const LARGE_FILE_BYTES = 4 * 1024 * 1024

/**
 * A file's bytes and their hash, for the files a step sends. A file over 4 MiB is read off the main
 * thread and hashed 4 MiB at a time, a turn between slices: a 64 MiB file read and hashed at once
 * held the shell for 100-160 ms, and a file may be up to 256 MiB. A smaller one is read at once,
 * which costs less than handing it to another thread.
 */
export function readAndHash(
  root: string,
  path: string,
  /** The size the scan saw; it only picks the way the file is read. */
  size: number
): Promise<{ bytes: Uint8Array; sha256: string }> {
  return readAndHashAt(resolveInRoot(root, path), size)
}

async function readAndHashAt(
  absolute: string,
  size: number
): Promise<{ bytes: Uint8Array; sha256: string }> {
  if (size <= LARGE_FILE_BYTES) {
    const bytes = new Uint8Array(readFileSync(absolute))
    return { bytes, sha256: sha256Hex(bytes) }
  }
  const read = await readFileAsync(absolute)
  // A view, not a copy: copying 64 MiB alone held the loop for 10-40 ms.
  const bytes = new Uint8Array(read.buffer, read.byteOffset, read.byteLength)
  const hash = createHash('sha256')
  for (let offset = 0; offset < bytes.byteLength; offset += LARGE_FILE_BYTES) {
    if (offset > 0) await new Promise<void>((resolve) => setImmediate(resolve))
    hash.update(bytes.subarray(offset, offset + LARGE_FILE_BYTES))
  }
  return { bytes, sha256: `sha256:${hash.digest('hex')}` }
}

/**
 * A file's hash, when only the hash is needed (is this the version the log names?). A file over
 * 4 MiB is read 4 MiB at a time off the main thread into one reused buffer and hashed as it comes,
 * so neither the reads nor the hashing hold the loop and it never sits in memory whole: a 256 MiB
 * file read and hashed at once held the shell for about half a second. A smaller one is read at once.
 */
export async function hashFileAt(absolute: string): Promise<string> {
  if (statSync(absolute).size <= LARGE_FILE_BYTES) return sha256Hex(readFileSync(absolute))
  const handle = await open(absolute, 'r')
  try {
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(LARGE_FILE_BYTES)
    for (let slice = 0; ; slice += 1) {
      // A turn between slices, whether or not the read itself gave one.
      if (slice > 0) await new Promise<void>((resolve) => setImmediate(resolve))
      const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, null)
      if (bytesRead === 0) break
      hash.update(buffer.subarray(0, bytesRead))
    }
    return `sha256:${hash.digest('hex')}`
  } finally {
    await handle.close()
  }
}

/** The hash of the file at `path` inside the folder, as `hashFileAt` reads it. */
export function hashFile(root: string, path: string): Promise<string> {
  return hashFileAt(resolveInRoot(root, path))
}

/** How many files or directories are flushed, or renamed, at once when a batch is flushed. */
export const FLUSH_CONCURRENCY = 32

type PendingWrite = {
  temporary: string
  target: string
  /** What `write` returned: the temporary file's stat identity, until the rename. */
  provisional: LocalFile
  guard?: ChangeGuard
}

/**
 * The file a step means to replace or remove, as it was when the step looked at it. A person may
 * change it while the step downloads: the flush then leaves it alone and calls `onChanged`.
 */
export type ChangeGuard = Readonly<{
  /** The stat identity on disk; undefined when no file was there. */
  metadata: string | undefined
  onChanged: () => void
}>

/** What a flushed batch put on disk. */
export type FlushedWrites = ReadonlyMap<
  string,
  Readonly<{ file: LocalFile; provisionalMetadata: string }>
>

export type FolderWrites = ReturnType<typeof createFolderWrites>

/**
 * The file writes and removals of one sync step, made durable together.
 *
 * Writing a file used to mean a temporary file, an fsync and a rename, one file at a time on the
 * main thread: about 24 s of fsync for a 10,000-file download. Now `write` puts the bytes in a
 * temporary file beside the target with no flush, and `flush` makes the whole batch durable at
 * once: it fsyncs every temporary file (asynchronously, FLUSH_CONCURRENCY at a time), renames each
 * into place, fsyncs every directory the renames changed, then removes what the step removed and
 * fsyncs those directories. A file is renamed into place only once its bytes are on disk, so a crash
 * or power loss at any point leaves each path with its old file or its complete new one, plus
 * ignored temporary files; never a renamed file whose bytes were lost.
 *
 * Until `flush` resolves, nothing that names a written file may be saved: the step reads its own
 * pending writes through `stat` and `read`, and records `write`'s provisional stat, which `flush`
 * answers with the final one (a rename changes the inode's ctime).
 */
export function createFolderWrites(root: string) {
  const pending = new Map<string, PendingWrite>()
  const removals = new Map<string, string | undefined>()
  // Removals that leave a file changed meanwhile where it is.
  const guards = new Map<string, ChangeGuard>()
  const skippedRemovals = new Set<string>()
  // Files already in place that the step adopts as written: flushed with the batch, not renamed.
  const kept = new Set<string>()

  function discardPending(path: string) {
    const entry = pending.get(path)
    if (!entry) return
    pending.delete(path)
    rmSync(entry.temporary, { force: true })
  }

  /** The file at `path` as this batch will leave it. */
  function stat(path: string): LocalFile | undefined {
    const entry = pending.get(path)
    if (entry) return entry.provisional
    if (removals.has(path)) return undefined
    return statFile(root, path)
  }

  function isUnchanged(path: string, guard: ChangeGuard | undefined): boolean {
    if (!guard || statFile(root, path)?.metadata === guard.metadata) return true
    guard.onChanged()
    return false
  }

  return {
    /** The stat identity of the file on disk that this batch would replace at `path`. */
    onDisk(path: string): string | undefined {
      const guard = pending.get(path)?.guard ?? guards.get(path)
      return guard ? guard.metadata : statFile(root, path)?.metadata
    },

    /**
     * Writes `bytes` for `path` into a temporary file, unflushed; it takes the path at `flush`.
     * The file is made and written with the asynchronous calls, off the main thread.
     */
    async write(
      path: string,
      bytes: Uint8Array,
      mtimeMs?: number,
      guard?: ChangeGuard
    ): Promise<LocalFile> {
      const target = resolveInRoot(root, path)
      mkdirSync(dirname(target), { recursive: true })
      // The parents now exist; check again so a link raced in between is still refused.
      resolveInRoot(root, path)
      const temporary = join(
        dirname(target),
        `${SYNC_TEMP_PREFIX}${randomBytes(8).toString('hex')}`
      )
      let provisional: LocalFile
      try {
        const handle = await open(temporary, 'wx', 0o644)
        try {
          let written = 0
          while (written < bytes.byteLength)
            written += (await handle.write(bytes, written, bytes.byteLength - written)).bytesWritten
        } finally {
          await handle.close()
        }
        if (mtimeMs !== undefined) await utimes(temporary, new Date(), new Date(mtimeMs))
        provisional = localFile(path, await lstat(temporary, { bigint: true }))
      } catch (error) {
        await rm(temporary, { force: true })
        throw error
      }
      discardPending(path)
      kept.delete(path)
      removals.delete(path)
      guards.delete(path)
      pending.set(path, { temporary, target, provisional, ...(guard ? { guard } : {}) })
      return provisional
    },

    /**
     * Adopts the file at `path` as this step's own: it is flushed with the batch, since its bytes
     * may be those of an earlier step that failed between its renames and its directory flush.
     */
    keep(path: string): LocalFile {
      const file = stat(path)
      if (!file) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      if (!pending.has(path)) kept.add(path)
      return file
    },

    /** Removes the file at `path` when the batch is flushed, after every rename. */
    remove(path: string, expectedMetadata?: string): void {
      resolveInRoot(root, path)
      discardPending(path)
      kept.delete(path)
      guards.delete(path)
      removals.set(path, expectedMetadata)
    },

    /** Removes the file at `path` when the batch is flushed, unless it changed since `guard`. */
    removeUnchanged(path: string, guard: ChangeGuard): void {
      this.remove(path)
      guards.set(path, guard)
    },

    /** Takes back a removal not flushed yet. */
    restore(path: string): void {
      removals.delete(path)
      guards.delete(path)
    },

    /** Conditional removals whose file changed before the flush reached them. */
    skippedRemovals,

    stat,

    /** The hash of the bytes at `path` as this batch will leave them; never holds the loop. */
    hash(path: string): Promise<string> {
      const entry = pending.get(path)
      if (entry) return hashFileAt(entry.temporary)
      if (removals.has(path))
        return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
      return hashFile(root, path)
    },

    /** The bytes at `path` as this batch will leave them, and their hash; never holds the loop. */
    readAndHash(path: string): Promise<{ bytes: Uint8Array; sha256: string }> {
      const entry = pending.get(path)
      if (entry) return readAndHashAt(entry.temporary, statSync(entry.temporary).size)
      if (removals.has(path))
        return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
      const absolute = resolveInRoot(root, path)
      return readAndHashAt(absolute, statSync(absolute).size)
    },

    /** Writes and removals not flushed yet. */
    get size(): number {
      return pending.size + removals.size + kept.size
    },

    /**
     * Makes every write and removal durable, in that order, and answers each written path's final
     * stat. Throws on the first failure, leaving the rest unflushed: `discard` them, and save
     * nothing this batch's writes were recorded in.
     */
    async flush(): Promise<FlushedWrites> {
      const writes = [...pending.entries()]
      const flushed = new Map<string, { file: LocalFile; provisionalMetadata: string }>()
      const directories = new Set<string>()
      const addDirectories = (target: string) => {
        for (let directory = dirname(target); ; directory = dirname(directory)) {
          directories.add(directory)
          if (directory === root || directory.length <= root.length) break
        }
      }
      const adopted = [...kept].map((path) => resolveInRoot(root, path))
      await eachBounded([...writes.map(([, entry]) => entry.temporary), ...adopted], syncFile)
      kept.clear()
      for (const target of adopted) addDirectories(target)
      await eachBounded(writes, async ([path, entry]) => {
        // Checked again at the rename, so a link raced in since the write is still refused.
        resolveInRoot(root, path)
        if (!isUnchanged(path, entry.guard)) {
          discardPending(path)
          return
        }
        await rename(entry.temporary, entry.target)
        pending.delete(path)
        const file = localFile(path, await lstat(entry.target, { bigint: true }))
        flushed.set(path, { file, provisionalMetadata: entry.provisional.metadata })
        addDirectories(entry.target)
      })
      await eachBounded([...directories], syncDirectory)
      if (removals.size > 0) {
        const changed = new Set<string>()
        for (const [path, expectedMetadata] of removals) {
          const target = resolveInRoot(root, path)
          if (!isUnchanged(path, guards.get(path))) {
            removals.delete(path)
            guards.delete(path)
            continue
          }
          guards.delete(path)
          const current = expectedMetadata === undefined ? undefined : statFile(root, path)
          if (
            expectedMetadata !== undefined &&
            (!current || current.metadata !== expectedMetadata)
          ) {
            skippedRemovals.add(path)
            removals.delete(path)
            continue
          }
          if (expectedMetadata === undefined) {
            rmSync(target, { force: true })
          } else {
            // Keep the inode at a discoverable recovery path, even if an editor still has it open.
            // A rename moves whichever inode is actually at the path at that instant.
            const recoveryRoot = join(root, '.adea-sync-recovery')
            try {
              mkdirSync(recoveryRoot, { mode: 0o700 })
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
            }
            if (!lstatSync(recoveryRoot).isDirectory())
              throw new Error('Invalid sync recovery directory')
            const entry = join(recoveryRoot, randomBytes(16).toString('hex'))
            const content = join(entry, 'content')
            mkdirSync(entry, { mode: 0o700 })
            mkdirSync(content, { mode: 0o700 })
            const manifest = join(entry, 'original-path.json')
            writeFileSync(manifest, JSON.stringify({ path }), { mode: 0o600, flag: 'wx' })
            await syncFile(manifest)
            await syncDirectory(content)
            await syncDirectory(entry)
            await syncDirectory(recoveryRoot)
            await syncDirectory(root)
            const saved = join(content, basename(target))
            try {
              renameSync(target, saved)
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
              skippedRemovals.add(path)
              removals.delete(path)
              continue
            }
            await syncDirectory(content)
            await syncDirectory(dirname(target))
            const savedStat = lstatSync(saved, { bigint: true })
            if (!savedStat.isFile())
              throw new Error('Checkpoint recovery entry is not a regular file')
            const savedHandle = await open(saved, 'r')
            try {
              await savedHandle.sync()
            } finally {
              await savedHandle.close()
            }
            const moved = syncFileMetadata(savedStat).split(':').slice(0, 5).join(':')
            if (moved !== expectedMetadata.split(':').slice(0, 5).join(':')) {
              // Relink a raced edit if the original name is still vacant. The recovery link is
              // retained, including for writers that keep an older descriptor open.
              try {
                linkSync(saved, target)
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
              }
              skippedRemovals.add(path)
            }
          }
          removals.delete(path)
          changed.add(dirname(target))
        }
        await eachBounded([...changed], syncDirectory)
      }
      return flushed
    },

    /** Drops what was not flushed: the temporary files go, and nothing is removed. */
    discard(): void {
      for (const path of pending.keys()) discardPending(path)
      removals.clear()
      guards.clear()
      kept.clear()
    },
  }
}

/**
 * Runs `run` over `items`, at most FLUSH_CONCURRENCY at a time. After a failure no new item starts;
 * the ones running finish, and then the first failure is thrown, so nothing is still in flight when
 * the caller discards what is left.
 */
async function eachBounded<T>(items: readonly T[], run: (item: T) => Promise<void>) {
  let next = 0
  let failure: { error: unknown } | undefined
  const worker = async () => {
    while (!failure && next < items.length) {
      const item = items[next++]!
      try {
        await run(item)
      } catch (error) {
        failure ??= { error }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(FLUSH_CONCURRENCY, items.length) }, worker))
  if (failure) throw failure.error
}

async function syncFile(path: string): Promise<void> {
  const handle = await open(path, 'r+')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/** How old an engine temporary file must be before a scan removes it as a crash's leftover. */
export const STALE_TEMPORARY_MS = 60_000

/** Removes the engine temporary files among `paths` (absolute) that are older than a minute. */
export async function removeStaleTemporaries(paths: readonly string[]): Promise<void> {
  const now = Date.now()
  for (const path of paths) {
    try {
      const stat = await lstat(path)
      if (stat.isFile() && now - stat.mtimeMs >= STALE_TEMPORARY_MS) await rm(path, { force: true })
    } catch {
      // Gone already.
    }
  }
}

/** Flushes a directory's entries where the platform allows it; best effort, as for the state file. */
async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === 'win32') return
  let handle
  try {
    handle = await open(directory, 'r')
    await handle.sync()
  } catch {
    // Some filesystems refuse fsync on a directory; the files themselves are flushed.
  } finally {
    await handle?.close()
  }
}
