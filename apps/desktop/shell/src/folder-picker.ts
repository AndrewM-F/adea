// The native folder picker the add-project, worktree-root and device-sync surfaces ask for.
//
// Electrobun's `Utils.openFileDialog` runs the macOS open panel modally through a synchronous
// native call, so while the panel is up the bun event loop serves nothing: every page and the
// loopback API hang, and the app cannot even quit (#243). On macOS the panel therefore runs in its
// own `osascript` child instead. The shell keeps answering while it is open, a cancelled panel
// resolves to `[]`, and an abandoned one is closed after a bound and resolves to `[]` too. The
// starting folder travels as an argument, never inside the script text.
//
// Linux has the same trap: Electrobun's dialog there is a GTK dialog run on the main thread, so
// while it is open every dev request, Settings read and terminal hangs (#336, omarchy). Linux runs
// the chooser in its own child too: `zenity`, else `kdialog`, else a GTK FileChooserNative through
// the system `python3` (PyGObject), which goes through the desktop portal where one runs. The
// system interpreters are tried by absolute path before the one on PATH: a version manager's
// python3 (mise, pyenv) usually leads PATH and has no PyGObject, so it would end the search
// (#336, omarchy). The portal is not driven from a shell `gdbus`/`dbus-send` call: the portal ends
// a request when the caller that made it disconnects, and those tools exit once they send it. With
// no chooser the pick fails with `FileChooserMissingError`, which the window says in one line
// (install zenity); the GTK dialog never opens on the main thread. Windows keeps the Electrobun
// dialog.
import { spawn } from 'node:child_process'
import { hostFile } from './flatpak-host'
import { accessSync, constants } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, win32 } from 'node:path'

export type FolderPickRequest = Readonly<{ startingFolder?: string }>

/** Runs one child and returns its exit code and stdout, or null when it could not run or timed out. */
export type FolderPickRunner = (
  executable: string,
  argv: readonly string[],
  timeoutMs: number
) => Promise<Readonly<{ code: number | null; stdout: string }> | null>

/** An open panel nobody answers is closed after this long. */
const FOLDER_PICK_TIMEOUT_MS = 10 * 60 * 1_000
const MAX_OUTPUT_BYTES = 64 * 1024

// `choose folder` raises -128 when the person cancels: that is an answer, `[]`. A starting folder
// that no longer exists raises another error; the panel then opens without one.
const PICK_SCRIPT = [
  'on run argv',
  'activate',
  'try',
  'set picked to choose folder with prompt "Choose a folder" default location (POSIX file (item 1 of argv))',
  'on error number errorNumber',
  'if errorNumber is -128 then return ""',
  'try',
  'set picked to choose folder with prompt "Choose a folder"',
  'on error',
  'return ""',
  'end try',
  'end try',
  'return POSIX path of picked',
  'end run',
] as const

const spawnRunner: FolderPickRunner = (executable, argv, timeoutMs) =>
  new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(executable, [...argv], { stdio: ['ignore', 'pipe', 'ignore'] })
    } catch {
      resolve(null)
      return
    }
    let settled = false
    let bytes = 0
    const out: Buffer[] = []
    const finish = (value: { code: number | null; stdout: string } | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => {
      finish(null)
      child.kill('SIGKILL')
    }, timeoutMs)
    child.stdout?.on('data', (chunk: Buffer) => {
      bytes += chunk.byteLength
      if (bytes > MAX_OUTPUT_BYTES) {
        finish(null)
        child.kill('SIGKILL')
        return
      }
      out.push(chunk)
    })
    child.on('error', () => finish(null))
    child.on('close', (code) => finish({ code, stdout: Buffer.concat(out).toString('utf8') }))
  })

/** The picked folder as an absolute path with no trailing slash, or nothing. */
export function pickedFolders(stdout: string): readonly string[] {
  const line = stdout.replace(/\r?\n$/, '')
  if (!line.startsWith('/') || line.includes('\n')) return []
  return [line.length > 1 ? line.replace(/\/+$/, '') : line]
}

function expandHome(folder: string, home: string): string {
  if (folder === '~') return home
  if (folder.startsWith('~/')) return `${home}${folder.slice(1)}`
  return folder
}

/**
 * Windows has no `~`: the native dialog is handed the home folder itself (`C:\Users\me`), and
 * `~/x` or `~\x` becomes a folder under it with Windows separators. Other starting folders pass
 * through unchanged.
 */
function windowsStartingFolder(folder: string, home: string): string {
  if (folder === '~') return home
  if (folder.startsWith('~/') || folder.startsWith('~\\')) return win32.join(home, folder.slice(2))
  return folder
}

/** The Electrobun dialog, with a Windows starting folder spelled the way Windows reads it. */
function nativeFor(
  options: Readonly<{
    platform: NodeJS.Platform
    native: (request: FolderPickRequest) => Promise<readonly string[]>
    home?: string
  }>
): (request: FolderPickRequest) => Promise<readonly string[]> {
  if (options.platform !== 'win32') return options.native
  return (request) =>
    options.native({
      ...request,
      startingFolder: windowsStartingFolder(
        request.startingFolder ?? '~',
        options.home ?? homedir()
      ),
    })
}

/**
 * Finds an executable: a bare name on PATH, an absolute path where it is; undefined when there is
 * none (or it cannot be run).
 */
export type ExecutableFinder = (name: string) => string | undefined

const executable = (candidate: string) => {
  try {
    accessSync(hostFile(candidate), constants.X_OK)
    return true
  } catch {
    return false
  }
}

const pathFinder: ExecutableFinder = (name) => {
  if (isAbsolute(name)) return executable(name) ? name : undefined
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, name)
    if (executable(candidate)) return candidate
  }
  return undefined
}

/** No file chooser could be shown on this Linux desktop: the window says what to install. */
export class FileChooserMissingError extends Error {
  constructor() {
    super('file_chooser_missing')
    this.name = 'FileChooserMissingError'
  }
}

/** The system interpreters, which carry the distribution's PyGObject, before PATH's. */
const SYSTEM_PYTHONS = ['/usr/bin/python3', '/bin/python3', '/usr/local/bin/python3'] as const

/** What a Linux chooser picks: one folder, or files (several at once). */
type LinuxPickKind = 'folder' | 'files'

// GTK's FileChooserNative: the desktop portal's chooser where one runs, else GTK's own, in this
// child's main loop, never the app's. Exit 3: PyGObject or GTK is missing, so the next interpreter
// is tried.
const GTK_CHOOSER_SCRIPT = [
  'import sys',
  'try:',
  '    import gi',
  "    gi.require_version('Gtk', '3.0')",
  '    from gi.repository import Gtk',
  'except Exception:',
  '    sys.exit(3)',
  "folder = sys.argv[1] == 'folder'",
  'action = Gtk.FileChooserAction.SELECT_FOLDER if folder else Gtk.FileChooserAction.OPEN',
  "title = 'Choose a folder' if folder else 'Choose files'",
  'chooser = Gtk.FileChooserNative.new(title, None, action, None, None)',
  'chooser.set_select_multiple(not folder)',
  'try:',
  '    chooser.set_current_folder(sys.argv[2])',
  'except Exception:',
  '    pass',
  'if chooser.run() == Gtk.ResponseType.ACCEPT:',
  "    print('\\n'.join(chooser.get_filenames()))",
].join('\n')

/** Exit code of the GTK script when this interpreter has no PyGObject or GTK. */
const NO_GTK_EXIT = 3

type LinuxChooser = Readonly<{ executable: string; argv: readonly string[]; python?: true }>

/**
 * The children that can show a Linux chooser, in the order they are tried: `zenity`, `kdialog`,
 * then the GTK script under each system `python3` and last PATH's. Empty without any of them.
 */
export function linuxChoosers(
  kind: LinuxPickKind,
  start: string,
  find: ExecutableFinder
): readonly LinuxChooser[] {
  const folder = kind === 'folder'
  const choosers: LinuxChooser[] = []
  const zenity = find('zenity')
  if (zenity)
    choosers.push({
      executable: zenity,
      argv: [
        '--file-selection',
        `--title=${folder ? 'Choose a folder' : 'Choose files'}`,
        ...(folder ? ['--directory'] : ['--multiple', '--separator=\n']),
        `--filename=${start.endsWith('/') ? start : `${start}/`}`,
      ],
    })
  const kdialog = find('kdialog')
  if (kdialog)
    choosers.push({
      executable: kdialog,
      argv: folder
        ? ['--title', 'Choose a folder', '--getexistingdirectory', start]
        : [
            '--title',
            'Choose files',
            '--getopenfilename',
            start,
            '--multiple',
            '--separate-output',
          ],
    })
  const pythons: string[] = []
  for (const name of [...SYSTEM_PYTHONS, 'python3']) {
    const found = find(name)
    if (found && !pythons.includes(found)) pythons.push(found)
  }
  for (const python of pythons)
    choosers.push({
      executable: python,
      argv: ['-c', GTK_CHOOSER_SCRIPT, kind, start],
      python: true,
    })
  return choosers
}

/** One Linux chooser at a time, in its own child; a second ask shares the open one. */
function linuxPicker(
  kind: LinuxPickKind,
  options: Readonly<{
    run?: FolderPickRunner
    find?: ExecutableFinder
    home?: string
    timeoutMs?: number
  }>
): (request: FolderPickRequest) => Promise<readonly string[]> {
  const run = options.run ?? spawnRunner
  const find = options.find ?? pathFinder
  const timeoutMs = options.timeoutMs ?? FOLDER_PICK_TIMEOUT_MS
  let open: Promise<readonly string[]> | undefined
  let warned = false
  const missing = () => {
    if (!warned) console.error('desktop shell: no file chooser (zenity, kdialog or python3 GTK)')
    warned = true
    return new FileChooserMissingError()
  }
  const pick = async (choosers: readonly LinuxChooser[]): Promise<readonly string[]> => {
    for (const chooser of choosers) {
      const result = await run(chooser.executable, chooser.argv, timeoutMs).catch(() => null)
      // This interpreter has no GTK: the next one may.
      if (chooser.python && result?.code === NO_GTK_EXIT) continue
      if (!result || result.code !== 0) return []
      return kind === 'folder' ? pickedFolders(result.stdout) : pickedFiles(result.stdout)
    }
    throw missing()
  }
  return (request) => {
    if (open) return open
    const home = options.home ?? homedir()
    const choosers = linuxChoosers(kind, expandHome(request.startingFolder ?? '~', home), find)
    if (choosers.length === 0) return Promise.reject(missing())
    open = pick(choosers).finally(() => {
      open = undefined
    })
    return open
  }
}

export function createFolderPicker(options: {
  platform: NodeJS.Platform
  /** The Electrobun dialog, for platforms whose panel does not block the event loop. */
  native: (request: FolderPickRequest) => Promise<readonly string[]>
  run?: FolderPickRunner
  find?: ExecutableFinder
  home?: string
  timeoutMs?: number
}): (request: FolderPickRequest) => Promise<readonly string[]> {
  if (options.platform === 'linux') return linuxPicker('folder', options)
  if (options.platform !== 'darwin') return nativeFor(options)
  const run = options.run ?? spawnRunner
  const timeoutMs = options.timeoutMs ?? FOLDER_PICK_TIMEOUT_MS
  // One panel at a time: a second ask while one is open waits for the same answer.
  let open: Promise<readonly string[]> | undefined
  return (request) => {
    if (open) return open
    const home = options.home ?? homedir()
    const start = expandHome(request.startingFolder ?? '~', home)
    const argv = PICK_SCRIPT.flatMap((line) => ['-e', line])
    open = run('/usr/bin/osascript', [...argv, start], timeoutMs)
      .then((result) => (result && result.code === 0 ? pickedFolders(result.stdout) : []))
      .catch(() => [] as readonly string[])
      .finally(() => {
        open = undefined
      })
    return open
  }
}

// The file picker the terminal's agent toolbar asks for: files only, several at once. On macOS it
// runs in its own `osascript` child for the same reason as the folder picker above.
const FILES_SCRIPT = [
  'on run argv',
  'activate',
  'try',
  'set picked to choose file with prompt "Choose files" default location (POSIX file (item 1 of argv)) with multiple selections allowed',
  'on error number errorNumber',
  'if errorNumber is -128 then return ""',
  'try',
  'set picked to choose file with prompt "Choose files" with multiple selections allowed',
  'on error',
  'return ""',
  'end try',
  'end try',
  'set out to ""',
  'repeat with f in picked',
  'set out to out & POSIX path of f & linefeed',
  'end repeat',
  'return out',
  'end run',
] as const

/** Each picked file as an absolute path, in the order the panel returned them. */
export function pickedFiles(stdout: string): readonly string[] {
  return stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith('/'))
    .slice(0, 64)
}

/** Another file dialog is open and this ask may not share it: the window says to close it first. */
export class FilePickerBusyError extends Error {
  constructor() {
    super('file_picker_busy')
    this.name = 'FilePickerBusyError'
  }
}

/** Published when a page asked while another file dialog was open, so the window can say why. */
export const FILE_PICKER_BUSY_EVENT = 'desktop-file-picker-busy'

export type FilePickRequest = FolderPickRequest &
  Readonly<{
    /** A web page asks: its dialog is never shared, so it gets only files picked for it. */
    forPage?: boolean
  }>

/**
 * ADEA's own asks share one open dialog. A page's ask shares with nothing: it is refused while any
 * dialog is open, and so is an ask that comes while the page's is open.
 */
function apartFromPages(
  pick: (request: FolderPickRequest) => Promise<readonly string[]>
): (request: FilePickRequest) => Promise<readonly string[]> {
  let open = 0
  let openForPage = false
  return async ({ forPage = false, ...request }) => {
    if (open > 0 && (forPage || openForPage)) throw new FilePickerBusyError()
    open += 1
    openForPage = forPage
    try {
      return await pick(request)
    } finally {
      open -= 1
    }
  }
}

/** The picker a page's file input gets: its own dialog, or `busy` when another one is open. */
export function filePickerForPages(
  pick: (request: FilePickRequest) => Promise<readonly string[]>,
  busy: () => void
): () => Promise<readonly string[]> {
  return () =>
    pick({ forPage: true }).catch((error: unknown) => {
      if (error instanceof FilePickerBusyError) busy()
      throw error
    })
}

export function createFilePicker(options: {
  platform: NodeJS.Platform
  native: (request: FolderPickRequest) => Promise<readonly string[]>
  run?: FolderPickRunner
  find?: ExecutableFinder
  home?: string
  timeoutMs?: number
}): (request: FilePickRequest) => Promise<readonly string[]> {
  if (options.platform === 'linux') return apartFromPages(linuxPicker('files', options))
  // The native dialog is never shared: each ask opens its own.
  if (options.platform !== 'darwin') return nativeFor(options)
  const run = options.run ?? spawnRunner
  const timeoutMs = options.timeoutMs ?? FOLDER_PICK_TIMEOUT_MS
  let open: Promise<readonly string[]> | undefined
  return apartFromPages((request) => {
    if (open) return open
    const home = options.home ?? homedir()
    const start = expandHome(request.startingFolder ?? '~', home)
    const argv = FILES_SCRIPT.flatMap((line) => ['-e', line])
    open = run('/usr/bin/osascript', [...argv, start], timeoutMs)
      .then((result) => (result && result.code === 0 ? pickedFiles(result.stdout) : []))
      .catch(() => [] as readonly string[])
      .finally(() => {
        open = undefined
      })
    return open
  })
}
