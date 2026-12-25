// Small state files the desktop and the CLI keep beside each other (keyrings, content-key
// versions, sync state, device keys). Each one is written in full to a fresh file in the same
// directory, flushed, and renamed over the old one, so a crash or power loss leaves either the old
// file or the new one, never an empty or half-written one.
import { randomBytes } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from 'node:fs'
import { mkdir, open, rename, rm, type FileHandle } from 'node:fs/promises'
import { dirname } from 'node:path'

/**
 * Writes all of `bytes` at the file's position. One call may take only part of them without an
 * error, as when the disk fills up: the next call then takes the rest or throws.
 */
export function writeFullySync(fd: number, bytes: Uint8Array): void {
  let written = 0
  while (written < bytes.byteLength) {
    const count = writeSync(fd, bytes, written, bytes.byteLength - written)
    if (count === 0) throw new Error('the disk accepted no more bytes')
    written += count
  }
}

/** Writes `data` to `path` through a flushed temporary file and a rename. */
export function writeFileDurably(
  path: string,
  data: string | Uint8Array,
  options: Readonly<{ mode?: number; directoryMode?: number }> = {}
): void {
  const directory = dirname(path)
  mkdirSync(directory, { recursive: true, mode: options.directoryMode ?? 0o700 })
  const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`
  const fd = openSync(temporary, 'wx', options.mode ?? 0o600)
  try {
    try {
      writeFullySync(fd, typeof data === 'string' ? Buffer.from(data, 'utf8') : data)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(temporary, path)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
  syncDirectory(directory)
}

/** Flushes a directory entry change (the rename) where the platform allows it; best effort. */
function syncDirectory(directory: string): void {
  if (process.platform === 'win32') return
  let fd: number | undefined
  try {
    fd = openSync(directory, 'r')
    fsyncSync(fd)
  } catch {
    // Some filesystems refuse fsync on a directory; the file itself is already flushed.
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/**
 * `writeFileDurably` with the asynchronous calls: the same temporary file, flush, rename and
 * directory flush, none of them on the calling thread. A crash leaves the old file or the new one.
 */
/** Chunks written per vectored write, below every platform's IOV_MAX. */
const WRITEV_CHUNKS = 512

const encoder = new TextEncoder()

async function writeAll(handle: FileHandle, data: Uint8Array | readonly (string | Uint8Array)[]) {
  const chunks = data instanceof Uint8Array ? [data] : data
  for (let start = 0; start < chunks.length; start += WRITEV_CHUNKS) {
    const group = chunks
      .slice(start, start + WRITEV_CHUNKS)
      .map((chunk) => (typeof chunk === 'string' ? encoder.encode(chunk) : chunk))
    const total = group.reduce((sum, chunk) => sum + chunk.byteLength, 0)
    let written = (await handle.writev(group)).bytesWritten
    if (written === total) continue
    // A short vectored write: the rest goes chunk by chunk from where it stopped.
    for (const chunk of group) {
      if (written >= chunk.byteLength) {
        written -= chunk.byteLength
        continue
      }
      let offset = written
      written = 0
      while (offset < chunk.byteLength)
        offset += (await handle.write(chunk, offset, chunk.byteLength - offset)).bytesWritten
    }
  }
}

export async function writeFileDurablyAsync(
  path: string,
  /**
   * The contents. Chunks are written in order with vectored writes and never joined in memory;
   * text chunks are encoded one group at a time, between the writes.
   */
  data: string | Uint8Array | readonly (string | Uint8Array)[],
  options: Readonly<{ mode?: number; directoryMode?: number }> = {}
): Promise<void> {
  const directory = dirname(path)
  await mkdir(directory, { recursive: true, mode: options.directoryMode ?? 0o700 })
  const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`
  const handle = await open(temporary, 'wx', options.mode ?? 0o600)
  try {
    try {
      await writeAll(handle, typeof data === 'string' ? [Buffer.from(data, 'utf8')] : data)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
  if (process.platform === 'win32') return
  try {
    const directoryHandle = await open(directory, 'r')
    try {
      await directoryHandle.sync()
    } finally {
      await directoryHandle.close()
    }
  } catch {
    // Some filesystems refuse fsync on a directory; the file itself is already flushed.
  }
}
