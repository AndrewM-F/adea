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
} from 'node:fs'
import { dirname, join } from 'node:path'

import { isIgnoredName, resolveInRoot, syncPathSegments, SYNC_TEMP_PREFIX } from './paths'

export type LocalFile = Readonly<{ path: string; size: number; mtimeMs: number }>

/** Every regular file under `root`, by relative POSIX path. Links and ignored names are skipped. */
export function scanFolder(root: string): Map<string, LocalFile> {
  const files = new Map<string, LocalFile>()
  const walk = (directory: string, prefix: string) => {
    let entries
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (isIgnoredName(entry.name) || entry.isSymbolicLink()) continue
      const absolute = join(directory, entry.name)
      const path = prefix ? `${prefix}/${entry.name}` : entry.name
      // A name another device could not take as it is (a drive letter, say) stays local.
      if (!syncPathSegments(path)) continue
      if (entry.isDirectory()) walk(absolute, path)
      else if (entry.isFile()) {
        const stat = lstatSync(absolute)
        files.set(path, { path, size: stat.size, mtimeMs: stat.mtimeMs })
      }
    }
  }
  walk(root, '')
  return files
}

/** The file's size and modification time, or undefined when no regular file is there. */
export function statFile(root: string, path: string): LocalFile | undefined {
  try {
    const stat = lstatSync(resolveInRoot(root, path))
    return stat.isFile() ? { path, size: stat.size, mtimeMs: stat.mtimeMs } : undefined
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
  const stat = lstatSync(target)
  return { path, size: stat.size, mtimeMs: stat.mtimeMs }
}

export function removeFile(root: string, path: string): void {
  rmSync(resolveInRoot(root, path), { force: true })
}
