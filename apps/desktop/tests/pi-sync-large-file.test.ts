// A file a sync step sends is read and hashed without holding the shell: one over 4 MiB is read off
// the main thread and hashed 4 MiB at a time, a turn between slices (folder.ts readAndHash). The
// bytes sent and the hash recorded are the file's, whichever way it was read.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { createHash, randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LARGE_FILE_BYTES, readAndHash } from '../shell/src/pi-device/sync/folder'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function scratch() {
  const base = mkdtempSync(join(tmpdir(), 'pi-sync-large-'))
  directories.push(base)
  return base
}

const sha = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`

describe('reading a file a step sends', () => {
  test('a file over 4 MiB is read off the main thread and hashed with turns between slices', async () => {
    const root = scratch()
    const bytes = randomBytes(LARGE_FILE_BYTES * 2 + 123)
    writeFileSync(join(root, 'big.bin'), bytes)
    const reads = spyOn(fsp, 'readFile')
    const blockingReads = spyOn(fs, 'readFileSync')
    let turns = 0
    let ticking = true
    const tick = () => {
      turns += 1
      if (ticking) setImmediate(tick)
    }
    setImmediate(tick)
    try {
      const read = await readAndHash(root, 'big.bin', bytes.byteLength)
      expect(read.sha256).toBe(sha(bytes))
      expect(Buffer.from(read.bytes).equals(bytes)).toBe(true)
      // Off the main thread: through fs.promises, never a blocking read.
      expect(reads).toHaveBeenCalledTimes(1)
      expect(blockingReads).not.toHaveBeenCalled()
    } finally {
      ticking = false
      reads.mockRestore()
      blockingReads.mockRestore()
    }
    // Each slice after the first lets the loop run. (Whether the read itself spans a turn depends
    // on how fast it completes, so it is not counted: under load it sometimes did not, and this
    // test failed about one run in fifteen.)
    expect(turns).toBeGreaterThanOrEqual(Math.ceil(bytes.byteLength / LARGE_FILE_BYTES) - 1)
  })

  test('a small file is read at once, with the same answer', async () => {
    const root = scratch()
    writeFileSync(join(root, 'small.txt'), 'small')
    const reads = spyOn(fsp, 'readFile')
    try {
      const read = await readAndHash(root, 'small.txt', 5)
      expect(read.sha256).toBe(sha(new TextEncoder().encode('small')))
      expect(reads).not.toHaveBeenCalled()
    } finally {
      reads.mockRestore()
    }
  })
})
