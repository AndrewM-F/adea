// The terminal apps Adea can open a worktree folder in (Settings › Account & app › Default terminal
// app, and the "Open in <terminal>" item on a worktree). Only apps that open a window at the folder
// they are handed through `open -a <bundle> <folder>` are listed, so the choice never lands in the
// wrong directory. A macOS app is found by its bundle in the applications folders; the hand-off is
// the fixed argv `open -a <bundle> <path>`, with no shell and no interpolation. The renderer names a
// terminal by id and never a path to run, so an id outside this table cannot reach `open`.
import { existsSync, lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { appBundleIcon } from './app-bundle-icon'
import { installedLinuxTerminals, type LinuxLookup } from './linux-apps'

export type ExternalTerminal = Readonly<{ id: string; label: string; icon?: string }>

const TABLE: readonly Readonly<{ id: string; label: string; app: string }>[] = [
  { id: 'terminal', label: 'Terminal', app: 'Terminal.app' },
  { id: 'iterm', label: 'iTerm2', app: 'iTerm.app' },
  { id: 'ghostty', label: 'Ghostty', app: 'Ghostty.app' },
  { id: 'warp', label: 'Warp', app: 'Warp.app' },
]

type Lookup = Readonly<{
  platform?: string
  roots?: readonly string[]
  exists?: (path: string) => boolean
}>

function lookupRoots(options: Lookup): readonly string[] {
  return (
    options.roots ?? [
      '/Applications',
      join(homedir(), 'Applications'),
      // Apple's own Terminal lives with the system utilities.
      '/System/Applications/Utilities',
      '/Applications/Utilities',
    ]
  )
}

/** The absolute `.app` path for an installed terminal id, or undefined. */
export function externalTerminalBundle(id: string, options: Lookup = {}): string | undefined {
  if ((options.platform ?? process.platform) !== 'darwin') return undefined
  const entry = TABLE.find((candidate) => candidate.id === id)
  if (!entry) return undefined
  const exists = options.exists ?? existsSync
  return lookupRoots(options)
    .map((root) => join(root, entry.app))
    .find((path) => exists(path))
}

/**
 * The terminals installed on this machine, in the table's order. On Linux they are found on PATH
 * or by their desktop entries (linux-apps.ts).
 */
export function installedExternalTerminals(
  options: Lookup & LinuxLookup = {}
): readonly ExternalTerminal[] {
  if ((options.platform ?? process.platform) === 'linux') return installedLinuxTerminals(options)
  return TABLE.flatMap(({ id, label }) => {
    const bundle = externalTerminalBundle(id, options)
    if (bundle === undefined) return []
    const icon = appBundleIcon(bundle)
    return [icon ? { id, label, icon } : { id, label }]
  })
}

/** The folder a terminal opens at: the path itself, or the folder a file is in. */
export function terminalFolderOf(path: string): string {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ? path : dirname(path)
}

/** The fixed argv that opens a macOS terminal at `target`'s folder, never at a file. */
export function openInTerminalArgv(bundle: string, target: string): readonly string[] {
  return ['open', '-a', bundle, terminalFolderOf(target)]
}
