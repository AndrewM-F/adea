// The editors and terminal apps Adea can hand a folder or file to on Linux (Settings › Account &
// app › Default editor / Default terminal app, and "Open in <app>" on a worktree). An app is found
// without running anything: by its executable on PATH, else by its desktop entry in the XDG
// application folders (`Exec=` naming an executable). Each app has a fixed argv per table row, so
// the hand-off is an executable and its arguments, with no shell and no interpolation; the
// renderer names an app by id and never a path to run, so an id outside the tables cannot launch.
//
// The tables cover what common distributions and desktops ship: Omarchy (Arch, Hyprland) ships
// Alacritty and Ghostty-style terminals and Neovim, GNOME ships GNOME Terminal, KDE Konsole.
import { hostFile } from './flatpak-host'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path'

export type LinuxLaunch = Readonly<{ argv: readonly string[]; cwd?: string }>

export type LinuxLookup = Readonly<{
  platform?: string
  env?: Readonly<Record<string, string | undefined>>
  home?: string
  /** Whether a path is an executable file; the file system's answer unless a test names one. */
  isExecutable?: (path: string) => boolean
  /** A desktop entry's text, or undefined when there is none. */
  readText?: (path: string) => string | undefined
  /** Whether a path is a folder (where a terminal editor opens); the file system's answer. */
  isDirectory?: (path: string) => boolean
}>

type AppSpec = Readonly<{
  id: string
  label: string
  /** Executable names looked up on PATH, the usual one first. */
  binaries: readonly string[]
  /** Desktop entry file names looked up in the XDG application folders. */
  desktop: readonly string[]
}>

type TerminalSpec = AppSpec &
  Readonly<{
    /** Opens a window in `folder`. */
    open: (executable: string, folder: string) => LinuxLaunch
    /** Opens a window in `folder` running `command`. */
    run: (executable: string, folder: string, command: readonly string[]) => LinuxLaunch
  }>

type EditorSpec = AppSpec & Readonly<{ inTerminal?: boolean }>

const TERMINALS: readonly TerminalSpec[] = [
  {
    id: 'ghostty',
    label: 'Ghostty',
    binaries: ['ghostty'],
    desktop: ['com.mitchellh.ghostty.desktop', 'ghostty.desktop'],
    open: (exe, folder) => ({ argv: [exe, `--working-directory=${folder}`] }),
    run: (exe, folder, command) => ({
      argv: [exe, `--working-directory=${folder}`, '-e', ...command],
    }),
  },
  {
    id: 'alacritty',
    label: 'Alacritty',
    binaries: ['alacritty'],
    desktop: ['Alacritty.desktop', 'alacritty.desktop'],
    open: (exe, folder) => ({ argv: [exe, '--working-directory', folder] }),
    run: (exe, folder, command) => ({
      argv: [exe, '--working-directory', folder, '-e', ...command],
    }),
  },
  {
    id: 'kitty',
    label: 'kitty',
    binaries: ['kitty'],
    desktop: ['kitty.desktop'],
    open: (exe, folder) => ({ argv: [exe, '--directory', folder] }),
    run: (exe, folder, command) => ({ argv: [exe, '--directory', folder, ...command] }),
  },
  {
    id: 'foot',
    label: 'foot',
    binaries: ['foot'],
    desktop: ['foot.desktop', 'org.codeberg.dnkl.foot.desktop'],
    open: (exe, folder) => ({ argv: [exe, `--working-directory=${folder}`] }),
    run: (exe, folder, command) => ({ argv: [exe, `--working-directory=${folder}`, ...command] }),
  },
  {
    id: 'wezterm',
    label: 'WezTerm',
    binaries: ['wezterm'],
    desktop: ['org.wezfurlong.wezterm.desktop'],
    open: (exe, folder) => ({ argv: [exe, 'start', '--cwd', folder] }),
    run: (exe, folder, command) => ({ argv: [exe, 'start', '--cwd', folder, '--', ...command] }),
  },
  {
    id: 'gnome-terminal',
    label: 'GNOME Terminal',
    binaries: ['gnome-terminal'],
    desktop: ['org.gnome.Terminal.desktop'],
    open: (exe, folder) => ({ argv: [exe, `--working-directory=${folder}`] }),
    run: (exe, folder, command) => ({
      argv: [exe, `--working-directory=${folder}`, '--', ...command],
    }),
  },
  {
    id: 'konsole',
    label: 'Konsole',
    binaries: ['konsole'],
    desktop: ['org.kde.konsole.desktop'],
    open: (exe, folder) => ({ argv: [exe, '--workdir', folder] }),
    run: (exe, folder, command) => ({ argv: [exe, '--workdir', folder, '-e', ...command] }),
  },
  {
    id: 'xterm',
    label: 'XTerm',
    binaries: ['xterm'],
    desktop: ['xterm.desktop', 'debian-xterm.desktop'],
    // XTerm has no folder option: it starts in the folder it is started from.
    open: (exe, folder) => ({ argv: [exe], cwd: folder }),
    run: (exe, folder, command) => ({ argv: [exe, '-e', ...command], cwd: folder }),
  },
]

const EDITORS: readonly EditorSpec[] = [
  {
    id: 'vscode',
    label: 'Visual Studio Code',
    binaries: ['code', 'code-oss', 'codium', 'code-insiders'],
    desktop: [
      'code.desktop',
      'visual-studio-code.desktop',
      'code-oss.desktop',
      'codium.desktop',
      'vscodium.desktop',
      'code-insiders.desktop',
    ],
  },
  { id: 'cursor', label: 'Cursor', binaries: ['cursor'], desktop: ['cursor.desktop'] },
  { id: 'windsurf', label: 'Windsurf', binaries: ['windsurf'], desktop: ['windsurf.desktop'] },
  // Arch packages Zed's command as `zeditor`; the upstream install names it `zed`.
  { id: 'zed', label: 'Zed', binaries: ['zed', 'zeditor'], desktop: ['dev.zed.Zed.desktop'] },
  {
    id: 'sublime',
    label: 'Sublime Text',
    binaries: ['subl', 'sublime_text'],
    desktop: ['sublime_text.desktop'],
  },
  // A terminal editor opens in the first terminal app found here.
  {
    id: 'neovim',
    label: 'Neovim',
    binaries: ['nvim'],
    desktop: ['nvim.desktop'],
    inTerminal: true,
  },
]

/** Wrappers a desktop entry may start with; the app they start is not the executable itself. */
const WRAPPERS = new Set(['env', 'sh', 'bash', 'flatpak', 'gtk-launch', 'xdg-open'])

function defaultIsExecutable(path: string): boolean {
  try {
    const stat = statSync(hostFile(path))
    return stat.isFile() && (stat.mode & 0o111) !== 0
  } catch {
    return false
  }
}

function defaultReadText(path: string): string | undefined {
  try {
    return readFileSync(hostFile(path), 'utf8')
  } catch {
    return undefined
  }
}

function defaultIsDirectory(path: string): boolean {
  try {
    return statSync(hostFile(path)).isDirectory()
  } catch {
    return false
  }
}

function isLinux(options: LinuxLookup): boolean {
  return (options.platform ?? process.platform) === 'linux'
}

/** The XDG application folders, the person's own first (XDG Base Directory spec). */
export function applicationFolders(options: LinuxLookup = {}): readonly string[] {
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const dataHome = env['XDG_DATA_HOME'] || join(home, '.local', 'share')
  const dataDirs = (env['XDG_DATA_DIRS'] || '/usr/local/share:/usr/share')
    .split(':')
    .filter((dir) => isAbsolute(dir))
  return [
    ...new Set(
      [
        dataHome,
        ...dataDirs,
        join(home, '.local', 'share', 'flatpak', 'exports', 'share'),
        '/var/lib/flatpak/exports/share',
      ].map((dir) => join(dir, 'applications'))
    ),
  ]
}

/** An executable name on PATH, as an absolute path; nothing is run. */
function findOnPath(name: string, options: LinuxLookup = {}): string | undefined {
  const env = options.env ?? process.env
  const isExecutable = options.isExecutable ?? defaultIsExecutable
  for (const dir of (env['PATH'] ?? '').split(delimiter)) {
    if (!isAbsolute(dir)) continue
    const candidate = join(dir, name)
    if (isExecutable(candidate)) return candidate
  }
  return undefined
}

/** The first token of a desktop entry's `Exec=` in its `[Desktop Entry]` group. */
export function desktopEntryProgram(text: string): string | undefined {
  let inEntry = false
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line.startsWith('[')) {
      inEntry = line === '[Desktop Entry]'
      continue
    }
    if (!inEntry || !line.startsWith('Exec=')) continue
    const exec = line.slice('Exec='.length).trim()
    const quoted = /^"((?:[^"\\]|\\.)*)"/.exec(exec)
    const program = quoted ? quoted[1]!.replace(/\\(.)/g, '$1') : exec.split(/\s+/)[0]
    return program || undefined
  }
  return undefined
}

/** Where an app's executable is: on PATH, else the one its desktop entry starts. */
function resolveApp(spec: AppSpec, options: LinuxLookup): string | undefined {
  for (const name of spec.binaries) {
    const found = findOnPath(name, options)
    if (found) return found
  }
  const readText = options.readText ?? defaultReadText
  const isExecutable = options.isExecutable ?? defaultIsExecutable
  for (const folder of applicationFolders(options))
    for (const file of spec.desktop) {
      const text = readText(join(folder, file))
      const program = text === undefined ? undefined : desktopEntryProgram(text)
      if (!program || WRAPPERS.has(basename(program))) continue
      const executable = isAbsolute(program)
        ? isExecutable(program)
          ? program
          : undefined
        : program.includes('/')
          ? undefined
          : findOnPath(program, options)
      if (executable) return executable
    }
  return undefined
}

/** The terminal apps installed here, in the table's order. */
export function installedLinuxTerminals(
  options: LinuxLookup = {}
): readonly Readonly<{ id: string; label: string }>[] {
  if (!isLinux(options)) return []
  return TERMINALS.flatMap((spec) =>
    resolveApp(spec, options) ? [{ id: spec.id, label: spec.label }] : []
  )
}

/** The first installed terminal, for an editor that runs in one. */
function firstTerminal(
  options: LinuxLookup
): Readonly<{ spec: TerminalSpec; executable: string }> | undefined {
  for (const spec of TERMINALS) {
    const executable = resolveApp(spec, options)
    if (executable) return { spec, executable }
  }
  return undefined
}

/** The editors installed here, in the table's order; a terminal editor needs a terminal app. */
export function installedLinuxEditors(
  options: LinuxLookup = {}
): readonly Readonly<{ id: string; label: string }>[] {
  if (!isLinux(options)) return []
  const terminal = EDITORS.some((spec) => spec.inTerminal) ? firstTerminal(options) : undefined
  return EDITORS.flatMap((spec) => {
    if (!resolveApp(spec, options)) return []
    if (spec.inTerminal && !terminal) return []
    return [{ id: spec.id, label: spec.label }]
  })
}

/** The argv that opens `folder` in an installed terminal id, or undefined. */
export function linuxTerminalLaunch(
  id: string,
  folder: string,
  options: LinuxLookup = {}
): LinuxLaunch | undefined {
  if (!isLinux(options)) return undefined
  const spec = TERMINALS.find((candidate) => candidate.id === id)
  const executable = spec ? resolveApp(spec, options) : undefined
  return spec && executable ? spec.open(executable, folder) : undefined
}

/** The argv that opens `target` (a folder or a file) in an installed editor id, or undefined. */
export function linuxEditorLaunch(
  id: string,
  target: string,
  options: LinuxLookup = {}
): LinuxLaunch | undefined {
  if (!isLinux(options)) return undefined
  const spec = EDITORS.find((candidate) => candidate.id === id)
  const executable = spec ? resolveApp(spec, options) : undefined
  if (!spec || !executable) return undefined
  if (!spec.inTerminal) return { argv: [executable, target] }
  const terminal = firstTerminal(options)
  if (!terminal) return undefined
  const folder = (options.isDirectory ?? defaultIsDirectory)(target) ? target : dirname(target)
  return terminal.spec.run(terminal.executable, folder, [executable, target])
}
