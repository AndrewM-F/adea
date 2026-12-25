/*
 * What the editor needs for a file on a paired machine only: the watch of its checkout, and where the
 * file went when it is no longer at its path. A rename on another machine arrives here only as
 * "something changed there", so the file is looked for: the same object on the disk, under a new name
 * or in a renamed folder. One moved into another folder is not found.
 */
import type { FileEntry, FileIdentity } from '@adea-ai/types/dev-runtime'

export { watchPeerWorktree } from '../files/peer-worktree-watch'

/** Renamed folders looked into, each one a round trip to the other machine. */
const FOLDERS_MAX = 100

export type FileLookup = Readonly<{
  /** Undefined when nothing is at the path. */
  stat(relativePath: string): Promise<FileIdentity | undefined>
  /** The entries of a folder; `''` is the project folder. Undefined when it is not there. */
  list(folder: string): Promise<readonly FileEntry[] | undefined>
}>

/** A rename changes none of these; an inode used again for another file differs in the times. */
function sameFile(one: FileIdentity | undefined, other: FileIdentity): boolean {
  return (
    one !== undefined &&
    one.inode !== undefined &&
    one.inode === other.inode &&
    one.device === other.device &&
    one.birthtimeNs === other.birthtimeNs &&
    one.mtimeNs === other.mtimeNs &&
    one.size === other.size
  )
}

export async function movedFilePath(
  files: FileLookup,
  relativePath: string,
  identity: FileIdentity
): Promise<string | undefined> {
  const segments = relativePath.split('/')
  for (let depth = segments.length - 1; depth >= 0; depth -= 1) {
    const entries = await files.list(segments.slice(0, depth).join('/'))
    if (!entries) continue
    const rest = segments.slice(depth + 1)
    if (rest.length === 0)
      return entries.find((entry) => entry.kind === 'file' && sameFile(entry.identity, identity))
        ?.path.relativePath
    const folders = entries.filter((entry) => entry.kind === 'directory').slice(0, FOLDERS_MAX)
    for (const folder of folders) {
      const path = [folder.path.relativePath, ...rest].join('/')
      if (sameFile(await files.stat(path), identity)) return path
    }
    return undefined
  }
  return undefined
}
