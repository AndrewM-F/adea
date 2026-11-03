// The synced folder on disk: listing its files, and writing or removing one without a reader ever
// seeing half a file. Links are never followed in either direction, so neither a local link nor a
// remote path can make the engine read or write anything outside the folder.
import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeSync,
  type BigIntStats,
} from 'node:fs'
import { dirname, join } from 'node:path'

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

/** Every regular file under `root`, by relative POSIX path. Links and ignored names are skipped. */
export function scanFolder(root: string): Map<string, LocalFile> {
  const files = new Map<string, LocalFile>()
  const walk = (directory: string, prefix: string) => {
    // Missing/unreadable directories are not empty: abort the complete scan before
    // pushLocal can publish any puts/deletes based on an incomplete listing.
    const entries = readdirSync(directory, { withFileTypes: true })
    for (const entry of entries) {
      if (isIgnoredName(entry.name) || entry.isSymbolicLink()) continue
      const absolute = join(directory, entry.name)
      const path = prefix ? `${prefix}/${entry.name}` : entry.name
      // A name another device could not take as it is (a drive letter, say) stays local.
      if (!syncPathSegments(path)) continue
      if (entry.isDirectory()) walk(absolute, path)
      else if (entry.isFile()) {
        const stat = lstatSync(absolute, { bigint: true })
        if (stat.isFile()) files.set(path, localFile(path, stat))
      }
    }
  }
  walk(root, '')
  return files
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

export function readFile(root: string, path: string): Uint8Array {
  return new Uint8Array(readFileSync(resolveInRoot(root, path)))
}

export function sha256Hex(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`
}

/**
 * Writes `bytes` at `path` through a temporary file in the same directory and a rename, then sets
 * the writer's modification time. Returns what is on disk afterwards.
 */
export function writeFileAtomic(
  root: string,
  path: string,
  bytes: Uint8Array,
  mtimeMs?: number
): LocalFile {
  const target = resolveInRoot(root, path)
  mkdirSync(dirname(target), { recursive: true })
  // The parents now exist; check again so a link raced in between is still refused.
  resolveInRoot(root, path)
  const temporary = join(dirname(target), `${SYNC_TEMP_PREFIX}${randomBytes(8).toString('hex')}`)
  const fd = openSync(temporary, 'wx', 0o644)
  try {
    writeSync(fd, bytes)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  try {
    if (mtimeMs !== undefined) utimesSync(temporary, new Date(), new Date(mtimeMs))
    renameSync(temporary, target)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
  const stat = lstatSync(target, { bigint: true })
  return localFile(path, stat)
}

export function removeFile(root: string, path: string): void {
  rmSync(resolveInRoot(root, path), { force: true })
}
