import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, linkSync, openSync, renameSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { writeFullySync } from './durable-file'

function removeQuietly(path: string): void {
  try {
    unlinkSync(path)
  } catch {
    // The caller's original error, if any, is what matters.
  }
}

function fsyncDirectory(directory: string): void {
  let fd: number | undefined
  try {
    fd = openSync(directory, 'r')
    fsyncSync(fd)
  } catch {
    // Directory fsync is a durability nicety (unsupported on some platforms).
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** Write `content` to an owner-only temporary file beside `path` and fsync it. */
function writeTemporary(path: string, content: string | Uint8Array, mode: number): string {
  const temporary = join(dirname(path), `.adea-tmp-${randomUUID()}`)
  const fd = openSync(temporary, 'wx', mode)
  try {
    writeFullySync(fd, typeof content === 'string' ? Buffer.from(content, 'utf8') : content)
    fsyncSync(fd)
  } catch (error) {
    closeSync(fd)
    removeQuietly(temporary)
    throw error
  }
  closeSync(fd)
  return temporary
}

/**
 * Replace `path` atomically: a crash leaves either the previous file or the new
 * one, never a truncated mix (temporary file, fsync, rename, directory fsync).
 */
export function writeFileAtomicSync(
  path: string,
  content: string | Uint8Array,
  mode = 0o600
): void {
  prepareFileAtomicSync(path, content, mode).replace()
}

/**
 * The first half of `writeFileAtomicSync`: `content` is on the disk under a temporary name, so
 * `replace` needs no more room. One of `replace` and `discard` must be called.
 */
export function prepareFileAtomicSync(path: string, content: string | Uint8Array, mode = 0o600) {
  const temporary = writeTemporary(path, content, mode)
  return {
    replace() {
      try {
        renameSync(temporary, path)
      } catch (error) {
        removeQuietly(temporary)
        throw error
      }
      fsyncDirectory(dirname(path))
    },
    discard: () => removeQuietly(temporary),
  }
}

/**
 * Create `path` atomically, refusing an existing file (EEXIST) like the `wx`
 * flag: the complete file is hard-linked into place, then the temporary name
 * is removed.
 */
export function createFileAtomicSync(
  path: string,
  content: string | Uint8Array,
  mode = 0o600
): void {
  const temporary = writeTemporary(path, content, mode)
  try {
    linkSync(temporary, path)
  } finally {
    removeQuietly(temporary)
  }
  fsyncDirectory(dirname(path))
}
