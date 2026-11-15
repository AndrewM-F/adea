import { constants } from 'node:fs'
import { open, stat } from 'node:fs/promises'

/** Frontmatter sits at the top of the file; nothing past this is read. */
const HEAD_BYTES = 8 * 1024

export async function readSkillHead(path: string): Promise<string | undefined> {
  try {
    // Follow normal skill symlinks, but reject devices/directories/FIFOs before opening.
    if (!(await stat(path)).isFile()) return undefined
    // O_NONBLOCK also prevents a FIFO replacement between stat and open from hanging.
    const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      if (!(await handle.stat()).isFile()) return undefined
      const bytes = Buffer.alloc(HEAD_BYTES)
      let offset = 0
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read({
          buffer: bytes,
          offset,
          length: bytes.length - offset,
          position: offset,
        })
        if (bytesRead === 0) break
        offset += bytesRead
      }
      return bytes.subarray(0, offset).toString('utf8')
    } finally {
      await handle.close()
    }
  } catch {
    return undefined
  }
}
