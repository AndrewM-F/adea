// Small state files the desktop and the CLI keep beside each other (keyrings, content-key
// versions, sync state, device keys). Each one is written in full to a fresh file in the same
// directory, flushed, and renamed over the old one, so a crash or power loss leaves either the old
// file or the new one, never an empty or half-written one.
import { randomBytes } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'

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
      const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
      let written = 0
      while (written < bytes.byteLength)
        written += writeSync(fd, bytes, written, bytes.byteLength - written)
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
