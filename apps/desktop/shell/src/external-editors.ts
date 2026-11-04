// The code editors Adea can hand a folder or file to (Settings › Account & app › Default editor,
// and the "Open in <editor>" item on a worktree). A macOS app is found by its bundle in
// `/Applications` or the person's `~/Applications`; the hand-off is the fixed argv
// `open -a <bundle> <path>`, with no shell and no interpolation. The renderer names an editor by id
// and never a path to run, so an id outside this table cannot reach `open`.
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type ExternalEditor = Readonly<{ id: string; label: string }>

const TABLE: readonly Readonly<{ id: string; label: string; app: string }>[] = [
  { id: 'vscode', label: 'Visual Studio Code', app: 'Visual Studio Code.app' },
  { id: 'cursor', label: 'Cursor', app: 'Cursor.app' },
  { id: 'windsurf', label: 'Windsurf', app: 'Windsurf.app' },
  { id: 'zed', label: 'Zed', app: 'Zed.app' },
  { id: 'sublime', label: 'Sublime Text', app: 'Sublime Text.app' },
  { id: 'xcode', label: 'Xcode', app: 'Xcode.app' },
  { id: 'nova', label: 'Nova', app: 'Nova.app' },
  { id: 'bbedit', label: 'BBEdit', app: 'BBEdit.app' },
]

type Lookup = Readonly<{
  platform?: string
  roots?: readonly string[]
  exists?: (path: string) => boolean
}>

function lookupRoots(options: Lookup): readonly string[] {
  return options.roots ?? ['/Applications', join(homedir(), 'Applications')]
}

/** The absolute `.app` path for an installed editor id, or undefined. */
export function externalEditorBundle(id: string, options: Lookup = {}): string | undefined {
  if ((options.platform ?? process.platform) !== 'darwin') return undefined
  const entry = TABLE.find((candidate) => candidate.id === id)
  if (!entry) return undefined
  const exists = options.exists ?? existsSync
  return lookupRoots(options)
    .map((root) => join(root, entry.app))
    .find((path) => exists(path))
}

/** The editors installed on this machine, in the table's order. */
export function installedExternalEditors(options: Lookup = {}): readonly ExternalEditor[] {
  return TABLE.filter((entry) => externalEditorBundle(entry.id, options) !== undefined).map(
    ({ id, label }) => ({ id, label })
  )
}

/** The fixed argv that opens `target` in an installed editor. */
export function openInEditorArgv(bundle: string, target: string): readonly string[] {
  return ['open', '-a', bundle, target]
}

/** More per-file-type choices than anyone sets by hand; the cap keeps the stored file small. */
export const MAX_FILE_OPENERS = 64

/**
 * A file type as the person types it: `.TS`, `ts` and ` ts ` all mean `ts`. Anything that is not a
 * short run of letters, digits, `+`, `-` or `_` is refused.
 */
export function normalizeFileExtension(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const extension = value.trim().replace(/^\./, '').toLowerCase()
  return /^[a-z0-9][a-z0-9+_-]{0,15}$/.test(extension) ? extension : undefined
}
