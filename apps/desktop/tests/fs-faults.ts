// A read that fails once the way a sick disk or a locked file does: the file itself stays whole.
// A folder in the file's place would also refuse the write, and so hide an overwrite.
import { spyOn } from 'bun:test'
import * as fs from 'node:fs'

const real = fs.readFileSync

/** Runs `body` while every read of `path` fails with EIO. */
export async function whileUnreadable<T>(path: string, body: () => T | Promise<T>): Promise<T> {
  const spy = spyOn(fs, 'readFileSync').mockImplementation(((target: unknown, options: unknown) => {
    if (target === path) throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' })
    return real(target as string, options as 'utf8')
  }) as typeof fs.readFileSync)
  try {
    return await body()
  } finally {
    spy.mockRestore()
  }
}
