// An append-only JSON Lines journal with atomic compaction, for a store whose writes are small
// additions to a large state (the runtime session event log: one streamed delta at a time against
// up to 5,000 retained events).
//
// File layout: one header line (`{"format":…,"version":…}`), then one JSON value per line. Every
// write either appends exactly one line, written before it returns, or replaces the whole file
// through a temporary file in the same directory, fsync, rename and a directory fsync. An append
// also fsyncs unless its caller marks it non-durable. The next durable append flushes every line
// before it, so a non-durable line can be lost only to a power loss or kernel crash before that
// append; a process crash loses nothing, because the write has already reached the kernel.
//
// Recovery:
// - A trailing segment without its newline is a torn write (a crash or a full disk mid-append). It is
//   ignored on read and cut off before the next append, so the line before it stays the last one.
// - A complete line that is not JSON, a value `decode` refuses or a missing header is corruption:
//   the file is retained under `.corrupt-<time>` and the read fails closed (`corrupt_state`), as the
//   whole-file stores do. A header version this build does not know is refused as
//   `unsupported_version` and the file stays where it is, for the build that wrote it.
// - With `skipDamagedLines` a line that cannot be read is passed over instead and the others are
//   served. It stays in the file until a compaction, which keeps the whole file under
//   `.corrupt-<time>` first.
// - A compaction that died before its rename leaves only a temporary file, which no read looks at;
//   the next compaction removes temporaries older than a minute.
//
// Files and their directory are owner-only (0600 / 0700) and a link in the file's place is refused.
import {
  chmodSync,
  closeSync,
  copyFileSync,
  fdatasyncSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { randomBytes } from 'node:crypto'
import { basename, dirname, join } from 'node:path'

import { DevAuthorityError } from './authority'

/** How many bytes before the known end are compared to tell an append from an in-place rewrite. */
const GUARD_BYTES = 256
/** A compaction temporary older than this was left by a crash, not by a compaction in progress. */
const STALE_TEMPORARY_MS = 60_000
/** A write handle unused this long is closed, so a journal nobody holds any more keeps no file open. */
const IDLE_HANDLE_MS = 1_000

export type JournalRead<L> =
  /** The file is as this journal last read or wrote it. */
  | Readonly<{ kind: 'unchanged' }>
  /** No journal file exists. */
  | Readonly<{ kind: 'missing' }>
  /** The whole file, header excluded: replace what is held. */
  | Readonly<{
      kind: 'reload'
      lines: readonly L[]
      bytes: readonly number[]
      /** Damaged lines were passed over (`skipDamagedLines`). */
      skipped: boolean
    }>
  /** Only the lines another writer appended since the last read: apply them in order. */
  | Readonly<{ kind: 'tail'; lines: readonly L[]; bytes: readonly number[] }>

type Known = {
  dev: bigint
  ino: bigint
  /** The file's size when last seen, torn tail included. */
  size: bigint
  mtimeNs: bigint
  /** The end of the last complete line: where the next append goes. */
  end: number
  /** The bytes just before `end`, to recognise a pure append by another writer. */
  guard: Buffer
}

export function createJsonlJournal<L>(options: {
  file: string
  /** The header's `format` tag; a file with another tag is corrupt. */
  format: string
  version: number
  /** Names the store in errors. */
  label: string
  /** Checks one parsed line; throwing marks the file corrupt. */
  decode: (value: unknown) => L
  /** Serve the lines that can be read when others cannot (history, never decisions or audit). */
  skipDamagedLines?: boolean
  /**
   * Keep the write handle between appends. Not on Windows, where an open handle can stop another
   * journal of the same file from renaming its compaction over it.
   */
  keepWriteHandle?: boolean
}) {
  const { file, format, version, label } = options
  const keepWriteHandle = options.keepWriteHandle ?? process.platform !== 'win32'
  const directory = dirname(file)
  const header = JSON.stringify({ format, version })
  let known: Known | undefined
  /** The file holds lines that were passed over. */
  let skipped = false
  /** A write handle kept for successive appends while it still refers to the known file. */
  let writeHandle: { fd: number; dev: bigint; ino: bigint } | undefined
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let usedSinceTimer = false

  function ensureDirectory(): void {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    chmodSync(directory, 0o700)
  }

  function ensureRegularFile(): void {
    const stats = lstatSync(file, { throwIfNoEntry: false })
    if (!stats) return
    if (stats.isSymbolicLink() || !stats.isFile())
      throw new DevAuthorityError('corrupt_state', `${label} store is not a regular file`)
    if ((stats.mode & 0o777) !== 0o600) chmodSync(file, 0o600)
  }

  function closeWriteHandle(): void {
    clearTimeout(idleTimer)
    idleTimer = undefined
    if (!writeHandle) return
    const fd = writeHandle.fd
    writeHandle = undefined
    try {
      closeSync(fd)
    } catch {
      // Already closed, or the descriptor is no longer usable; the next append opens the path.
    }
  }

  /** Closes the kept handle once no append has used it for a while; a busy one costs no new timer. */
  function closeWhenIdle(): void {
    usedSinceTimer = true
    if (idleTimer) return
    const arm = () => {
      usedSinceTimer = false
      idleTimer = setTimeout(() => {
        if (usedSinceTimer) arm()
        else closeWriteHandle()
      }, IDLE_HANDLE_MS)
      idleTimer.unref?.()
    }
    arm()
  }

  /** Closes a kept handle once the file at its path is a different inode (rewritten elsewhere). */
  function syncWriteHandle(stats: { dev: bigint; ino: bigint }): void {
    if (writeHandle && (writeHandle.dev !== stats.dev || writeHandle.ino !== stats.ino))
      closeWriteHandle()
  }

  /** The write handle for `from`'s file, reusing the open descriptor when it still matches. */
  function writeHandleFor(from: Known): number {
    if (writeHandle && writeHandle.dev === from.dev && writeHandle.ino === from.ino)
      return writeHandle.fd
    closeWriteHandle()
    const fd = openSync(file, 'r+')
    writeHandle = { fd, dev: from.dev, ino: from.ino }
    return fd
  }

  function syncDirectory(): void {
    try {
      const handle = openSync(directory, 'r')
      try {
        fsyncSync(handle)
      } finally {
        closeSync(handle)
      }
    } catch {
      // Directory fsync is unsupported on some platforms; the file fsync still bounds the loss
      // window to the rename itself.
    }
  }

  function retain(): never {
    known = undefined
    closeWriteHandle()
    try {
      renameSync(file, `${file}.corrupt-${Date.now()}`)
      syncDirectory()
    } catch {
      // Best-effort retention; the read still refuses below.
    }
    throw new DevAuthorityError(
      'corrupt_state',
      `${label} store was retained unread (corrupt_state)`
    )
  }

  function refuseVersion(): never {
    known = undefined
    closeWriteHandle()
    throw new DevAuthorityError(
      'unsupported_version',
      `${label} was saved by another version of Adea; update Adea to use it (unsupported_version)`
    )
  }

  /** Parses the complete lines of `text`; `withHeader` when it starts at the file's beginning. */
  function parse(
    text: string,
    withHeader: boolean
  ): { lines: L[]; bytes: number[] } | 'unsupported' | 'corrupt' {
    const raw = text.split('\n')
    // The text ends at a newline, so the last piece is empty.
    raw.pop()
    let start = 0
    if (withHeader) {
      let parsed: unknown
      try {
        parsed = JSON.parse(raw[0] ?? '')
      } catch {
        return 'corrupt'
      }
      const candidate = parsed as { format?: unknown; version?: unknown } | null
      if (!candidate || typeof candidate !== 'object' || candidate.format !== format)
        return 'corrupt'
      if (candidate.version !== version) return 'unsupported'
      start = 1
    }
    const lines: L[] = []
    const bytes: number[] = []
    for (let index = start; index < raw.length; index += 1) {
      const line = raw[index]!
      try {
        lines.push(options.decode(JSON.parse(line)))
      } catch {
        if (!options.skipDamagedLines) return 'corrupt'
        skipped = true
        continue
      }
      // Lines are ASCII in practice (JSON.stringify output of ASCII-safe records); the length
      // only sizes compaction, so a multi-byte character merely undercounts.
      bytes.push(line.length + 1)
    }
    return { lines, bytes }
  }

  function remember(
    stats: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint },
    end: number,
    guard: Buffer
  ) {
    known = { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeNs: stats.mtimeNs, end, guard }
  }

  function guardOf(buffer: Buffer, end: number): Buffer {
    return Buffer.from(buffer.subarray(Math.max(0, end - GUARD_BYTES), end))
  }

  /** Reads what changed since the last read or write. */
  function refresh(): JournalRead<L> {
    const stats = statSync(file, { bigint: true, throwIfNoEntry: false })
    if (!stats) {
      known = undefined
      closeWriteHandle()
      return { kind: 'missing' }
    }
    if (
      known &&
      stats.dev === known.dev &&
      stats.ino === known.ino &&
      stats.size === known.size &&
      stats.mtimeNs === known.mtimeNs
    )
      return { kind: 'unchanged' }
    if (known && stats.dev === known.dev && stats.ino === known.ino && stats.size > known.end) {
      const tail = readTail(known, Number(stats.size))
      if (tail) return tail
    }
    return reload()
  }

  /**
   * The lines another writer appended after `from.end`, when the bytes before it are still the ones
   * this journal saw (a rewrite in place falls back to a full read).
   */
  function readTail(from: Known, size: number): JournalRead<L> | undefined {
    const guardStart = from.end - from.guard.length
    const buffer = Buffer.allocUnsafe(size - guardStart)
    const handle = openSync(file, 'r')
    let read = 0
    let stats
    try {
      while (read < buffer.length) {
        const count = readSync(handle, buffer, read, buffer.length - read, guardStart + read)
        if (count === 0) break
        read += count
      }
      stats = fstatSync(handle, { bigint: true })
    } finally {
      closeSync(handle)
    }
    syncWriteHandle(stats)
    // An append or replacement during the read can make the final stat describe different bytes.
    if (
      stats.dev !== from.dev ||
      stats.ino !== from.ino ||
      stats.size !== BigInt(size) ||
      read !== buffer.length ||
      !buffer.subarray(0, from.guard.length).equals(from.guard)
    )
      return undefined
    const appended = buffer.subarray(from.guard.length)
    const lastNewline = appended.lastIndexOf(0x0a)
    if (lastNewline === -1) {
      // Only a torn piece was added; nothing complete to apply.
      remember(stats, from.end, from.guard)
      return { kind: 'tail', lines: [], bytes: [] }
    }
    const parsed = parse(appended.toString('utf8', 0, lastNewline + 1), false)
    if (parsed === 'corrupt' || parsed === 'unsupported') retain()
    const end = from.end + lastNewline + 1
    remember(stats, end, guardOf(buffer, from.guard.length + lastNewline + 1))
    return { kind: 'tail', ...parsed }
  }

  function reload(): JournalRead<L> {
    ensureDirectory()
    ensureRegularFile()
    let buffer: Buffer
    let stats
    const handle = openSync(file, 'r')
    try {
      stats = fstatSync(handle, { bigint: true })
      buffer = readFileSync(handle)
    } finally {
      closeSync(handle)
    }
    syncWriteHandle(stats)
    const end = buffer.lastIndexOf(0x0a) + 1
    if (end === 0) retain()
    skipped = false
    const parsed = parse(buffer.toString('utf8', 0, end), true)
    if (skipped) console.error(`[dev-runtime] ${label}: damaged lines were passed over`)
    if (parsed === 'corrupt') retain()
    if (parsed === 'unsupported') refuseVersion()
    remember(stats, end, guardOf(buffer, end))
    return { kind: 'reload', ...parsed, skipped }
  }

  /**
   * Appends one line (without its newline) and writes it before returning, so readers see it. A
   * durable append (the default) also fsyncs. Call `refresh` first and apply what it returned: the
   * append goes after the last complete line, cutting off a torn one.
   */
  function append(line: string, { durable = true }: Readonly<{ durable?: boolean }> = {}): void {
    if (!known) throw new Error(`${label}: append before the journal was read`)
    const from = known
    // Any failure below leaves the file unknown, so the next read starts over from disk.
    known = undefined
    const bytes = Buffer.from(`${line}\n`, 'utf8')
    try {
      const handle = writeHandleFor(from)
      if (from.size !== BigInt(from.end)) ftruncateSync(handle, from.end)
      let written = 0
      while (written < bytes.length)
        written += writeSync(handle, bytes, written, bytes.length - written, from.end + written)
      // The data and the size; the inode's other metadata is not needed to read the line back.
      if (durable) fdatasyncSync(handle)
      const stats = fstatSync(handle, { bigint: true })
      if (writeHandle) {
        writeHandle.dev = stats.dev
        writeHandle.ino = stats.ino
      }
      const guard =
        bytes.length >= GUARD_BYTES
          ? bytes.subarray(bytes.length - GUARD_BYTES)
          : Buffer.concat([from.guard, bytes]).subarray(-GUARD_BYTES)
      const end = from.end + bytes.length
      // A peer may have appended during the sync. Leave the view unknown so its line is reloaded.
      if (stats.size === BigInt(end)) remember(stats, end, Buffer.from(guard))
      if (keepWriteHandle) closeWhenIdle()
      else closeWriteHandle()
    } catch (error) {
      closeWriteHandle()
      throw error
    }
  }

  /** Removes compaction temporaries a crash left behind. */
  function removeStaleTemporaries(prefix: string): void {
    let names: string[]
    try {
      names = readdirSync(directory)
    } catch {
      return
    }
    const now = Date.now()
    for (const name of names) {
      if (!name.startsWith(prefix)) continue
      const path = join(directory, name)
      try {
        const stats = lstatSync(path)
        if (stats.isFile() && now - stats.mtimeMs >= STALE_TEMPORARY_MS) unlinkSync(path)
      } catch {
        // Gone already, or not ours to remove.
      }
    }
  }

  /** Keeps a file with damaged lines whole under another name, before a compaction replaces it. */
  function keepDamagedFile(): void {
    const kept = `${file}.corrupt-${Date.now()}`
    try {
      linkSync(file, kept)
    } catch {
      copyFileSync(file, kept)
    }
  }

  /** Replaces the whole file with `lines` (each without its newline), atomically. */
  function rewrite(lines: readonly string[]): void {
    ensureDirectory()
    ensureRegularFile()
    known = undefined
    closeWriteHandle()
    const prefix = `${basename(file)}.tmp-`
    removeStaleTemporaries(prefix)
    const temporary = join(directory, `${prefix}${process.pid}-${randomBytes(6).toString('hex')}`)
    const text = Buffer.from(`${[header, ...lines].join('\n')}\n`, 'utf8')
    const handle = openSync(temporary, 'wx', 0o600)
    let stats
    try {
      try {
        let written = 0
        while (written < text.length)
          written += writeSync(handle, text, written, text.length - written)
        fsyncSync(handle)
        // Record this file before publishing it: the path can change again after rename.
        stats = fstatSync(handle, { bigint: true })
      } finally {
        closeSync(handle)
      }
      if (skipped) keepDamagedFile()
      renameSync(temporary, file)
      skipped = false
    } catch (error) {
      try {
        unlinkSync(temporary)
      } catch {
        // Already renamed or never made.
      }
      throw error
    }
    // Persist the rename itself so a crash cannot bring back the replaced file.
    syncDirectory()
    remember(stats, text.length, guardOf(text, text.length))
  }

  return Object.freeze({
    refresh,
    append,
    rewrite,
    /** Forgets what was read, so the next `refresh` reads the whole file again. */
    forget(): void {
      known = undefined
      closeWriteHandle()
    },
    /** The size of the file's complete lines as last read or written, header included. */
    size(): number {
      return known?.end ?? 0
    },
  })
}

/** Removes the legacy file once a journal holds its records, and persists the removal. */
export function removeLegacyFile(file: string): void {
  try {
    unlinkSync(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  try {
    const directory = openSync(dirname(file), 'r')
    try {
      fsyncSync(directory)
    } finally {
      closeSync(directory)
    }
  } catch {
    // Directory fsync is unsupported on some platforms; a legacy file that comes back is ignored
    // while the journal exists, and removed again by the next compaction.
  }
}
