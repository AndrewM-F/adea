// Flushes a folder of saved work to the disk, for before its only other copy is deleted.
import { lstat, open, readdir } from 'node:fs/promises'
import { sep } from 'node:path'

/**
 * Throws when a file could not be flushed. Links have no contents of their own. Paths are bytes: a
 * file's name need not be UTF-8.
 */
export async function flushTree(folder: string | Buffer): Promise<void> {
  const root = Buffer.from(folder as string)
  for (const name of await readdir(root, { encoding: 'buffer' })) {
    const path = Buffer.concat([root, Buffer.from(sep), name])
    const stats = await lstat(path)
    if (stats.isDirectory()) await flushTree(path)
    else if (stats.isFile()) await flush(path)
  }
  // Windows has no flush for a folder.
  if (process.platform !== 'win32') await flush(root)
}

async function flush(path: Buffer): Promise<void> {
  const handle = await open(path, process.platform === 'win32' ? 'r+' : 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}
