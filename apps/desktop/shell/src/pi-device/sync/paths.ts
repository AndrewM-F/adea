// Paths inside the synced folder. Every path the engine stores or receives is relative and POSIX
// (`a/b.txt`) whatever the platform, and is checked before it touches the disk: a remote entry is
// sealed and signed by an approved key, but a malicious approved key must still never write
// outside the folder or through a link, so remote paths get the same checks as local ones.
import { lstatSync } from 'node:fs'
import { basename, extname, join, sep } from 'node:path'

/** The prefix of the engine's own temporary files, which the scan never syncs. */
export const SYNC_TEMP_PREFIX = '.adea-sync-'

export class PiSyncPathError extends Error {
  constructor(readonly code: 'SYNC_PATH_INVALID' | 'SYNC_PATH_LINK' | 'SYNC_PATH_NOT_FILE') {
    super(code)
    this.name = 'PiSyncPathError'
  }
}

/** Files that are machine noise or half-written, never content worth syncing. */
export function isIgnoredName(name: string): boolean {
  return (
    name === '.DS_Store' ||
    name === 'Thumbs.db' ||
    name.startsWith(SYNC_TEMP_PREFIX) ||
    name.startsWith('~$') ||
    name.startsWith('.~lock.') ||
    name.endsWith('~') ||
    /\.(?:tmp|temp|swp|swx|part|crdownload)$/i.test(name)
  )
}

/** The segments of a relative POSIX path, or undefined when it is not one the engine accepts. */
export function syncPathSegments(path: unknown): string[] | undefined {
  if (typeof path !== 'string' || path.length === 0 || path.length > 1024) return undefined
  // Absolute, Windows-style, drive-lettered or NUL-carrying paths are never relative.
  if (path.startsWith('/') || path.includes('\\') || path.includes('\u0000')) return undefined
  if (/^[A-Za-z]:(?:\/|$)/.test(path)) return undefined
  const segments = path.split('/')
  if (segments.some((part) => part === '' || part === '.' || part === '..' || isIgnoredName(part)))
    return undefined
  return segments
}

/**
 * The absolute file for a relative path inside `root` (already a real path). Throws when the path
 * is malformed, leaves the root, or passes through a symbolic link or a non-directory, and when
 * the target exists as anything other than a regular file.
 */
export function resolveInRoot(root: string, path: string): string {
  const segments = syncPathSegments(path)
  if (!segments) throw new PiSyncPathError('SYNC_PATH_INVALID')
  const target = join(root, ...segments)
  if (!target.startsWith(root.endsWith(sep) ? root : `${root}${sep}`))
    throw new PiSyncPathError('SYNC_PATH_INVALID')
  let current = root
  for (const [index, segment] of segments.entries()) {
    current = join(current, segment)
    let stat
    try {
      stat = lstatSync(current)
    } catch {
      // Nothing exists from here down, so nothing below can be a link.
      return target
    }
    if (stat.isSymbolicLink()) throw new PiSyncPathError('SYNC_PATH_LINK')
    const last = index === segments.length - 1
    if (last ? !stat.isFile() : !stat.isDirectory()) throw new PiSyncPathError('SYNC_PATH_NOT_FILE')
  }
  return target
}

/**
 * Where a losing concurrent version is kept: `name (conflict <key>).ext` beside the winner, named
 * by the short id of the key that wrote it so every device picks the same name.
 */
export function conflictPath(path: string, authorKeyId: string, attempt = 1): string {
  const slash = path.lastIndexOf('/')
  const directory = slash === -1 ? '' : path.slice(0, slash + 1)
  const name = basename(path)
  const extension = name.startsWith('.') && extname(name) === name ? '' : extname(name)
  const stem = extension ? name.slice(0, -extension.length) : name
  const short = authorKeyId.replace(/^[a-z]+_/, '').slice(0, 8)
  const suffix = attempt > 1 ? ` ${attempt}` : ''
  return `${directory}${stem} (conflict ${short}${suffix})${extension}`
}
