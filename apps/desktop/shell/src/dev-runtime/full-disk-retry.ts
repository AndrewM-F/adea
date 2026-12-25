import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { DevAuthorityError } from './authority'

/** Room a start needs for its own stores and their journals. */
const ROOM_BYTES = 4 * 1024 * 1024
/** Starts tried again with room on the disk: one that still fails has another cause. */
const TRIES_MAX = 3

function hasRoom(directory: string): boolean {
  const probe = join(directory, `.room-${process.pid}.tmp`)
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    writeFileSync(probe, Buffer.alloc(ROOM_BYTES), { mode: 0o600 })
    return true
  } catch {
    return false
  } finally {
    rmSync(probe, { force: true })
  }
}

/**
 * Starts the Dev Runtime host again by itself after its stores could not be opened (`unavailable`: a
 * full disk), once the disk takes a file again. Damaged or newer data is never tried again: only a
 * restart after a repair helps there.
 */
export function createFullDiskRetry(
  input: Readonly<{
    directory: string
    compose: () => void
    hasRoom?: (directory: string) => boolean
  }>
) {
  let waiting = false
  let tries = 0
  return {
    /** Notes how the last start of the host ended: the error it failed with, or none. */
    ended(error?: unknown): void {
      waiting = error instanceof DevAuthorityError && error.code === 'unavailable'
      if (!error) tries = 0
    },
    waiting: () => waiting && tries < TRIES_MAX,
    /** Called when the window asks again. Starts the host if there is room now. */
    retry(): void {
      if (!waiting || tries >= TRIES_MAX || !(input.hasRoom ?? hasRoom)(input.directory)) return
      tries += 1
      input.compose()
    },
  }
}
