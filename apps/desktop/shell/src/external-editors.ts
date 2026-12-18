// The code editors Adea can hand a folder or file to (Settings › Account & app › Default editor,
// and the "Open in <editor>" item on a worktree). A macOS app is found by its bundle in
// `/Applications` or the person's `~/Applications`; the hand-off is the fixed argv
// `open -a <bundle> <path>`, with no shell and no interpolation. The renderer names an editor by id
// and never a path to run, so an id outside this table cannot reach `open`.
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { appBundleIcon } from './app-bundle-icon'
import { installedLinuxEditors, type LinuxLookup } from './linux-apps'

export type ExternalEditor = Readonly<{ id: string; label: string; icon?: string }>

/**
 * One row per editor, in the order they are offered. `apps` lists every bundle name the editor
 * ships under (a stable build first, then its preview and edition builds), so one install of any
 * of them counts.
 */
const TABLE: readonly Readonly<{ id: string; label: string; apps: readonly string[] }>[] = [
  {
    id: 'vscode',
    label: 'Visual Studio Code',
    apps: ['Visual Studio Code.app', 'Visual Studio Code - Insiders.app', 'VSCodium.app'],
  },
  { id: 'cursor', label: 'Cursor', apps: ['Cursor.app'] },
  { id: 'windsurf', label: 'Windsurf', apps: ['Windsurf.app', 'Windsurf - Next.app'] },
  { id: 'zed', label: 'Zed', apps: ['Zed.app', 'Zed Preview.app', 'Zed Nightly.app'] },
  { id: 'antigravity', label: 'Antigravity', apps: ['Antigravity.app'] },
  { id: 'kiro', label: 'Kiro', apps: ['Kiro.app'] },
  { id: 'trae', label: 'Trae', apps: ['Trae.app'] },
  {
    id: 'intellij',
    label: 'IntelliJ IDEA',
    apps: ['IntelliJ IDEA.app', 'IntelliJ IDEA Ultimate.app', 'IntelliJ IDEA CE.app'],
  },
  { id: 'webstorm', label: 'WebStorm', apps: ['WebStorm.app'] },
  {
    id: 'pycharm',
    label: 'PyCharm',
    apps: ['PyCharm.app', 'PyCharm Professional Edition.app', 'PyCharm CE.app'],
  },
  { id: 'goland', label: 'GoLand', apps: ['GoLand.app'] },
  { id: 'rustrover', label: 'RustRover', apps: ['RustRover.app'] },
  { id: 'clion', label: 'CLion', apps: ['CLion.app'] },
  { id: 'phpstorm', label: 'PhpStorm', apps: ['PhpStorm.app'] },
  { id: 'rubymine', label: 'RubyMine', apps: ['RubyMine.app'] },
  { id: 'rider', label: 'Rider', apps: ['Rider.app'] },
  { id: 'fleet', label: 'Fleet', apps: ['Fleet.app'] },
  { id: 'android-studio', label: 'Android Studio', apps: ['Android Studio.app'] },
  { id: 'xcode', label: 'Xcode', apps: ['Xcode.app', 'Xcode-beta.app'] },
  { id: 'sublime', label: 'Sublime Text', apps: ['Sublime Text.app'] },
  { id: 'nova', label: 'Nova', apps: ['Nova.app'] },
  { id: 'bbedit', label: 'BBEdit', apps: ['BBEdit.app'] },
  { id: 'textmate', label: 'TextMate', apps: ['TextMate.app'] },
  { id: 'cot', label: 'CotEditor', apps: ['CotEditor.app'] },
  { id: 'macvim', label: 'MacVim', apps: ['MacVim.app'] },
  { id: 'neovide', label: 'Neovide', apps: ['Neovide.app'] },
  { id: 'emacs', label: 'Emacs', apps: ['Emacs.app'] },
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
      // Where the JetBrains Toolbox app keeps the IDEs it installs.
      join(homedir(), 'Applications', 'JetBrains Toolbox'),
    ]
  )
}

/** The absolute `.app` path for an installed editor id, or undefined. */
export function externalEditorBundle(id: string, options: Lookup = {}): string | undefined {
  if ((options.platform ?? process.platform) !== 'darwin') return undefined
  const entry = TABLE.find((candidate) => candidate.id === id)
  if (!entry) return undefined
  const exists = options.exists ?? existsSync
  const roots = lookupRoots(options)
  // The table's order of names wins over the folder: a stable build anywhere beats a preview.
  return entry.apps
    .flatMap((app) => roots.map((root) => join(root, app)))
    .find((path) => exists(path))
}

/**
 * The editors installed on this machine, in the table's order. On Linux they are found on PATH or
 * by their desktop entries (linux-apps.ts).
 */
export function installedExternalEditors(
  options: Lookup & LinuxLookup = {}
): readonly ExternalEditor[] {
  if ((options.platform ?? process.platform) === 'linux') return installedLinuxEditors(options)
  return TABLE.flatMap(({ id, label }) => {
    const bundle = externalEditorBundle(id, options)
    if (bundle === undefined) return []
    const icon = appBundleIcon(bundle)
    return [icon ? { id, label, icon } : { id, label }]
  })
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
