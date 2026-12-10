// The project folders this machine's Pi host lets researcher children read, read-only (control-plane
// !390; a host without that feature ignores the file). The shell owns the file and rewrites it as
// projects are added or removed. The host rereads each short-lived snapshot at tool-call time.
// Only active folder grants of the current workspace are named.
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomicSync } from '../atomic-file'
import type { DevScope } from '../dev-runtime/authority'
import type { RootBookmarkAuthority } from '../dev-runtime/roots'

export type PiHostWorkspaceFolder = Readonly<{ name: string; path: string }>

/** The host's environment names this file (`PI_HOST_WORKSPACE_FOLDERS_FILE`). */
export function piHostWorkspaceFoldersPath(dataDir: string): string {
  return join(dataDir, 'pi-host-workspace-folders.json')
}

/** How often the shell publishes a fresh grant snapshot while a host runs. */
export const PI_HOST_WORKSPACE_FOLDERS_REFRESH_MS = 5_000
/** The host reads at most this many folders. */
const MAX_FOLDERS = 64

/** A folder name the agent types as a path's first segment: no separators, unique. */
function folderName(label: string, taken: ReadonlySet<string>): string {
  const base =
    [...label.replace(/[\\/]+/g, '-')]
      .filter((character) => character.charCodeAt(0) >= 0x20)
      .join('')
      .trim()
      .slice(0, 100) || 'project'
  const safe = base === '.' || base === '..' ? 'project' : base
  if (!taken.has(safe)) return safe
  for (let index = 2; ; index++) {
    const candidate = `${safe}-${index}`
    if (!taken.has(candidate)) return candidate
  }
}

/** The workspace's active project folders, named for the agent. */
export function piHostWorkspaceFolders(
  roots: Pick<RootBookmarkAuthority, 'list'>,
  scope: DevScope
): PiHostWorkspaceFolder[] {
  const folders: PiHostWorkspaceFolder[] = []
  const names = new Set<string>()
  const paths = new Set<string>()
  let cursor: string | undefined
  do {
    const page = roots.list({ scope, ...(cursor ? { cursor } : {}) })
    for (const entry of page.items) {
      if (entry.state !== 'active' || paths.has(entry.canonicalRoot)) continue
      if (folders.length >= MAX_FOLDERS) return folders
      const name = folderName(entry.label, names)
      names.add(name)
      paths.add(entry.canonicalRoot)
      folders.push({ name, path: entry.canonicalRoot })
    }
    cursor = page.nextCursor
  } while (cursor)
  return folders
}

/**
 * Keeps the folders file current while grants can be verified and removes it on failure or stop.
 * If the file cannot be removed, the host independently expires the old snapshot.
 */
export function createPiHostWorkspaceFoldersKeeper(
  input: Readonly<{
    path: string
    folders: () => readonly PiHostWorkspaceFolder[]
    write?: (path: string, content: string) => void
    remove?: (path: string) => void
    now?: () => number
    setTimer?: (callback: () => void, ms: number) => unknown
    clearTimer?: (timer: unknown) => void
  }>
): { sync(): void; start(): void; stop(): void } {
  const write = input.write ?? ((path, content) => writeFileAtomicSync(path, content, 0o600))
  const remove = input.remove ?? ((path: string) => rmSync(path, { force: true }))
  const now = input.now ?? Date.now
  const setTimer =
    input.setTimer ??
    ((callback, ms) => {
      const timer = setInterval(callback, ms)
      timer.unref?.()
      return timer
    })
  const clearTimer =
    input.clearTimer ?? ((timer) => clearInterval(timer as ReturnType<typeof setInterval>))
  let written: string | undefined
  let timer: unknown
  const invalidate = () => {
    written = undefined
    try {
      remove(input.path)
    } catch {
      // The host expires the old lease even if cleanup is unavailable.
    }
  }
  const sync = () => {
    try {
      const folders = input.folders().map(({ name, path }) => ({ name, path }))
      if (folders.length === 0) {
        invalidate()
        return
      }
      const content = `${JSON.stringify({
        schemaVersion: 'pi-host-workspace-folders/v2',
        issuedAtMs: now(),
        folders,
      })}\n`
      if (content === written) return
      write(input.path, content)
      written = content
    } catch {
      invalidate()
    }
  }
  return {
    sync,
    start() {
      sync()
      if (timer === undefined) timer = setTimer(sync, PI_HOST_WORKSPACE_FOLDERS_REFRESH_MS)
    },
    stop() {
      if (timer !== undefined) clearTimer(timer)
      timer = undefined
      invalidate()
    },
  }
}
