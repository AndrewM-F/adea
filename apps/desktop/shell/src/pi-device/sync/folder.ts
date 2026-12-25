// A folder read for sync: listing its regular files, and reading and hashing them without holding the
// shell. Links are never followed, so nothing outside the folder is read.
import { createHash } from 'node:crypto'
import { readFileSync, statSync, type BigIntStats } from 'node:fs'
import { lstat, open, readdir, readFile as readFileAsync } from 'node:fs/promises'
import { join } from 'node:path'

import { isIgnoredName, resolveInRoot, syncPathSegments } from './paths'

export type LocalFile = Readonly<{ path: string; size: number; mtimeMs: number; metadata: string }>

/** Local-only identity/change facts; never included in the sync wire payload. */
function syncFileMetadata(stat: BigIntStats): string {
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
export async function scanFolder(root: string): Promise<Map<string, LocalFile>> {
  const files = new Map<string, LocalFile>()
  const directories: Array<readonly [string, string]> = [[root, '']]
  while (directories.length > 0) {
    const [directory, prefix] = directories.pop()!
    // A missing or unreadable directory is not an empty one: the whole scan fails.
    const entries = await readdir(directory, { withFileTypes: true })
    const candidates: Array<readonly [string, string]> = []
    for (const entry of entries) {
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

function sha256Hex(bytes: Uint8Array): string {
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
